/** Verify lane picks in bounded batches. A failed check never gets a verdict. */
import { finishRun, getStorySources, setVerification, startRun } from '../db/queries';
import type { Lane, StorySource, StoryWithLink, Verdict, Verification } from '../db/types';
import { env } from '../env';
import { extractJsonObject } from '../enrich/schema';
import { complete, formatCost, sumUsage, type CompletionOptions, type CompletionResult } from '../enrich/transport';
import { buildVerifySystemPrompt, buildVerifyUserPrompt, SOURCE_PROMPT, VERIFY_PROMPT_VERSION } from './prompt';
import { batchAnswers, SOURCE_BATCH_SCHEMA, WEB_BATCH_SCHEMA } from './schema';
import { planCheck, sourceVerdict, webVerdict, type Check } from './policy';

// Three full checks fit the API's eight-search tool budget with room to follow up.
const WEB_BATCH_SIZE = 3;
const SOURCE_BATCH_SIZE = 6;

export interface VerifyResult {
  /** The input stories in the same order, each with its verdict filled in if it has one. */
  stories: StoryWithLink[];
  /** Stories that got a verdict in this call. */
  checked: number;
  /** Stories whose check failed. They stay unchecked. */
  failed: number;
  costUsd: number;
}

export interface VerifyDeps {
  /** Injectable so tests never spawn the CLI or touch the network. */
  completer?: (system: string, user: string, opts: CompletionOptions) => Promise<CompletionResult>;
  now?: Date;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function needsCheck(story: StoryWithLink): boolean {
  const v = story.verification;
  return !v || (v.stale ?? v.checkedAt < story.updatedAt);
}

function batches(checks: Check[], size: number): Check[][] {
  const out: Check[][] = [];
  // Keep the highest-ranked remaining story first and group stories about the
  // same named product or organisation so a search can serve related claims.
  const remaining = [...checks];
  while (remaining.length) {
    const first = remaining.shift()!;
    const names = first.story.title.match(/\b[A-Z][\w.-]{2,}/g) ?? [];
    const batch = [first];
    while (batch.length < size && remaining.length) {
      const i = remaining.findIndex(c => names.some(name => c.story.title.includes(name)));
      batch.push(...remaining.splice(Math.max(0, i), 1));
    }
    out.push(batch);
  }
  return out;
}

export async function verifyStories(
  lane: Lane,
  stories: StoryWithLink[],
  deps: VerifyDeps = {},
): Promise<VerifyResult> {
  const unchanged: VerifyResult = { stories, checked: 0, failed: 0, costUsd: 0 };
  if (!env.verifyStories) return unchanged;

  const due = stories.filter(needsCheck);
  if (due.length === 0) return unchanged;

  // The run row records the work and must never be the reason it does not happen,
  // the same rule lib/digest/run.ts follows.
  let runId: number | null = null;
  try {
    runId = await startRun(`verify:${lane}`);
  } catch (err) {
    console.warn(`verify ${lane}: could not open a runs row: ${errorText(err)}`);
  }

  let sources = new Map<number, StorySource[]>();
  try {
    sources = await getStorySources(due.map((s) => s.id));
  } catch (err) {
    // The title and summary are enough to search on; the item list only helps.
    console.warn(`verify ${lane}: could not load source items: ${errorText(err)}`);
  }

  const planned = due.map(s => planCheck(s, sources.get(s.id) ?? []));
  const verdictById = new Map<number, Verification>();
  const tally: Partial<Record<Verdict, number>> = {};
  const usage: CompletionResult['usage'][] = [];
  let calls = 0;
  let costUsd = 0;
  const now = deps.now ?? new Date();

  async function checkBatch(batch: Check[], local: boolean): Promise<Check[]> {
    const user = local ? JSON.stringify(batch.map(({ story, primary, sources }) => ({
      id: story.id, title: story.title, summary: story.summaryShort, detail: story.summaryDetail,
      primary, otherTitles: sources.filter(s => s !== primary).map(s => s.title),
    }))) : batch.map(({ story, sources, mode }) =>
      `ID ${story.id} | ${mode === 'routine' ? 'ROUTINE' : 'FULL'}\n${buildVerifyUserPrompt(story, sources, now)}`
    ).join('\n---\n');
    let answers: ReturnType<typeof batchAnswers>;
    try {
      calls++;
      const completion = await (deps.completer ?? complete)(
        local ? SOURCE_PROMPT : buildVerifySystemPrompt(), user,
        { stage: 'verify', schema: local ? SOURCE_BATCH_SCHEMA : WEB_BATCH_SCHEMA, webSearch: !local,
          effort: local || env.llmTransport === 'codex' ? 'low' : 'medium', timeoutMs: 300_000 },
      );
      usage.push(completion.usage);
      costUsd += completion.costUsd ?? 0;
      answers = batchAnswers(extractJsonObject(completion.text));
    } catch (err) {
      console.warn(`verify ${lane}: batch ${batch.map(c => c.story.id)} failed — ${errorText(err)}`);
      return [];
    }

    const deferred: Check[] = [];
    for (const check of batch) {
      const { story, primary } = check;
      const answer = answers.get(story.id);
      const value = local ? primary && sourceVerdict(primary, answer) : webVerdict(answer);
      if (!value) {
        if (local) deferred.push({ ...check, mode: 'full' });
        else console.warn(`verify ${lane}: invalid or missing answer for story ${story.id}`);
        continue;
      }
      try {
        const saved = await setVerification(story.id, value, story.updatedAt);
        verdictById.set(story.id, saved);
        tally[saved.verdict] = (tally[saved.verdict] ?? 0) + 1;
      } catch (err) {
        console.warn(`verify ${lane}: story ${story.id} write failed — ${errorText(err)}`);
      }
    }
    return deferred;
  }

  const local = planned.filter(c => c.mode === 'source');
  const deferred = await Promise.all(batches(local, SOURCE_BATCH_SIZE).map(b => checkBatch(b, true)));
  const web = [...planned.filter(c => c.mode !== 'source'), ...deferred.flat()];
  await Promise.all(batches(web, WEB_BATCH_SIZE).map(b => checkBatch(b, false)));
  const sourceBacked = [...verdictById.values()].filter(v => v.method === 'source').length;

  const checked = verdictById.size;
  const failed = due.length - checked;

  if (runId !== null) {
    try {
      await finishRun(
        runId,
        failed === 0,
        { lane, due: due.length, checked, failed, calls, sourceBacked, ...sumUsage(usage), ...tally, costUsd: Number(costUsd.toFixed(6)), promptVersion: VERIFY_PROMPT_VERSION },
        failed > 0 ? `${failed} of ${due.length} checks failed` : null,
      );
    } catch (err) {
      console.warn(`verify ${lane}: could not close runs row ${runId}: ${errorText(err)}`);
    }
  }

  const summary = Object.entries(tally)
    .map(([verdict, count]) => `${count} ${verdict}`)
    .join(', ');
  console.log(
    `verify ${lane}: ${checked} of ${due.length} checked in ${calls} calls, ${sourceBacked} source-backed${summary ? ` (${summary})` : ''}` +
      `${failed > 0 ? `, ${failed} failed` : ''} | ${formatCost(costUsd)}`,
  );

  // A story whose re-check failed loses its old verdict here rather than keeping
  // it: that verdict was about the story before it changed.
  const dueIds = new Set(due.map((s) => s.id));
  return {
    stories: stories.map((s) =>
      dueIds.has(s.id) ? { ...s, verification: verdictById.get(s.id) ?? null } : s,
    ),
    checked,
    failed,
    costUsd,
  };
}
