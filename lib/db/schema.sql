-- info-feed schema (ADR 0001). Applied idempotently by lib/db/migrate.ts.
-- Every statement must be safe to run repeatedly: this file IS the migration.

-- Raw ingested items, one row per (source, external_id).
--   story_id semantics:
--     NULL  -> pending, waiting for enrichment
--     -1    -> excluded (engagement pre-filter rejected it, or the model dropped it as noise)
--     > 0   -> assigned to that story
-- story_id is deliberately NOT a foreign key because of the -1 sentinel (see ADR 0001 Deviations).
CREATE TABLE IF NOT EXISTS items (
  id           bigserial PRIMARY KEY,
  source       text        NOT NULL,
  external_id  text        NOT NULL,
  lane_hint    text        NOT NULL,
  url          text        NOT NULL,
  title        text        NOT NULL,
  body         text,
  author       text,
  engagement   jsonb       NOT NULL DEFAULT '{}'::jsonb,
  published_at timestamptz NOT NULL,
  fetched_at   timestamptz NOT NULL DEFAULT now(),
  story_id     bigint,
  CONSTRAINT items_source_external_id_key UNIQUE (source, external_id)
);

-- The pending-item queue is the hottest query in the system.
CREATE INDEX IF NOT EXISTS items_pending_idx   ON items (lane_hint, published_at DESC) WHERE story_id IS NULL;
CREATE INDEX IF NOT EXISTS items_story_id_idx  ON items (story_id);
CREATE INDEX IF NOT EXISTS items_published_idx ON items (published_at DESC);

-- Clustered, summarised, scored stories. The product surface.
CREATE TABLE IF NOT EXISTS stories (
  id             bigserial PRIMARY KEY,
  lane           text        NOT NULL,
  title          text        NOT NULL,
  summary_short  text        NOT NULL,
  summary_detail text,
  score          smallint    NOT NULL CHECK (score BETWEEN 1 AND 5),
  first_seen_at  timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  -- Millisecond precision is deliberate. The feed pages on (updated_at, id), and
  -- the cursor makes a round trip through JavaScript, where a Date holds only
  -- milliseconds. A microsecond-precision column meant the cursor was always
  -- slightly in the past, so every row tied on the truncated value compared
  -- greater and was skipped -- and ties are the normal case, because one
  -- enrichment transaction stamps its whole chunk with a single now().
  -- Truncating at the source keeps the cursor exact and the index intact.
  updated_at     timestamptz NOT NULL DEFAULT date_trunc('milliseconds', now()),
  digested_at    timestamptz
);

-- Feed page query: lane filter + min score, cursor on (updated_at, id).
CREATE INDEX IF NOT EXISTS stories_feed_idx   ON stories (updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS stories_lane_idx   ON stories (lane, score DESC, updated_at DESC);
-- Digest selection: undigested or updated since the last digest.
CREATE INDEX IF NOT EXISTS stories_digest_idx ON stories (lane, score DESC, digested_at);

-- One row per lane digest: the stories it picked and fact-checked. discord_status
-- is the HTTP status of the old Discord post (removed 2026-11-20); new rows hold 0.
CREATE TABLE IF NOT EXISTS digests (
  id             bigserial PRIMARY KEY,
  sent_at        timestamptz NOT NULL DEFAULT now(),
  lane           text        NOT NULL,
  story_ids      jsonb       NOT NULL DEFAULT '[]'::jsonb,
  discord_status integer     NOT NULL
);

CREATE INDEX IF NOT EXISTS digests_sent_at_idx ON digests (sent_at DESC);

-- Watchlist prices, used for 24h move detection (ADR 0002).
CREATE TABLE IF NOT EXISTS price_snapshots (
  id     bigserial PRIMARY KEY,
  symbol text        NOT NULL,
  price  double precision NOT NULL,
  ts     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS price_snapshots_symbol_ts_idx ON price_snapshots (symbol, ts DESC);

-- The only observability. Every job writes a row.
CREATE TABLE IF NOT EXISTS runs (
  id          bigserial PRIMARY KEY,
  job         text        NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  ok          boolean,
  counts      jsonb       NOT NULL DEFAULT '{}'::jsonb,
  error       text
);

CREATE INDEX IF NOT EXISTS runs_job_started_idx ON runs (job, started_at DESC);

-- Idempotent fixups for databases created before the millisecond decision above.
ALTER TABLE stories ALTER COLUMN updated_at    SET DEFAULT date_trunc('milliseconds', now());
ALTER TABLE stories ALTER COLUMN first_seen_at SET DEFAULT date_trunc('milliseconds', now());
UPDATE stories SET updated_at = date_trunc('milliseconds', updated_at)
 WHERE updated_at <> date_trunc('milliseconds', updated_at);

-- Fact-check result for a story (lib/verify). All four are NULL until the story has
-- been checked, which happens when it is selected for a digest. Writing a verdict
-- never touches updated_at: a check is not a change to the story, and bumping it
-- would re-sort the feed and put the story back into the next digest.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS verdict         text;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS verdict_note    text;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS verdict_sources jsonb;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS verified_at     timestamptz;
-- NULL evidence_updated_at falls back to updated_at for older rows.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS evidence_updated_at timestamptz;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS verification_method text;

-- Definitions of the jargon in a story's summaries (lib/enrich), a JSON array of
-- {term, definition, full}. NULL means never generated: stories from before the
-- column existed, which scripts/glossary-backfill.ts fills in. [] means generated
-- and the story has no jargon worth defining.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS glossary jsonb;

-- When the reader pressed Done on the story in the web feed. NULL means still to
-- read. The feed hides done stories unless asked for them (?done=1); the digest
-- ignores the column. A material update by enrichment (summary or score rewritten
-- in applyAssignments) clears it, because the reader finished a different version
-- of the story; merely gaining more sources does not. Writing it never touches
-- updated_at: finishing a story is not a change to it.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS done_at timestamptz;

-- Explanations of the niche products and technologies a story names (lib/explain),
-- a JSON array of {name, kind, maker, access, url, definition, full}. NULL means not
-- written yet: the worker explains new stories after enrichment, and
-- scripts/products-backfill.ts does older ones. [] means written, and the story
-- names nothing worth explaining. Writing it never touches updated_at.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS products jsonb;
CREATE INDEX IF NOT EXISTS stories_products_pending_idx ON stories (updated_at DESC) WHERE products IS NULL;

-- Events lane (lib/enrich). `event` is the facts line of an event the reader could
-- take part in: {kind, starts, ends, deadline, deadlineLabel, where, cost, prize},
-- with dates as 'YYYY-MM-DD' text. NULL on every story outside the events lane.
-- `event_reminded_at` is when the story was put back at the top of the feed and
-- into the digest ahead of its deadline (remindUpcomingEvents); NULL means not yet.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS event             jsonb;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS event_reminded_at timestamptz;
-- Picks (lib/enrich, getFeedPage). For a new score-3 story the model rates how
-- close it is to a 4, 1-10. The feed shows the day's PICKS_PER_DAY best of them
-- beside the 4+ stories. NULL on every other story, and on 3s from before this.
ALTER TABLE stories ADD COLUMN IF NOT EXISTS near_four smallint CHECK (near_four BETWEEN 1 AND 10);
