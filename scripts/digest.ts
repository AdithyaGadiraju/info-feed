/**
 * `npm run digest` — the primary way info-feed is used (ADR 0001).
 *
 * No machine is assumed to be always on, so this runs the whole pipeline once and
 * exits. Each lane's stories land in the web feed as soon as that lane is
 * enriched. It holds no source or LLM logic of its own. (It used to post each lane
 * to Discord too; that was removed on 2026-11-20.)
 *
 * The lanes overlap. Ingestion still runs one lane at a time, but a lane's model
 * work (enrichment, then the fact-check of its digest stories) starts the moment
 * its ingestion ends and runs alongside every other lane's. Model calls are nearly
 * all of the wall-clock time, so the run takes about as long as its slowest lane
 * rather than the sum of all of them.
 *
 * Cross-platform by construction: plain Node, no shell syntax, no native modules.
 */
import { formatCost, formatUsage, startDigestUsage } from '../lib/enrich/transport';
import { env } from '../lib/env';
import { closeDb, dashboardUrl, isProjectPausedError } from '../lib/db/client';
import { migrate } from '../lib/db/migrate';
import { getLastDigestAt } from '../lib/db/queries';
import { isLane, LANES, type Lane, type StoryWithLink } from '../lib/db/types';
import { sourcesConfig } from '../config/sources';
import { ingest } from '../lib/sources/index';
import { enrichLane } from '../lib/enrich/run';
import { explainNewStories } from '../lib/explain/run';
import { digestLane, prepareLane } from '../lib/digest/run';
import { logToFile } from '../lib/runLog';

const MAX_SINCE_HOURS = 72;

/**
 * The last digest's time is when its stories were marked, minutes after that run
 * fetched its sources. An item published in between is older than that time, so the
 * next run would skip it for good. The window therefore starts this much earlier;
 * items already stored are matched by id and are not enriched twice.
 */
const SINCE_OVERLAP_MS = 60 * 60_000;

interface Args {
  lanes: Lane[];
  sinceHours: number | null;
}

function parseArgs(argv: string[]): Args {
  let lanes: Lane[] = [...sourcesConfig.laneOrder];
  let sinceHours: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--lane' || arg === '--lanes') {
      const value = argv[i + 1];
      if (!value) throw new Error('--lane needs a lane name');
      const names = value.split(',').map((s) => s.trim()).filter(Boolean);
      const bad = names.filter((n) => !isLane(n));
      if (bad.length > 0) {
        throw new Error(`unknown lane(s): ${bad.join(', ')}. Valid: ${LANES.join(', ')}`);
      }
      // Keep the configured order rather than the order they were typed, so the
      // log always lists lanes in the same sequence. Naming a paused lane
      // explicitly runs it anyway; only the default run skips it.
      const wanted = new Set(names);
      lanes = LANES.filter((l) => wanted.has(l));
      i += 1;
    } else if (arg === '--since') {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--since needs a number of hours');
      sinceHours = Math.min(value, MAX_SINCE_HOURS);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npm run digest -- [--lane ai,markets] [--since 24]');
      process.exit(0);
    }
  }

  return { lanes, sinceHours };
}

interface LaneOutcome {
  lane: Lane;
  fetched: number;
  stored: number;
  filtered: number;
  created: number;
  updated: number;
  /** Digest stories that got a fact-check verdict in this run. */
  checked: number;
  costUsd: number;
  /** Stories selected, fact-checked and marked digested. */
  digested: number;
  error?: string;
}

/**
 * Runs tasks one at a time, in the order they were queued.
 *
 * Ingestion is the one stage that must not overlap. Reddit's limit is a single
 * per-address budget (lib/sources/reddit.ts spaces its own requests for that
 * reason), so seven lanes fetching at once would get the whole address throttled.
 */
function serialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
}

interface PreparedLane {
  out: LaneOutcome;
  /** Selected and fact-checked, ready to mark. Null when the lane failed before that. */
  stories: StoryWithLink[] | null;
}

/**
 * Everything a lane needs before it can be posted. Never rejects: a failure is
 * recorded on the outcome, because this promise is left unawaited while earlier
 * lanes are marked.
 */
async function prepare(
  lane: Lane,
  since: Date,
  ingestInTurn: ReturnType<typeof serialQueue>,
): Promise<PreparedLane> {
  const out: LaneOutcome = {
    lane,
    fetched: 0,
    stored: 0,
    filtered: 0,
    created: 0,
    updated: 0,
    checked: 0,
    costUsd: 0,
    digested: 0,
  };

  try {
    const ingested = await ingestInTurn(() => ingest({ lanes: [lane], since, job: `ingest:${lane}` }));
    out.fetched = ingested.fetched;
    out.stored = ingested.stored;
    out.filtered = ingested.filtered;
    if (ingested.failed.length > 0) {
      console.warn(
        `  ${lane}: ${ingested.failed.length} source(s) failed: ${ingested.failed
          .map((f) => f.source)
          .join(', ')}`,
      );
    }

    const enriched = await enrichLane(lane);
    out.created = enriched.created;
    out.updated = enriched.updated;
    out.costUsd = enriched.costUsd;

    const prepared = await prepareLane(lane);
    out.checked = prepared.checked;
    out.costUsd += prepared.costUsd;
    // A check skipped after quota exhaustion must remain eligible next time.
    const stories = env.llmTransport === 'codex' && prepared.failed > 0
      ? prepared.stories.filter(story => story.verification !== null)
      : prepared.stories;
    return { out, stories };
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
    return { out, stories: null };
  }
}

async function mark({ out, stories }: PreparedLane): Promise<LaneOutcome> {
  if (stories === null) return out;
  try {
    out.digested = (await digestLane(out.lane, { prepared: stories })).digested;
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
  }
  return out;
}

async function main(): Promise<void> {
  const { lanes, sinceHours } = parseArgs(process.argv.slice(2));

  // Everything printed from here on is also in logs/digest.log, replaced each run.
  logToFile('digest');

  // The schema is applied on every run so a fresh checkout on a second machine
  // needs no separate setup step (ADR 0001).
  await migrate();

  const since = sinceHours
    ? new Date(Date.now() - sinceHours * 3600_000)
    : new Date((await getLastDigestAt(MAX_SINCE_HOURS)).getTime() - SINCE_OVERLAP_MS);

  const usage = env.llmTransport === 'codex' ? startDigestUsage() : undefined;
  const startedAt = new Date();
  console.log(
    `info-feed digest · ${lanes.join(', ')} · since ${since.toISOString()} · model ${env.modelLabel}`,
  );

  // Every lane starts now; the loop below only decides the order they are logged in.
  const ingestInTurn = serialQueue();
  const preparing = lanes.map((lane) => prepare(lane, since, ingestInTurn));

  const outcomes: LaneOutcome[] = [];
  for (const [i, lane] of lanes.entries()) {
    const outcome = await mark(await preparing[i]);
    outcomes.push(outcome);
    const status = outcome.error ? `FAILED (${outcome.error})` : `${outcome.digested} digested`;
    console.log(
      `  ${lane}: ${outcome.fetched} fetched, ${outcome.stored} stored, ${outcome.filtered} filtered, ` +
        `${outcome.created} new stories, ${outcome.updated} updated, ${outcome.checked} fact-checked, ` +
        `${formatCost(outcome.costUsd)} · ${status}`,
    );
  }

  const failed = outcomes.filter((o) => o.error).map((o) => o.lane);

  // The products & tech section for the stories this run wrote. Last, so its web
  // searches never hold up the lanes; the web feed shows it once written.
  let explainCost = 0;
  try {
    const explained = await explainNewStories();
    explainCost = explained.costUsd;
    if (explained.picked > 0) {
      console.log(
        `  products & tech: ${explained.written} of ${explained.picked} stories, ` +
          `${explained.entries} entries, ${formatCost(explained.costUsd)}`,
      );
    }
  } catch (err) {
    console.warn(`  products & tech failed: ${err instanceof Error ? err.message : err}`);
  }

  const totalCost = outcomes.reduce((sum, o) => sum + o.costUsd, 0) + explainCost;
  const totalDigested = outcomes.reduce((sum, o) => sum + o.digested, 0);
  console.log(
    `Done in ${((Date.now() - startedAt.getTime()) / 1000).toFixed(1)}s · ` +
      `${totalDigested} stories digested · ${formatCost(totalCost)}`,
  );

  if (usage) {
    console.log(`Codex: ${usage.calls} calls attempted | ${formatUsage(usage.tokens)}`);
    if (usage.stopReason) console.warn(`${usage.stopReason}. Digest incomplete.`);
  }

  // Only a total failure is worth a non-zero exit. One dead lane is normal.
  if (failed.length === lanes.length) {
    console.error('Every lane failed.');
    process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    if (isProjectPausedError(err)) {
      console.error(`Supabase project paused, resume it at ${dashboardUrl()}`);
    } else {
      console.error('Digest failed:', err instanceof Error ? err.message : err);
    }
    process.exitCode = 1;
  })
  .finally(() => closeDb().catch(() => {}));
