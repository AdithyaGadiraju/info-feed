/**
 * The enrichment run: pending items in, stories out, one model call per chunk
 * (ADR 0003).
 *
 * Everything here is arranged around one rule — a failed run must leave the queue
 * exactly as it found it. `story_id IS NULL` is the queue, so doing nothing on
 * failure is the correct recovery: the next run picks the same items up again.
 */
import {
  applyAssignments,
  countPendingItems,
  finishRun,
  getOpenStories,
  getPendingItems,
  startRun,
} from '../db/queries';
import { laneGroup, type Item, type Lane, type Story } from '../db/types';
import { buildSystemPrompt, buildUserPrompt, PROMPT_VERSION } from './prompt';
import { extractJsonObject, validateEnrichResult } from './schema';
import {
  addUsage,
  CliTimeoutError,
  DigestLimitError,
  complete,
  EMPTY_USAGE,
  formatUsage,
  sumUsage,
  type TokenUsage,
} from './transport';
import { env } from '../env';
import { FEED_TIME_ZONE } from '../feed/time';
import { sourcesConfig } from '../../config/sources';
import { applyScoreFloors } from './floors';

/** ADR 0003: one call per lane per run, chunked at 60 pending items. */
export const CHUNK_SIZE = 60;
/**
 * The CLI transport gets a smaller chunk. The call's cost is output-bound, not
 * input-bound: every story scored 3+ carries a 150-300 word detail, and a measured
 * 6-item chunk produced 5 stories and ~4.9k output tokens in ~50s. Sixty items is
 * roughly 50k tokens of generation, which no sane wall-clock ceiling clears. The
 * API path streams under its own timeout and keeps the larger chunk.
 */
export const CLI_CHUNK_SIZE = 12;
const OPEN_STORY_HOURS = 48;
const OPEN_STORY_MAX = 150;
/** Three attempts total per chunk: the call, then two retries (ADR 0003). */
const MAX_ATTEMPTS = 3;
/** Attempts at opening a connection for the write, never at the write itself. */
const WRITE_CONNECT_ATTEMPTS = 3;

/**
 * Runs the chunk's write, retrying only when the connection was never opened.
 *
 * The pool's idle timeout is shorter than a model call, so every write starts by
 * connecting to the pooler, and that connect occasionally times out. postgres.js
 * raises CONNECT_TIMEOUT before the connection is ready for its first statement, so
 * BEGIN was never sent and nothing can have been committed. That is the one write
 * error that is safe to retry. Anything else may have landed and is rethrown.
 */
export async function writeWithConnectRetry<T>(lane: Lane, write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (err) {
      const neverConnected = (err as { code?: string } | null)?.code === 'CONNECT_TIMEOUT';
      if (!neverConnected || attempt >= WRITE_CONNECT_ATTEMPTS) throw err;
      console.warn(
        `enrich ${lane}: write could not connect (attempt ${attempt} of ${WRITE_CONNECT_ATTEMPTS}), retrying`,
      );
    }
  }
}

/** The ceiling for this run's transport; `opts.chunkSize` may lower it, never raise it. */
export function maxChunkSize(): number {
  return env.llmTransport === 'api' ? CHUNK_SIZE : CLI_CHUNK_SIZE;
}

export interface EnrichLaneResult {
  created: number;
  /** Stories whose summary or score was revised (material updates only). */
  updated: number;
  /** Stories that only gained items; see `ApplyResult.extended`. */
  extended: number;
  dropped: number;
  /** One entry per model call, so a multi-chunk run can be read call by call. */
  usage: TokenUsage[];
  costUsd: number;
}

export interface EnrichLaneOptions {
  /** Hard cap on items sent to the model this run. Undefined means "the whole queue". */
  maxItems?: number;
  chunkSize?: number;
}

function emptyResult(): EnrichLaneResult {
  return { created: 0, updated: 0, extended: 0, dropped: 0, usage: [], costUsd: 0 };
}

/** The original user prompt plus the validator's complaints about the last answer. */
export function retryPrompt(user: string, errors: string[]): string {
  const shown = errors.slice(0, 10).map((e) => `- ${e}`).join('\n');
  const more = errors.length > 10 ? `\n- ...and ${errors.length - 10} more` : '';
  return `${user}

YOUR PREVIOUS ANSWER WAS REJECTED by the validator:
${shown}${more}
Fix these and return the complete JSON object again. Each item id appears exactly
once, in one assignment or in "dropped", never both; a score of 3 or more needs a
summaryDetail string, a score of 1 or 2 needs summaryDetail null.`;
}

/**
 * One chunk: build the prompt, call, parse, validate. Retries live here rather than
 * around the write so a retry never re-applies a partially written batch.
 */
async function enrichChunk(
  lane: Lane,
  batch: Item[],
  stories: Story[],
): Promise<{ usage: TokenUsage[]; costUsd: number } & (
  | {
      ok: true;
      applied: { created: number; updated: number; extended: number; dropped: number };
      leftover: number[];
    }
  | { ok: false; error: string }
)> {
  // After body extraction, a bare Hub id and pipeline tag cannot establish
  // an advantage over Tripo or Meshy. Keep model cards and papers for review.
  const listings: number[] = [];
  const items: Item[] = [];
  for (const item of batch) {
    const bareListing = item.source === 'huggingface' && !item.body?.trim() &&
      (item.title === `${item.externalId} (image-to-3d)` || item.title === `${item.externalId} (text-to-3d)`);
    if (bareListing) listings.push(item.id);
    else items.push(item);
  }
  if (!items.length) {
    const applied = await writeWithConnectRetry(lane, () =>
      applyAssignments(lane, { assignments: [], dropped: listings }),
    );
    return { ok: true, applied, usage: [], costUsd: 0, leftover: [] };
  }

  const system = buildSystemPrompt();
  const followed = sourcesConfig.twitterUsers ?? [];
  // en-CA formats a date as YYYY-MM-DD.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: FEED_TIME_ZONE }).format(new Date());
  const user = buildUserPrompt(lane, stories, items, followed, today);
  const pendingIds = items.map((i) => i.id);
  const openIds = stories.map((s) => s.id);

  const usage: TokenUsage[] = [];
  let costUsd = 0;
  let lastError = 'no attempt was made';
  // A retry tells the model what the validator rejected; a blind retry of the same
  // prompt tends to repeat the same mistake (e.g. a score-3 story with no detail).
  // Only the user prompt changes, so the cached system prompt is still reused.
  let attemptUser = user;

  // The retry wraps ONLY the model call and its validation, never the write.
  // applyAssignments is atomic, so a rollback is safe, but a throw *after* the
  // COMMIT is acknowledged is not: postgres.js surfaces a dropped connection as an
  // error even though the transaction landed. Retrying from inside would re-apply
  // the same batch against ids the validator still believes are pending, creating
  // a duplicate copy of every story in the chunk.
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let validated: ReturnType<typeof validateEnrichResult>;
    try {
      const completion = await complete(system, attemptUser);
      usage.push(completion.usage);
      costUsd += completion.costUsd ?? 0;
      validated = validateEnrichResult(extractJsonObject(completion.text), pendingIds, openIds);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      console.warn(`enrich ${lane}: attempt ${attempt} failed — ${lastError}`);
      // A timeout is about the size of the batch, not about luck. Two more
      // attempts on the same items would spend the ceiling twice over to fail
      // the same way, so stop and leave them pending for a smaller next run.
      if (err instanceof CliTimeoutError || err instanceof DigestLimitError) break;
      continue;
    }

    if (!validated.ok) {
      lastError = `schema mismatch: ${validated.errors.slice(0, 5).join('; ')}`;
      console.warn(`enrich ${lane}: attempt ${attempt} rejected — ${lastError}`);
      attemptUser = retryPrompt(user, validated.errors);
      continue;
    }

    if (validated.droppedAlsoAssigned.length > 0) {
      console.info(
        `enrich ${lane}: ${validated.droppedAlsoAssigned.length} item(s) listed as both assigned and dropped; kept the assignment`,
      );
    }

    if (validated.leftover.length > 0) {
      // Not a failure: these ids keep story_id NULL and the next run sees them.
      console.warn(
        `enrich ${lane}: ${validated.leftover.length} item(s) left pending — ${validated.leftover.join(', ')}`,
      );
    }

    // One attempt only, unless the connection was never opened. If this throws we
    // report the chunk as failed and leave the items pending rather than risk
    // writing the batch twice.
    try {
      const floored = applyScoreFloors(validated.value, items, followed);
      const { raised, droppedAsNoise } = floored.report;
      if (raised > 0 || droppedAsNoise > 0) {
        console.info(`enrich ${lane}: followed accounts — ${raised} score(s) raised to floor, ${droppedAsNoise} item(s) dropped as noise`);
      }
      const value = { ...floored.result, dropped: [...floored.result.dropped, ...listings] };
      const applied = await writeWithConnectRetry(lane, () => applyAssignments(lane, value));
      return {
        ok: true,
        usage,
        costUsd,
        applied: {
          created: applied.created,
          updated: applied.updated,
          extended: applied.extended,
          dropped: applied.dropped,
        },
        leftover: validated.leftover,
      };
    } catch (err) {
      lastError = `write failed: ${err instanceof Error ? err.message : String(err)}`;
      console.error(`enrich ${lane}: ${lastError}`);
      return { ok: false, usage, costUsd, error: lastError };
    }
  }

  return { ok: false, usage, costUsd, error: lastError };
}

/**
 * Enrich one lane. Never calls the model when the lane's queue is empty — an empty
 * call still costs the ~14k-token system-prompt overhead and returns nothing.
 */
export async function enrichLane(
  lane: Lane,
  opts: EnrichLaneOptions = {},
): Promise<EnrichLaneResult> {
  const ceiling = maxChunkSize();
  const chunkSize = Math.min(Math.max(opts.chunkSize ?? ceiling, 1), ceiling);
  const cap = opts.maxItems ?? Number.POSITIVE_INFINITY;

  if (cap < 1) return emptyResult();
  if ((await countPendingItems(lane)) === 0) return emptyResult();

  const runId = await startRun(`enrich:${lane}`);
  const out = emptyResult();
  let itemsIn = 0;
  let error: string | null = null;

  try {
    let remaining = cap;
    while (remaining >= 1) {
      const take = Math.min(chunkSize, remaining);
      const items = await getPendingItems(lane, take);
      if (items.length === 0) break;

      const stories = await getOpenStories(laneGroup(lane), OPEN_STORY_HOURS, OPEN_STORY_MAX);
      const chunk = await enrichChunk(lane, items, stories);
      out.usage.push(...chunk.usage);
      out.costUsd += chunk.costUsd;

      if (!chunk.ok) {
        // Items stay pending for the next run; stop rather than burn the same
        // failure on the next chunk of the same lane.
        error = chunk.error;
        break;
      }

      itemsIn += items.length;
      out.created += chunk.applied.created;
      out.updated += chunk.applied.updated;
      out.extended += chunk.applied.extended;
      out.dropped += chunk.applied.dropped;
      remaining -= items.length;
      if (env.llmTransport === 'codex' && items.length === take) {
        console.log(`enrich ${lane}: ${itemsIn} items processed in ${out.usage.length} call(s)`);
      }

      // A leftover id is still pending, so refetching would hand it back forever.
      if (chunk.leftover.length > 0) break;
      if (items.length < take) break;
    }

    const total = sumUsage(out.usage);
    await finishRun(runId, error === null, {
      lane,
      itemsIn,
      calls: out.usage.length,
      storiesCreated: out.created,
      storiesUpdated: out.updated,
      storiesExtended: out.extended,
      itemsDropped: out.dropped,
      inputTokens: total.inputTokens,
      outputTokens: total.outputTokens,
      cacheCreationTokens: total.cacheCreationTokens,
      cacheReadTokens: total.cacheReadTokens,
      costUsd: Number(out.costUsd.toFixed(6)),
      promptVersion: PROMPT_VERSION,
    }, error);

    console.log(
      `enrich ${lane}: ${itemsIn} items in, ${out.created} created, ${out.updated} updated, ` +
        `${out.extended} gained sources only, ` +
        `${out.dropped} dropped, ${out.usage.length} call(s) | ${formatUsage(total, out.costUsd)}`,
    );
    if (error) console.error(`enrich ${lane}: FAILED — ${error} (items stay pending)`);

    return out;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishRun(runId, false, { lane, itemsIn }, message);
    throw err;
  }
}

export { EMPTY_USAGE, addUsage, formatUsage, sumUsage };
export type { TokenUsage };
