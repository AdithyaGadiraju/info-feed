/**
 * The contract between the model's answer and the database write path (ADR 0003).
 *
 * Two things live here. `ENRICH_JSON_SCHEMA` is what the SDK transport hands to
 * `output_config.format` and what the CLI transport passes to `--json-schema`, so
 * both back ends are constrained by the same object. Treat the validator, not the
 * schema, as the safety net: it is the one that always runs, and it is the only
 * thing standing between a hallucinated id and `applyAssignments`.
 *
 * No schema library is installed on purpose — one object literal plus one hand-written
 * validator is less code than a dependency, and the validator has to encode rules a
 * JSON Schema cannot express anyway (ids must come from *this* batch, exactly once).
 */
import {
  EVENT_KINDS,
  LANES,
  type Assignment,
  type EnrichResult,
  type EventFacts,
  type EventKind,
  type GlossaryTerm,
  type Lane,
  type NewStoryInput,
  type Score,
} from '../db/types';

/** Detail summaries exist only at or above this score (ADR 0003). */
export const DETAIL_MIN_SCORE = 3;

/** Postgres `stories.title` is unbounded text; this is a sanity bound, not a DB limit. */
const MAX_TITLE_CHARS = 300;

/** Caps on what the model may put in a story's glossary; extras are trimmed, not rejected. */
export const MAX_GLOSSARY_TERMS = 8;
const MAX_TERM_CHARS = 80;
const MAX_DEFINITION_CHARS = 280;
const MAX_FULL_CHARS = 1500;

export const GLOSSARY_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      term: { type: 'string' },
      definition: { type: 'string' },
      full: { type: 'string' },
    },
    required: ['term', 'definition', 'full'],
    additionalProperties: false,
  },
} as const;

const NULLABLE_STRING = { type: ['string', 'null'] } as const;

/** The facts of an events-lane story. Dates are `YYYY-MM-DD`; the validator checks them. */
export const EVENT_SCHEMA = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...EVENT_KINDS] },
    starts: NULLABLE_STRING,
    ends: NULLABLE_STRING,
    deadline: NULLABLE_STRING,
    deadlineLabel: NULLABLE_STRING,
    where: NULLABLE_STRING,
    cost: NULLABLE_STRING,
    prize: NULLABLE_STRING,
  },
  required: ['kind', 'starts', 'ends', 'deadline', 'deadlineLabel', 'where', 'cost', 'prize'],
  additionalProperties: false,
} as const;

const NEW_STORY_SCHEMA = {
  type: 'object',
  properties: {
    lane: { type: 'string', enum: [...LANES] },
    title: { type: 'string' },
    summaryShort: { type: 'string' },
    summaryDetail: { type: ['string', 'null'] },
    score: { type: 'integer', minimum: 1, maximum: 5 },
    // Not required: only a score-3 story has one. Ranks the day's picks.
    nearFour: { type: 'integer', minimum: 1, maximum: 10 },
    glossary: GLOSSARY_SCHEMA,
    // Not required: only a story in the events lane has one.
    event: EVENT_SCHEMA,
  },
  required: ['lane', 'title', 'summaryShort', 'summaryDetail', 'score', 'glossary'],
  additionalProperties: false,
} as const;

export const ENRICH_JSON_SCHEMA = {
  type: 'object',
  properties: {
    assignments: {
      type: 'array',
      items: {
        anyOf: [
          {
            type: 'object',
            properties: {
              itemIds: { type: 'array', items: { type: 'integer' } },
              storyId: { type: 'integer' },
              updatedShort: { type: 'string' },
              updatedDetail: { type: ['string', 'null'] },
              updatedScore: { type: 'integer', minimum: 1, maximum: 5 },
              updatedGlossary: GLOSSARY_SCHEMA,
              updatedEvent: EVENT_SCHEMA,
            },
            required: ['itemIds', 'storyId'],
            additionalProperties: false,
          },
          {
            type: 'object',
            properties: {
              itemIds: { type: 'array', items: { type: 'integer' } },
              newStory: NEW_STORY_SCHEMA,
            },
            required: ['itemIds', 'newStory'],
            additionalProperties: false,
          },
        ],
      },
    },
    dropped: { type: 'array', items: { type: 'integer' } },
  },
  required: ['assignments', 'dropped'],
  additionalProperties: false,
} as const;

export interface ValidationOk {
  ok: true;
  value: EnrichResult;
  /**
   * Pending ids the model mentioned nowhere.
   *
   * Deliberately NOT a hard failure. A rejected response costs a retry — a whole
   * extra model call — and on the third attempt the entire batch stays pending,
   * including the items the model did handle correctly. An unmentioned id simply
   * keeps `story_id IS NULL`, so it is still in the queue and the next run sees it
   * again. The failure mode of being lenient is one item arriving an hour late;
   * the failure mode of being strict is spending three calls and landing nothing.
   * Callers log this list so a model that systematically drops the tail is visible.
   */
  leftover: number[];
  /**
   * Ids the model put both in an assignment and in "dropped". The assignment
   * wins and the id is removed from `dropped`: rejecting would cost a whole
   * retry over a contradiction with an obvious safe reading. Callers log it.
   */
  droppedAlsoAssigned: number[];
}

export interface ValidationErr {
  ok: false;
  errors: string[];
}

/** The non-`newStory` half of `Assignment`, so the optional fields can be filled in place. */
type UpdateAssignment = Extract<Assignment, { storyId: number }>;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function isScore(v: unknown): v is Score {
  return isInt(v) && v >= 1 && v <= 5;
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * The gate every model response passes through before it can touch the database.
 *
 * `pendingIds` and `openStoryIds` are the only ids the model was shown, so anything
 * outside them is an invention and the whole response is rejected rather than
 * partially applied — a half-applied batch would leave items attached to stories
 * that the rest of the answer assumed were different.
 */
export function validateEnrichResult(
  parsed: unknown,
  pendingIds: number[],
  openStoryIds: number[],
): ValidationOk | ValidationErr {
  const errors: string[] = [];
  const fail = (): ValidationErr => ({ ok: false, errors });

  if (!isObject(parsed)) return { ok: false, errors: ['response is not a JSON object'] };
  if (!Array.isArray(parsed.assignments)) errors.push('assignments is not an array');
  if (!Array.isArray(parsed.dropped)) errors.push('dropped is not an array');
  if (errors.length > 0) return fail();

  const pending = new Set(pendingIds);
  const open = new Set(openStoryIds);
  /** id -> where it was first claimed, so the duplicate message can name both places. */
  const claimed = new Map<number, string>();

  const claim = (id: unknown, where: string): boolean => {
    if (!isInt(id)) {
      errors.push(`${where}: item id ${JSON.stringify(id)} is not an integer`);
      return false;
    }
    if (!pending.has(id)) {
      errors.push(`${where}: item id ${id} was not in this batch`);
      return false;
    }
    const first = claimed.get(id);
    if (first !== undefined) {
      errors.push(`${where}: item id ${id} already claimed by ${first}`);
      return false;
    }
    claimed.set(id, where);
    return true;
  };

  const rawAssignments = parsed.assignments as unknown[];
  const assignments: Assignment[] = [];

  rawAssignments.forEach((raw, i) => {
    const where = `assignments[${i}]`;
    if (!isObject(raw)) {
      errors.push(`${where} is not an object`);
      return;
    }
    if (!Array.isArray(raw.itemIds)) {
      errors.push(`${where}.itemIds is not an array`);
      return;
    }

    const itemIds: number[] = [];
    for (const id of raw.itemIds as unknown[]) {
      if (claim(id, where)) itemIds.push(id as number);
    }

    if ('newStory' in raw && raw.newStory !== undefined && raw.newStory !== null) {
      const before = errors.length;
      const s = raw.newStory;
      if (!isObject(s)) {
        errors.push(`${where}.newStory is not an object`);
        return;
      }
      if (itemIds.length === 0) errors.push(`${where}.newStory has no items behind it`);
      if (typeof s.lane !== 'string' || !(LANES as readonly string[]).includes(s.lane)) {
        errors.push(`${where}.newStory.lane ${JSON.stringify(s.lane)} is not a lane`);
      }
      if (!nonEmptyString(s.title)) errors.push(`${where}.newStory.title is missing`);
      else if (s.title.length > MAX_TITLE_CHARS) {
        errors.push(`${where}.newStory.title is longer than ${MAX_TITLE_CHARS} chars`);
      }
      if (!nonEmptyString(s.summaryShort)) errors.push(`${where}.newStory.summaryShort is missing`);
      if (!isScore(s.score)) {
        errors.push(`${where}.newStory.score ${JSON.stringify(s.score)} is not 1-5`);
      }
      checkDetail(errors, `${where}.newStory`, s.score, s.summaryDetail, true);

      if (errors.length === before) {
        const newStory: NewStoryInput = {
          lane: s.lane as Lane,
          title: (s.title as string).trim(),
          summaryShort: (s.summaryShort as string).trim(),
          summaryDetail: typeof s.summaryDetail === 'string' ? s.summaryDetail : null,
          score: s.score as Score,
          glossary: sanitizeGlossary(s.glossary),
        };
        if (newStory.lane === 'events') newStory.event = sanitizeEvent(s.event);
        // Lenient on purpose: a missing or bad nearFour only means the story is
        // never a pick. It is not worth a retry of the whole batch.
        if (newStory.score === 3 && isInt(s.nearFour) && s.nearFour >= 1 && s.nearFour <= 10) {
          newStory.nearFour = s.nearFour;
        }
        assignments.push({ itemIds, newStory });
      }
      return;
    }

    if (!isInt(raw.storyId)) {
      errors.push(`${where}: neither a newStory nor an integer storyId`);
      return;
    }
    if (!open.has(raw.storyId)) {
      errors.push(`${where}.storyId ${raw.storyId} is not an open story in this lane`);
      return;
    }

    const update: UpdateAssignment = { itemIds, storyId: raw.storyId };
    if (raw.updatedShort !== undefined) {
      if (!nonEmptyString(raw.updatedShort)) errors.push(`${where}.updatedShort is empty`);
      else update.updatedShort = raw.updatedShort.trim();
    }
    if (Array.isArray(raw.updatedGlossary)) update.updatedGlossary = sanitizeGlossary(raw.updatedGlossary);
    const updatedEvent = sanitizeEvent(raw.updatedEvent);
    if (updatedEvent) update.updatedEvent = updatedEvent;
    if (raw.updatedScore !== undefined) {
      if (!isScore(raw.updatedScore)) {
        errors.push(`${where}.updatedScore ${JSON.stringify(raw.updatedScore)} is not 1-5`);
      }
      // A score change can cross the detail threshold in either direction, so the
      // model must restate the detail alongside it. Without this pair rule a story
      // demoted to 2 would keep a detail summary the feed promises never exists.
      if (raw.updatedDetail === undefined) {
        errors.push(`${where}.updatedScore was set without updatedDetail`);
      } else {
        checkDetail(errors, where, raw.updatedScore, raw.updatedDetail, false);
        update.updatedDetail = typeof raw.updatedDetail === 'string' ? raw.updatedDetail : null;
      }
      update.updatedScore = raw.updatedScore as Score;
    } else if (raw.updatedDetail !== undefined) {
      if (raw.updatedDetail !== null && typeof raw.updatedDetail !== 'string') {
        errors.push(`${where}.updatedDetail is neither a string nor null`);
      } else {
        update.updatedDetail = raw.updatedDetail;
      }
    }
    assignments.push(update);
  });

  const dropped: number[] = [];
  const droppedAlsoAssigned: number[] = [];
  (parsed.dropped as unknown[]).forEach((id, i) => {
    const where = `dropped[${i}]`;
    // An id an assignment already holds: the assignment wins, the drop is ignored.
    // Only the first such mention; a second one is a duplicate inside "dropped".
    if (
      isInt(id) &&
      claimed.get(id)?.startsWith('assignments[') &&
      !droppedAlsoAssigned.includes(id)
    ) {
      droppedAlsoAssigned.push(id);
      return;
    }
    if (droppedAlsoAssigned.includes(id as number)) {
      errors.push(`${where}: item id ${id} appears twice in dropped`);
      return;
    }
    if (claim(id, where)) dropped.push(id as number);
  });

  if (errors.length > 0) return fail();

  const leftover = pendingIds.filter((id) => !claimed.has(id));
  return { ok: true, value: { assignments, dropped }, leftover, droppedAlsoAssigned };
}

/**
 * The glossary is a reading aid, not part of the story, so a bad one never fails
 * the batch: a malformed entry is skipped, a missing glossary becomes empty, and the
 * list is trimmed to the cap. Rejecting would cost a whole retry over a definition.
 * Duplicate terms (ignoring case) keep their first definition. A missing or
 * oversized full definition loses only that field, so the simple one still shows.
 */
export function sanitizeGlossary(raw: unknown): GlossaryTerm[] {
  if (!Array.isArray(raw)) return [];
  const out: GlossaryTerm[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= MAX_GLOSSARY_TERMS) break;
    if (!isObject(entry) || !nonEmptyString(entry.term) || !nonEmptyString(entry.definition)) continue;
    const term = entry.term.replace(/\s+/g, ' ').trim();
    const definition = entry.definition.replace(/\s+/g, ' ').trim();
    if (term.length > MAX_TERM_CHARS || definition.length > MAX_DEFINITION_CHARS) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const full = cleanFull(entry.full);
    out.push(full ? { term, definition, full } : { term, definition });
  }
  return out;
}

const MAX_EVENT_TEXT_CHARS = 80;
const EVENT_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day as `YYYY-MM-DD`, or null. `2026-02-30` is not a day. */
function eventDay(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = EVENT_DAY_RE.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  const real = date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
  return real ? m[0] : null;
}

function eventText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text.length === 0) return null;
  return text.length <= MAX_EVENT_TEXT_CHARS ? text : `${text.slice(0, MAX_EVENT_TEXT_CHARS - 1)}…`;
}

/**
 * Event facts are a reading aid like the glossary, so bad ones never fail the
 * batch: a field that is not a real day or a short string becomes null, and a
 * missing object leaves the story with no facts line. The dates are the strict
 * part, because the reminder and the open-story window cast them in SQL. An end
 * before the start is dropped rather than trusted.
 */
export function sanitizeEvent(raw: unknown): EventFacts | null {
  if (!isObject(raw)) return null;
  const kind: EventKind = (EVENT_KINDS as readonly string[]).includes(raw.kind as string)
    ? (raw.kind as EventKind)
    : 'program';
  const starts = eventDay(raw.starts);
  let ends = eventDay(raw.ends);
  if (ends !== null && (starts === null || ends <= starts)) ends = null;
  const deadline = eventDay(raw.deadline);
  return {
    kind,
    starts,
    ends,
    deadline,
    deadlineLabel: deadline ? eventText(raw.deadlineLabel) : null,
    where: eventText(raw.where),
    cost: eventText(raw.cost),
    prize: eventText(raw.prize),
  };
}

/** Whitespace is collapsed inside each paragraph; the blank lines between them stay. */
export function cleanFull(raw: unknown): string | null {
  if (!nonEmptyString(raw)) return null;
  const full = raw
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, ' ').trim())
    .filter((paragraph) => paragraph.length > 0)
    .join('\n\n');
  return full.length > 0 && full.length <= MAX_FULL_CHARS ? full : null;
}

function checkDetail(
  errors: string[],
  where: string,
  score: unknown,
  detail: unknown,
  required: boolean,
): void {
  if (detail !== null && typeof detail !== 'string') {
    if (required || detail !== undefined) {
      errors.push(`${where}: summaryDetail is neither a string nor null`);
    }
    return;
  }
  if (!isScore(score)) return; // the score error already fired; do not pile on
  const hasDetail = typeof detail === 'string' && detail.trim().length > 0;
  if (score >= DETAIL_MIN_SCORE && !hasDetail) {
    errors.push(`${where}: score ${score} requires a summaryDetail`);
  }
  if (score < DETAIL_MIN_SCORE && hasDetail) {
    errors.push(`${where}: score ${score} must have summaryDetail null`);
  }
}

/**
 * Pull the answer out of whatever the model wrapped it in.
 *
 * The CLI transport has no structured-output mode, so the JSON arrives inside a
 * free-text field and may be fenced, prefaced or followed by a sentence. Scanning
 * for the outermost balanced object is cheaper than a retry.
 */
export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();

  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through to the fence and brace scans
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }

  // A brace in the prose before the answer ("grouped by {lane}") is not the
  // answer, so a block that does not parse moves the scan on to the next brace.
  scan: for (let start = trimmed.indexOf('{'); start >= 0; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i += 1) {
      const c = trimmed[i];
      if (escaped) {
        escaped = false;
      } else if (c === '\\' && inString) {
        escaped = true;
      } else if (c === '"') {
        inString = !inString;
      } else if (!inString && c === '{') {
        depth += 1;
      } else if (!inString && c === '}') {
        depth -= 1;
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1));
          } catch {
            continue scan;
          }
        }
      }
    }
  }

  throw new Error(`no JSON object in model output: ${trimmed.slice(0, 200)}`);
}
