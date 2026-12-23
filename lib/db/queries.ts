/**
 * The database contract. Every other module in info-feed reads and writes through
 * these functions; nothing else writes raw SQL (ADR 0001 Implementation surface).
 *
 * Ids are converted to numbers in SQL or the row mapper because `postgres.js` returns bigint
 * columns as strings by default and a personal feed will never exceed 2^31 rows.
 */
import type { Row, Sql } from 'postgres';
import { db } from './client';
import { DEFAULT_MIN_SCORE, searchPatterns } from '../feed/params';
import { FEED_TIME_ZONE } from '../feed/time';
import {
  EXCLUDED_STORY_ID,
  isNewStoryAssignment,
  isVerdict,
  laneGroup,
  PICKS_PER_DAY,
  LANE_DAILY_CAP,
  type EnrichResult,
  type EventFacts,
  type FeedCursor,
  type FeedPage,
  type GlossaryTerm,
  type ProductEntry,
  type Item,
  type Lane,
  type NewItem,
  type Score,
  type Story,
  type StorySource,
  type StoryWithCount,
  type StoryWithItems,
  type StoryWithLink,
  type Verification,
  type VerificationSource,
} from './types';

// ---- row mappers ----

function toItem(r: Row): Item {
  return {
    id: Number(r.id),
    source: r.source as string,
    externalId: r.external_id as string,
    laneHint: r.lane_hint as Lane,
    url: r.url as string,
    title: r.title as string,
    body: (r.body as string | null) ?? null,
    author: (r.author as string | null) ?? null,
    engagement: (r.engagement as Item['engagement']) ?? {},
    publishedAt: r.published_at as Date,
    fetchedAt: r.fetched_at as Date,
    storyId: r.story_id === null || r.story_id === undefined ? null : Number(r.story_id),
  };
}

function toStoryWithLink(r: Row): StoryWithLink {
  return { ...toStory(r), primaryUrl: (r.primary_url as string | null) ?? null };
}

function toStory(r: Row): Story {
  return {
    id: Number(r.id),
    lane: r.lane as Lane,
    title: r.title as string,
    summaryShort: r.summary_short as string,
    summaryDetail: (r.summary_detail as string | null) ?? null,
    score: Number(r.score) as Score,
    glossary: Array.isArray(r.glossary) ? (r.glossary as GlossaryTerm[]) : [],
    products: Array.isArray(r.products) ? (r.products as ProductEntry[]) : [],
    // Null outside the events lane, and when the query did not select the column.
    event: r.event && typeof r.event === 'object' ? (r.event as EventFacts) : null,
    firstSeenAt: r.first_seen_at as Date,
    updatedAt: r.updated_at as Date,
    digestedAt: (r.digested_at as Date | null) ?? null,
    verification: toVerification(r),
    // Null when unset, and also when the query did not select the column
    // (getOpenStories does not: clustering has no use for it).
    doneAt: (r.done_at as Date | null) ?? null,
  };
}

/**
 * Null when the row has no verdict, and also when the query did not select the
 * verdict columns at all (`getOpenStories` does not: clustering has no use for them).
 */
function toVerification(r: Row): Verification | null {
  if (!isVerdict(r.verdict) || !r.verified_at) return null;
  return {
    verdict: r.verdict,
    method: r.verification_method as Verification['method'] ?? undefined,
    stale: (r.verified_at as Date) < ((r.evidence_updated_at ?? r.updated_at) as Date),
    note: (r.verdict_note as string | null) ?? '',
    sources: Array.isArray(r.verdict_sources) ? (r.verdict_sources as VerificationSource[]) : [],
    checkedAt: r.verified_at as Date,
  };
}

/**
 * Hosts whose URLs are the conversation about an article, not the article. HN and
 * Reddit items usually carry the outbound link already; these are the ones that
 * do not (a text post, a tweet), and they only become a story's link when no item
 * offers a real source.
 */
const DISCUSSION_HOST_RE =
  '^https?://([a-z0-9-]+\\.)*(news\\.ycombinator\\.com|reddit\\.com|redd\\.it|x\\.com|twitter\\.com|t\\.co)(/|$)';

/**
 * Ranks the items behind a story so the first one is the link to show: a real
 * article ahead of a discussion thread, then the earliest published, which is the
 * outlet that broke it rather than whoever reposted it. `id` only breaks ties.
 * Expects the items table to be aliased `i`.
 */
function bestLinkFirst(sql: Sql) {
  return sql`(i.url ~* ${DISCUSSION_HOST_RE}), i.published_at ASC, i.id ASC`;
}

/**
 * One date out of `stories.event` as a SQL date, NULL when absent. The validator
 * (sanitizeEvent) only stores real `YYYY-MM-DD` days; the pattern guard is for a
 * row edited by hand, so a bad value reads as "no date" and never fails the query.
 */
function eventDay(sql: Sql, key: 'starts' | 'ends' | 'deadline') {
  return sql`to_date(substring(event->>${key} from '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'), 'YYYY-MM-DD')`;
}

// ---- items ----

export interface UpsertResult {
  /** Rows that did not exist before this call. */
  inserted: Array<{ id: number; source: string; externalId: string; url: string; hasBody: boolean }>;
  /** Total rows touched, inserted plus updated. */
  total: number;
}

/**
 * One multi-row upsert per call (ADR 0001: batch, every statement is a network hop).
 * Conflicts refresh the mutable fields — engagement moves, titles get edited — but
 * never touch `story_id`, so an already-enriched item stays attached to its story.
 */
export async function upsertItems(items: NewItem[]): Promise<UpsertResult> {
  if (items.length === 0) return { inserted: [], total: 0 };
  const sql = db();

  const rows = items.map((i) => ({
    source: i.source,
    external_id: i.externalId,
    lane_hint: i.laneHint,
    url: i.url,
    title: i.title.slice(0, 500),
    body: i.body ?? null,
    author: i.author ?? null,
    engagement: sql.json((i.engagement ?? {}) as never),
    published_at: i.publishedAt,
    story_id: i.storyId ?? null,
  }));

  const result = await sql`
    INSERT INTO items ${sql(
      rows,
      'source',
      'external_id',
      'lane_hint',
      'url',
      'title',
      'body',
      'author',
      'engagement',
      'published_at',
      'story_id',
    )}
    ON CONFLICT (source, external_id) DO UPDATE SET
      title      = EXCLUDED.title,
      url        = EXCLUDED.url,
      body       = COALESCE(EXCLUDED.body, items.body),
      author     = COALESCE(EXCLUDED.author, items.author),
      engagement = EXCLUDED.engagement,
      -- An excluded item must be able to come back. A Hacker News story first
      -- seen at 12 points is stored with the -1 sentinel; ninety minutes later it
      -- is on the front page at 600. Without this, the refreshed engagement was
      -- written but story_id stayed -1 forever, so the stories that grow -- the
      -- ones that matter most -- were exactly the ones silently never enriched.
      -- EXCLUDED.story_id is what the pre-filter decided THIS run: NULL means it
      -- passes now. Rows already attached to a story (> 0) are never touched.
      story_id   = CASE WHEN items.story_id = ${EXCLUDED_STORY_ID}
                        THEN EXCLUDED.story_id
                        ELSE items.story_id END
    RETURNING id::int AS id, source, external_id, url, (body IS NOT NULL) AS has_body,
              (xmax = 0) AS was_inserted
  `;

  const inserted = result
    .filter((r) => r.was_inserted)
    .map((r) => ({
      id: Number(r.id),
      source: r.source as string,
      externalId: r.external_id as string,
      url: r.url as string,
      hasBody: Boolean(r.has_body),
    }));

  return { inserted, total: result.length };
}

/** Attach an extracted article body to an already-stored item. */
export async function setItemBodies(bodies: Array<{ id: number; body: string }>): Promise<number> {
  if (bodies.length === 0) return 0;
  const sql = db();
  const ids = bodies.map((b) => b.id);
  const texts = bodies.map((b) => b.body.slice(0, 2000));
  const res = await sql`
    UPDATE items SET body = v.body
    FROM unnest(${sql.array(ids)}::bigint[], ${sql.array(texts)}::text[]) AS v(id, body)
    WHERE items.id = v.id
  `;
  return res.count;
}

/**
 * The enrichment queue. `story_id IS NULL` is the whole queue implementation
 * (ADR 0001: a cron tick and this query replace a job queue).
 */
export async function getPendingItems(lane: Lane, limit = 60): Promise<Item[]> {
  const sql = db();
  const rows = await sql`
    SELECT id::int AS id, source, external_id, lane_hint, url, title, body, author,
           engagement, published_at, fetched_at, story_id::int AS story_id
    FROM items
    WHERE story_id IS NULL AND lane_hint = ${lane}
    ORDER BY published_at DESC
    LIMIT ${limit}
  `;
  return rows.map(toItem);
}

/**
 * For a snapshot source (`Source.snapshot`): which of these external ids are
 * already stored, and which authors have any row at all. An author with no rows
 * is a watch on its first run, whose listing is stored as already seen.
 */
export async function getSnapshotState(
  source: string,
  externalIds: string[],
): Promise<{ known: Set<string>; authors: Set<string> }> {
  const sql = db();
  const [known, authors] = await Promise.all([
    externalIds.length === 0
      ? Promise.resolve([] as Row[])
      : sql`SELECT external_id FROM items WHERE source = ${source} AND external_id = ANY(${sql.array(externalIds)}::text[])`,
    sql`SELECT DISTINCT author FROM items WHERE source = ${source} AND author IS NOT NULL`,
  ]);
  return {
    known: new Set(known.map((r) => String(r.external_id))),
    authors: new Set(authors.map((r) => String(r.author))),
  };
}

export async function countPendingItems(lane?: Lane): Promise<number> {
  const sql = db();
  const rows = lane
    ? await sql`SELECT count(*)::int AS n FROM items WHERE story_id IS NULL AND lane_hint = ${lane}`
    : await sql`SELECT count(*)::int AS n FROM items WHERE story_id IS NULL`;
  return Number(rows[0].n);
}

/** Pre-filter rejects: stored for the record, never shown to the model. */
export async function markItemsFiltered(ids: number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const sql = db();
  const res = await sql`
    UPDATE items SET story_id = ${EXCLUDED_STORY_ID}
    WHERE id = ANY(${sql.array(ids)}::bigint[]) AND story_id IS NULL
  `;
  return res.count;
}

/** `items.body` is nulled after N days to keep the Free-plan database flat (ADR 0001). */
export async function pruneOldBodies(days = 30): Promise<number> {
  const sql = db();
  const res = await sql`
    UPDATE items SET body = NULL
    WHERE body IS NOT NULL AND published_at < now() - ${`${days} days`}::interval
  `;
  return res.count;
}

// ---- stories ----

/**
 * Context for the clustering call: stories still open in these lanes, so an item
 * arriving at 11:00 can join a story created at 09:00 (ADR 0003). Highest score
 * first, because the cap is there to bound input tokens. Several lanes are passed
 * for a lane group (`laneGroup`), whose items can join a story in any of them.
 *
 * An events story stays open until its last date has passed, however old it is:
 * an event is announced once and then written about for weeks (partners, sign-ups,
 * a reminder), and each of those must join the one story instead of starting another.
 */
export async function getOpenStories(lanes: Lane | Lane[], hours = 48, max = 150): Promise<Story[]> {
  const sql = db();
  const list = Array.isArray(lanes) ? lanes : [lanes];
  const rows = await sql`
    SELECT id::int AS id, lane, title, summary_short, summary_detail, score, event,
           first_seen_at, updated_at, digested_at
    FROM stories
    WHERE lane = ANY(${sql.array(list)}::text[])
      AND (updated_at > now() - ${`${hours} hours`}::interval
           OR (lane = 'events' AND GREATEST(${eventDay(sql, 'starts')}, ${eventDay(sql, 'ends')}, ${eventDay(sql, 'deadline')}) >= current_date))
    ORDER BY score DESC, updated_at DESC
    LIMIT ${max}
  `;
  return rows.map(toStory);
}

export interface ApplyResult {
  created: number;
  /**
   * Stories whose summary or score the model revised: the material updates that
   * docs/scoring.md and ADR 0003 mean by "updated".
   */
  updated: number;
  /**
   * Stories that only gained items, summary and score untouched. Counted apart
   * from `updated` because a run chunks a lane into several calls, and most of
   * these are stories an earlier chunk of the same run created picking up more
   * coverage in a later one. Folding them into `updated` made a quiet run read as
   * if dozens of existing stories had been revised.
   */
  extended: number;
  attached: number;
  dropped: number;
}

/**
 * The enrichment write path: one transaction per model response (ADR 0003).
 *
 * Both material updates and attach-only assignments bump `stories.updated_at`.
 * That column is what makes the digest re-include a story and what orders the
 * feed, so a score-4+ story that was already posted is posted again when it
 * merely gains coverage. ADR 0003 says only material updates should bump it; the
 * attach-only bump also keeps a still-covered story inside getOpenStories' 48 h
 * window, so changing it is a design decision, not a one-line fix.
 *
 * Only a material update clears `done_at`. The reader finished the summary as it
 * stood; a rewritten summary or a new score is a different story to read, while
 * more sources behind the same summary, or a regenerated glossary, are not.
 */
export async function applyAssignments(lane: Lane, result: EnrichResult): Promise<ApplyResult> {
  const sql = db();
  const out: ApplyResult = { created: 0, updated: 0, extended: 0, attached: 0, dropped: 0 };
  const group = laneGroup(lane);

  await sql.begin(async (tx) => {
    for (const a of result.assignments) {
      let storyId: number;

      if (isNewStoryAssignment(a)) {
        const s = a.newStory;
        // The model picks newStory.lane only within the run's lane group; outside
        // it the run's lane wins. A story stamped with an unrelated lane would
        // never come back from getOpenStories for this run, so later items about
        // the same event would spawn a duplicate story instead of joining it.
        const storyLane = group.includes(s.lane) ? s.lane : lane;
        // Facts belong to the events lane only; a story the run's lane pulled
        // back out of it (see above) must not keep them.
        const event = storyLane === 'events' && s.event ? tx.json(s.event as never) : null;
        const [row] = await tx`
          INSERT INTO stories (lane, title, summary_short, summary_detail, score, glossary, event, near_four)
          VALUES (${storyLane}, ${s.title}, ${s.summaryShort}, ${s.summaryDetail}, ${s.score},
                  ${tx.json(s.glossary as never)}, ${event}, ${s.score === 3 ? (s.nearFour ?? null) : null})
          RETURNING id::int AS id
        `;
        storyId = Number(row.id);
        out.created += 1;
      } else {
        storyId = a.storyId;
        const sets: string[] = [];
        if (a.updatedShort !== undefined) sets.push('short');
        if (a.updatedDetail !== undefined) sets.push('detail');
        if (a.updatedScore !== undefined) sets.push('score');
        if (a.updatedGlossary !== undefined) sets.push('glossary');
        if (a.updatedEvent !== undefined) sets.push('event');

        // A new URL alone is not new evidence if the item repeats the exact
        // same text. With no body, require a matching URL as well.
        const evidenceTime = tx`CASE WHEN verified_at IS NULL OR
          ${a.updatedShort !== undefined || a.updatedDetail !== undefined || a.updatedEvent !== undefined}
          OR EXISTS (
            SELECT 1 FROM items incoming
            WHERE incoming.id = ANY(${tx.array(a.itemIds)}::bigint[])
              AND NOT EXISTS (
                SELECT 1 FROM items prev WHERE prev.story_id = stories.id
                  AND prev.title = incoming.title AND prev.body IS NOT DISTINCT FROM incoming.body
                  AND (length(trim(incoming.body)) > 0 OR prev.url = incoming.url)
              )
          ) THEN date_trunc('milliseconds', now()) ELSE COALESCE(evidence_updated_at, updated_at) END`;
        if (sets.length > 0) {
          const res = await tx`
            UPDATE stories SET
              summary_short  = COALESCE(${a.updatedShort ?? null}, summary_short),
              summary_detail = CASE WHEN ${a.updatedDetail !== undefined}
                                    THEN ${a.updatedDetail ?? null} ELSE summary_detail END,
              score          = COALESCE(${a.updatedScore ?? null}, score),
              glossary       = CASE WHEN ${a.updatedGlossary !== undefined}
                                    THEN ${tx.json((a.updatedGlossary ?? []) as never)} ELSE glossary END,
              -- Only an events story has facts. A moved deadline is due a new reminder.
              event_reminded_at = CASE WHEN ${a.updatedEvent !== undefined} AND lane = 'events'
                                         AND event->>'deadline' IS DISTINCT FROM ${a.updatedEvent?.deadline ?? null}
                                       THEN NULL ELSE event_reminded_at END,
              event          = CASE WHEN ${a.updatedEvent !== undefined} AND lane = 'events'
                                    THEN ${tx.json((a.updatedEvent ?? null) as never)} ELSE event END,
              updated_at     = date_trunc('milliseconds', now()),
              evidence_updated_at = ${evidenceTime},
              -- New definitions for the same words are not a new story to read.
              done_at        = CASE WHEN ${a.updatedShort !== undefined || a.updatedDetail !== undefined || a.updatedScore !== undefined}
                                    THEN NULL ELSE done_at END
            WHERE id = ${storyId}
          `;
          out.updated += res.count;
        } else if (a.itemIds.length > 0) {
          // New sources on an unchanged story still count as movement.
          const res = await tx`UPDATE stories SET updated_at = date_trunc('milliseconds', now()),
            evidence_updated_at = ${evidenceTime} WHERE id = ${storyId}`;
          out.extended += res.count;
        }
      }

      if (a.itemIds.length > 0) {
        const res = await tx`
          UPDATE items SET story_id = ${storyId}
          WHERE id = ANY(${tx.array(a.itemIds)}::bigint[]) AND lane_hint = ${lane}
        `;
        out.attached += res.count;
      }
    }

    if (result.dropped.length > 0) {
      const res = await tx`
        UPDATE items SET story_id = ${EXCLUDED_STORY_ID}
        WHERE id = ANY(${tx.array(result.dropped)}::bigint[]) AND story_id IS NULL
      `;
      out.dropped += res.count;
    }
  });

  return out;
}

/**
 * Digest selection (ADR 0004): score >= 4, never digested or changed since the
 * last digest, best first, capped per lane.
 */
export async function getDigestStories(
  lane: Lane,
  minScore = 4,
  limit = 8,
): Promise<StoryWithLink[]> {
  const sql = db();
  const rows = await sql`
    SELECT id::int AS id, lane, title, summary_short, summary_detail, score, glossary, products, event,
           first_seen_at, updated_at, digested_at, done_at,
           verdict, verdict_note, verdict_sources, verified_at, verification_method, evidence_updated_at,
           (SELECT i.url FROM items i WHERE i.story_id = stories.id
             ORDER BY ${bestLinkFirst(sql)} LIMIT 1) AS primary_url
    FROM stories
    WHERE lane = ${lane}
      AND score >= ${minScore}
      AND (digested_at IS NULL OR updated_at > digested_at)
    ORDER BY score DESC, updated_at DESC
    LIMIT ${limit}
  `;
  return rows.map(toStoryWithLink);
}

/** How many days before an event's deadline (or start) the reminder fires. */
export const EVENT_REMINDER_DAYS = 3;

/**
 * The events lane's reminder. A story whose deadline (or start day, when it has no
 * deadline) is at most `days` away gets a new `updated_at`, which puts it back at
 * the top of the feed and makes the digest post it again (getDigestStories), and
 * loses its Done mark. It fires once per story (`event_reminded_at`), and not for
 * a story first seen under two days ago, which the reader has only just been told
 * about. Score 3+ only: lower stories are not shown in the feed by default.
 */
export async function remindUpcomingEvents(days = EVENT_REMINDER_DAYS): Promise<number[]> {
  const sql = db();
  const rows = await sql`
    UPDATE stories
    SET evidence_updated_at = COALESCE(evidence_updated_at, updated_at),
        updated_at = date_trunc('milliseconds', now()), done_at = NULL, event_reminded_at = now()
    WHERE lane = 'events' AND score >= 3 AND event_reminded_at IS NULL
      AND first_seen_at < now() - interval '2 days'
      AND COALESCE(${eventDay(sql, 'deadline')}, ${eventDay(sql, 'starts')})
          BETWEEN current_date AND current_date + ${days}::int
    RETURNING id::int AS id
  `;
  return rows.map((r) => Number(r.id));
}

/**
 * Marks a lane's digest stories. Marking and recording are one transaction so a
 * story can never be marked digested without a `digests` row explaining it.
 *
 * `digests.discord_status` is left over from when digests were posted to Discord
 * (removed 2026-11-20). Older rows hold the HTTP status of that post; new rows
 * hold 0, meaning nothing was sent.
 */
export async function recordDigest(lane: Lane, storyIds: number[]): Promise<void> {
  const sql = db();
  await sql.begin(async (tx) => {
    if (storyIds.length > 0) {
      await tx`
        UPDATE stories SET digested_at = now()
        WHERE id = ANY(${tx.array(storyIds)}::bigint[])
      `;
    }
    await tx`
      INSERT INTO digests (lane, story_ids, discord_status)
      VALUES (${lane}, ${tx.json(storyIds as never)}, 0)
    `;
  });
}

// ---- fact-check ----

/** How many source items one story contributes to its fact-check prompt. */
const MAX_SOURCES_PER_STORY = 8;

/**
 * The items behind each story, best link first, for the fact-check prompt. One
 * statement for the whole lane's selection rather than one per story (ADR 0001).
 */
export async function getStorySources(storyIds: number[]): Promise<Map<number, StorySource[]>> {
  const out = new Map<number, StorySource[]>();
  if (storyIds.length === 0) return out;
  const sql = db();
  const rows = await sql`
    SELECT i.story_id::int AS story_id, i.source, i.url, i.title, i.published_at, left(i.body, 2000) AS body
    FROM items i
    WHERE i.story_id = ANY(${sql.array(storyIds)}::bigint[])
    ORDER BY i.story_id, ${bestLinkFirst(sql)}
  `;
  for (const r of rows) {
    const id = Number(r.story_id);
    const list = out.get(id) ?? [];
    if (list.length >= MAX_SOURCES_PER_STORY) continue;
    list.push({
      source: r.source as string,
      body: r.body as string | null,
      url: r.url as string,
      title: r.title as string,
      publishedAt: r.published_at as Date,
    });
    out.set(id, list);
  }
  return out;
}

/**
 * Stores a verdict and returns it as the story now carries it. `updated_at` is
 * deliberately left alone: see the column comment in schema.sql.
 *
 * A verdict that settles the claim clears `done_at`: the reader marked the story
 * done while it was unconfirmed or disputed and is now owed the outcome, and a
 * story found false is owed a correction whatever it carried before. A re-check
 * only runs after `updated_at` moved (needsCheck), so the story is already near
 * the top of the feed when it returns. The same verdict again changes nothing.
 */
export async function setVerification(
  storyId: number,
  v: Omit<Verification, 'checkedAt'>,
  expectedUpdate?: Date,
): Promise<Verification> {
  const sql = db();
  const [row] = await sql`
    UPDATE stories
    SET verdict = ${v.verdict}, verdict_note = ${v.note},
        verdict_sources = ${sql.json(v.sources as never)}, verified_at = now(),
        verification_method = ${v.method ?? null},
        -- The right-hand side reads the row as it was, so verdict is the old one.
        done_at = CASE WHEN (${v.verdict === 'confirmed'} AND verdict IN ('unconfirmed', 'disputed'))
                         OR (${v.verdict === 'false'} AND verdict IS DISTINCT FROM 'false')
                       THEN NULL ELSE done_at END
    WHERE id = ${storyId}
      ${expectedUpdate ? sql`AND updated_at = ${expectedUpdate}` : sql``}
    RETURNING verified_at
  `;
  if (!row) throw new Error('Story changed during verification');
  return { ...v, checkedAt: (row?.verified_at as Date | undefined) ?? new Date() };
}

/**
 * Default `--since` for `npm run digest`: the last digest, capped at 72 h. Every
 * row is a completed digest: in the Discord days a row was only written after a
 * 2xx, and now it is written when the lane is marked.
 */
export async function getLastDigestAt(maxHours = 72): Promise<Date> {
  const sql = db();
  const rows = await sql`
    SELECT max(sent_at) AS last FROM digests
  `;
  const cap = new Date(Date.now() - maxHours * 3600_000);
  const last = rows[0]?.last as Date | null;
  return last && last > cap ? last : cap;
}

// ---- feed ----

/**
 * One statement per feed page (ADR 0001). Newest day first; inside a day the
 * best first (5, 4, picks, other 3s, ...), then newest change. Keyset pagination
 * on `(day, tier, updated_at, id)` so scrolling never skips or repeats a story
 * when new ones land mid-scroll. Sorting by score inside a day stops a lane from
 * sitting on top only because its enrichment ran last.
 *
 * The page is one side of the done split: stories still to read by default, or
 * only the done ones with `done: true`. Every filter here, including the date
 * window (`since` inclusive, `until` exclusive, both on `updated_at`) and the
 * search, is a plain WHERE clause on the same `updated_at DESC` order, so one
 * cursor shape serves every combination and results never leave date order.
 *
 * Search is `ILIKE` over the title and both summaries, every word required
 * (`searchPatterns`). A personal feed is a few thousand rows; a tsvector index
 * and ranking would buy nothing a reader could notice and would cost the shared
 * cursor.
 */
export async function getFeedPage(opts: {
  lanes?: Lane[];
  minScore?: number;
  cursor?: FeedCursor | null;
  limit?: number;
  done?: boolean;
  since?: Date | null;
  until?: Date | null;
  q?: string;
  /** Also show the day's picks (best score-3 stories) when minScore is above 3. Default true. */
  picks?: boolean;
}): Promise<FeedPage> {
  const sql = db();
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);
  const minScore = opts.minScore ?? DEFAULT_MIN_SCORE;
  const lanes = opts.lanes && opts.lanes.length > 0 ? opts.lanes : null;
  const cursor = opts.cursor ?? null;
  const done = opts.done ?? false;
  const since = opts.since ?? null;
  const until = opts.until ?? null;
  const patterns = searchPatterns(opts.q ?? '');
  const picks = opts.picks ?? true;
  // The feed's day is a Sydney day by owner ruling; TZ is deliberately not read here.
  const tz = FEED_TIME_ZONE;

  const rows = await sql`
    WITH picks AS (
      -- The day's PICKS_PER_DAY best score-3 stories, by the model's near_four.
      -- Done stories keep their slot, so marking one done never promotes another.
      SELECT id FROM (
        SELECT id, row_number() OVER (
                 PARTITION BY (first_seen_at AT TIME ZONE ${tz})::date
                 ORDER BY near_four DESC, id
               ) AS rn
        FROM stories WHERE score = 3 AND near_four IS NOT NULL
      ) ranked WHERE rn <= ${PICKS_PER_DAY}
    ), tiered AS (
      SELECT st.*, (p.id IS NOT NULL) AS pick,
             (st.updated_at AT TIME ZONE ${tz})::date AS feed_day,
             CASE WHEN p.id IS NOT NULL THEN 7 ELSE st.score * 2 END AS tier
      FROM stories st LEFT JOIN picks p ON p.id = st.id
    ), ranked AS (
      -- Rank inside each lane's day for LANE_DAILY_CAP. Done stories keep their
      -- slot, as with picks, so marking one done never promotes another.
      SELECT t.*, row_number() OVER (
               PARTITION BY t.lane, t.feed_day ORDER BY t.tier DESC, t.updated_at DESC, t.id DESC
             ) AS lane_rn
      FROM tiered t
    )
    -- Web deployments can precede the digest migration. The mapper reads
    -- optional verification columns when present and exposes only feed fields.
    SELECT s.*, to_char(s.feed_day, 'YYYY-MM-DD') AS cursor_day,
           cnt.item_count, cnt.primary_url
    FROM ranked s
    LEFT JOIN LATERAL (
      -- One pass over the story's items for both the count and the link, ordered
      -- inside the aggregate so the article wins over the thread about it.
      SELECT count(*)::int AS item_count,
             (array_agg(i.url ORDER BY ${bestLinkFirst(sql)}))[1] AS primary_url
      FROM items i WHERE i.story_id = s.id
    ) cnt ON true
    WHERE (s.score >= ${minScore} OR (${picks} AND s.pick))
      ${done ? sql`AND s.done_at IS NOT NULL` : sql`AND s.done_at IS NULL`}
      ${
        lanes
          ? sql`AND s.lane = ANY(${sql.array(lanes)}::text[])`
          : sql`AND s.lane_rn <= COALESCE((${sql.json(LANE_DAILY_CAP as never)}::jsonb ->> s.lane)::int, 2147483647)`
      }
      ${since ? sql`AND s.updated_at >= ${since}` : sql``}
      ${until ? sql`AND s.updated_at < ${until}` : sql``}
      ${
        patterns.length > 0
          ? sql`AND concat_ws(' ', s.title, s.summary_short, s.summary_detail) ILIKE ALL(${sql.array(patterns)}::text[])`
          : sql``
      }
      ${
        cursor
          ? sql`AND (s.feed_day, s.tier, s.updated_at, s.id) <
                (${cursor.day}::date, ${cursor.tier}::int, ${cursor.updatedAt}::timestamptz, ${cursor.id}::bigint)`
          : sql``
      }
    ORDER BY s.feed_day DESC, s.tier DESC, s.updated_at DESC, s.id DESC
    LIMIT ${limit + 1}
  `;

  const page = rows.slice(0, limit);
  const stories: StoryWithCount[] = page.map((r) => ({
    ...toStoryWithLink(r),
    itemCount: Number(r.item_count ?? 0),
    pick: r.pick === true,
  }));
  // Exact because stories.updated_at is stored at millisecond precision, which is
  // all a JavaScript Date can carry. See the column comment in schema.sql.
  const last = stories[stories.length - 1];
  const lastRow = page[page.length - 1];
  const nextCursor =
    rows.length > limit && last && lastRow
      ? {
          day: lastRow.cursor_day as string,
          tier: Number(lastRow.tier),
          updatedAt: last.updatedAt.toISOString(),
          id: last.id,
        }
      : null;

  return { stories, nextCursor };
}

/**
 * The Done button. Idempotent: marking a done story done again keeps its original
 * `done_at`, so a phone and a desktop both pressing it cannot race into a later
 * timestamp. `updated_at` is left alone (column comment in schema.sql). Returns
 * the story's new state, or null when there is no such story.
 */
export async function setStoryDone(id: number, done: boolean): Promise<{ doneAt: Date | null } | null> {
  const sql = db();
  const [row] = await sql`
    UPDATE stories
    SET done_at = CASE WHEN ${done} THEN COALESCE(done_at, now()) ELSE NULL END
    WHERE id = ${id}
    RETURNING done_at
  `;
  if (!row) return null;
  return { doneAt: (row.done_at as Date | null) ?? null };
}

// ---- glossary backfill ----

/**
 * Stories whose glossary was never generated (NULL, as opposed to an empty array),
 * newest first. Only scripts/glossary-backfill.ts reads this: enrichment writes a
 * glossary on every story it creates.
 */
export async function getStoriesWithoutGlossary(minScore: number, limit: number): Promise<Story[]> {
  const sql = db();
  const rows = await sql`
    SELECT id::int AS id, lane, title, summary_short, summary_detail, score,
           first_seen_at, updated_at, digested_at
    FROM stories
    WHERE glossary IS NULL AND score >= ${minScore}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${limit}
  `;
  return rows.map(toStory);
}

/** Stories with at least one term that has no full definition yet, newest first. */
export async function getStoriesMissingFullTerms(minScore: number, limit: number): Promise<Story[]> {
  const sql = db();
  const rows = await sql`
    SELECT id::int AS id, lane, title, summary_short, summary_detail, score, glossary,
           first_seen_at, updated_at, digested_at
    FROM stories
    WHERE score >= ${minScore}
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(glossary) t WHERE t->>'full' IS NULL)
    ORDER BY updated_at DESC, id DESC
    LIMIT ${limit}
  `;
  return rows.map(toStory);
}

/** Writes backfilled glossaries. Leaves `updated_at` alone: new definitions are not news. */
export async function setGlossaries(entries: Array<{ id: number; glossary: GlossaryTerm[] }>): Promise<number> {
  if (entries.length === 0) return 0;
  const sql = db();
  let written = 0;
  await sql.begin(async (tx) => {
    for (const e of entries) {
      const res = await tx`UPDATE stories SET glossary = ${tx.json(e.glossary as never)} WHERE id = ${e.id}`;
      written += res.count;
    }
  });
  return written;
}

// ---- products & tech ----

/**
 * Stories whose products section was never written (NULL, not an empty array),
 * newest first, with their glossary so the explainer does not repeat a Term.
 * `since` limits it to stories first seen after that time: the worker passes one
 * so it only explains new stories, and leaves the old ones to the backfill.
 */
export async function getStoriesWithoutProducts(
  minScore: number,
  limit: number,
  since: Date | null = null,
): Promise<Story[]> {
  const sql = db();
  const rows = await sql`
    SELECT id::int AS id, lane, title, summary_short, summary_detail, score, glossary,
           first_seen_at, updated_at, digested_at, verdict, verdict_note, verdict_sources,
           verified_at, verification_method, evidence_updated_at
    FROM stories
    WHERE products IS NULL AND score >= ${minScore}
      ${since ? sql`AND first_seen_at >= ${since}` : sql``}
    ORDER BY updated_at DESC, id DESC
    LIMIT ${limit}
  `;
  return rows.map(toStory);
}

/** Writes products sections. Leaves `updated_at` alone: an explanation is not news. */
export async function setProducts(entries: Array<{ id: number; products: ProductEntry[] }>): Promise<number> {
  if (entries.length === 0) return 0;
  const sql = db();
  let written = 0;
  await sql.begin(async (tx) => {
    for (const e of entries) {
      const res = await tx`UPDATE stories SET products = ${tx.json(e.products as never)} WHERE id = ${e.id}`;
      written += res.count;
    }
  });
  return written;
}

/** The expanded card and the `/story/[id]` permalink. */
export async function getStoryWithItems(id: number): Promise<StoryWithItems | null> {
  const sql = db();
  const [row] = await sql`
    SELECT stories.*,
           (SELECT i.url FROM items i WHERE i.story_id = stories.id
             ORDER BY ${bestLinkFirst(sql)} LIMIT 1) AS primary_url,
           (SELECT count(*)::int FROM items i WHERE i.story_id = stories.id) AS item_count
    FROM stories WHERE id = ${id}
  `;
  if (!row) return null;

  const items = await sql`
    SELECT id::int AS id, source, url, title, author, engagement, published_at
    FROM items WHERE story_id = ${id}
    ORDER BY published_at DESC
    LIMIT 50
  `;

  return {
    ...toStoryWithLink(row),
    itemCount: Number(row.item_count ?? 0),
    items: items.map((r) => ({
      id: Number(r.id),
      source: r.source as string,
      url: r.url as string,
      title: r.title as string,
      author: (r.author as string | null) ?? null,
      engagement: (r.engagement as Item['engagement']) ?? {},
      publishedAt: r.published_at as Date,
    })),
  };
}

// ---- prices ----

export async function insertPriceSnapshots(
  snaps: Array<{ symbol: string; price: number; ts?: Date }>,
): Promise<number> {
  if (snaps.length === 0) return 0;
  const sql = db();
  const rows = snaps.map((s) => ({ symbol: s.symbol, price: s.price, ts: s.ts ?? new Date() }));
  const res = await sql`INSERT INTO price_snapshots ${sql(rows, 'symbol', 'price', 'ts')}`;
  return res.count;
}

/** Oldest snapshot inside the window, for 24 h move detection when the API omits it. */
export async function getPriceAt(symbol: string, hoursAgo: number): Promise<number | null> {
  const sql = db();
  const rows = await sql`
    SELECT price FROM price_snapshots
    WHERE symbol = ${symbol} AND ts <= now() - ${`${hoursAgo} hours`}::interval
    ORDER BY ts DESC LIMIT 1
  `;
  return rows[0] ? Number(rows[0].price) : null;
}

// ---- runs (the only observability, ADR 0001) ----

export async function startRun(job: string): Promise<number> {
  const sql = db();
  const [row] = await sql`INSERT INTO runs (job) VALUES (${job}) RETURNING id::int AS id`;
  return Number(row.id);
}

export async function finishRun(
  id: number,
  ok: boolean,
  counts: Record<string, unknown> = {},
  error?: string | null,
): Promise<void> {
  const sql = db();
  await sql`
    UPDATE runs
    SET finished_at = now(), ok = ${ok}, counts = ${sql.json(counts as never)},
        error = ${error ? String(error).slice(0, 4000) : null}
    WHERE id = ${id}
  `;
}

/** Convenience wrapper: start a run row, time the work, always close the row out. */
export async function withRun<T>(
  job: string,
  fn: () => Promise<{ result: T; counts?: Record<string, unknown> }>,
): Promise<T> {
  const runId = await startRun(job);
  try {
    const { result, counts } = await fn();
    await finishRun(runId, true, counts ?? {});
    return result;
  } catch (err) {
    await finishRun(runId, false, {}, err instanceof Error ? err.message : String(err));
    throw err;
  }
}
