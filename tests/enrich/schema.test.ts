import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import type { EnrichResult, Item, Lane } from '../../lib/db/types';
import { buildSystemPrompt, buildUserPrompt } from '../../lib/enrich/prompt';
import {
  extractJsonObject,
  MAX_GLOSSARY_TERMS,
  sanitizeEvent,
  sanitizeGlossary,
  validateEnrichResult,
} from '../../lib/enrich/schema';
import { completeViaCli } from '../../lib/enrich/transport';

const PENDING = [1, 2, 3, 4];
const OPEN = [10, 11];

/** A response that satisfies every rule, used as the base for the negative cases. */
function validResponse(): Record<string, unknown> {
  return {
    assignments: [
      {
        itemIds: [1, 2],
        newStory: {
          lane: 'ai',
          title: 'Lab ships a new frontier model',
          summaryShort: 'A lab released a new frontier model. Pricing and limits are published.',
          summaryDetail: '**What happened.** A lab released a new model, per "Lab ships model".',
          score: 4,
          glossary: [{ term: 'Frontier model', definition: 'One of the most capable models available at the time.' }],
        },
      },
      { itemIds: [3], storyId: 10, updatedShort: 'The rollout now covers every region.' },
    ],
    dropped: [4],
  };
}

function validate(body: unknown) {
  return validateEnrichResult(body, PENDING, OPEN);
}

describe('validateEnrichResult', () => {
  it('keeps nearFour only on a score-3 story, and never fails a batch over it', () => {
    const story = (score: number, nearFour: unknown) => {
      const body = validResponse();
      const a = (body.assignments as Array<Record<string, unknown>>)[0];
      a.newStory = { ...(a.newStory as object), score, nearFour };
      const result = validate(body);
      expect(result.ok).toBe(true);
      if (!result.ok) return undefined;
      const first = result.value.assignments[0];
      return 'newStory' in first ? first.newStory.nearFour : undefined;
    };
    expect(story(3, 8)).toBe(8);
    expect(story(4, 8)).toBeUndefined();
    expect(story(3, 11)).toBeUndefined();
    expect(story(3, 'high')).toBeUndefined();
  });

  it('accepts a well-formed response', () => {
    const result = validate(validResponse());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.leftover).toEqual([]);
    expect(result.value.dropped).toEqual([4]);
    expect(result.value.assignments).toHaveLength(2);
  });

  it('rejects an item id that was not in the batch', () => {
    const body = validResponse();
    (body.assignments as Array<{ itemIds: number[] }>)[0].itemIds = [1, 99];
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('99 was not in this batch');
  });

  it('rejects an item id assigned twice', () => {
    const body = validResponse();
    (body.assignments as Array<{ itemIds: number[] }>)[1].itemIds = [1, 3];
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('already claimed');
  });

  it('keeps the assignment when an item id is both assigned and dropped', () => {
    const body = validResponse();
    body.dropped = [3, 1, 4];
    const result = validate(body);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.droppedAlsoAssigned).toEqual([3, 1]);
    expect(result.value.dropped).toEqual([4]);
    expect(result.value.assignments.map((a) => a.itemIds)).toEqual([[1, 2], [3]]);
    expect(result.leftover).toEqual([]);
  });

  it('reports no overlap on a clean response', () => {
    const result = validate(validResponse());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.droppedAlsoAssigned).toEqual([]);
  });

  it('still rejects an id twice in dropped, even when it is also assigned', () => {
    const body = validResponse();
    body.dropped = [3, 3, 4];
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('appears twice in dropped');
  });

  it('still rejects a duplicate inside dropped', () => {
    const body = validResponse();
    body.dropped = [4, 4];
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('already claimed by dropped[0]');
  });

  it('still rejects an unknown id in dropped', () => {
    const body = validResponse();
    body.dropped = [4, 99];
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('99 was not in this batch');
  });

  it('rejects a detail summary on a score-2 story', () => {
    const body = validResponse();
    const story = (body.assignments as Array<{ newStory: Record<string, unknown> }>)[0].newStory;
    story.score = 2;
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('must have summaryDetail null');
  });

  it('rejects a missing detail summary on a score-4 story', () => {
    const body = validResponse();
    const story = (body.assignments as Array<{ newStory: Record<string, unknown> }>)[0].newStory;
    story.summaryDetail = null;
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('requires a summaryDetail');
  });

  it('rejects a storyId that is not open in this lane', () => {
    const body = validResponse();
    (body.assignments as Array<{ storyId?: number }>)[1].storyId = 77;
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('77 is not an open story');
  });

  it('rejects a score outside 1..5 and a missing summaryShort', () => {
    const body = validResponse();
    const story = (body.assignments as Array<{ newStory: Record<string, unknown> }>)[0].newStory;
    story.score = 7;
    story.summaryShort = '';
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('summaryShort is missing');
    expect(result.errors.join(' ')).toContain('is not 1-5');
  });

  it('rejects an updatedScore sent without an updatedDetail', () => {
    const body = validResponse();
    (body.assignments as Array<Record<string, unknown>>)[1].updatedScore = 4;
    const result = validate(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join(' ')).toContain('without updatedDetail');
  });

  it('passes, and reports, item ids the model never mentioned', () => {
    const body = validResponse();
    body.dropped = [];
    const result = validate(body);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.leftover).toEqual([4]);
  });
});

describe('glossary', () => {
  it('carries a new story glossary and an updatedGlossary through', () => {
    const body = validResponse();
    const assignments = body.assignments as Array<Record<string, unknown>>;
    assignments[1].updatedGlossary = [{ term: 'Rollout', definition: 'A staged release to users.' }];
    const result = validate(body);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [created, updated] = result.value.assignments;
    expect('newStory' in created && created.newStory.glossary).toEqual([
      { term: 'Frontier model', definition: 'One of the most capable models available at the time.' },
    ]);
    expect('storyId' in updated && updated.updatedGlossary).toEqual([
      { term: 'Rollout', definition: 'A staged release to users.' },
    ]);
  });

  it('never fails the batch over a glossary: missing becomes []', () => {
    const body = validResponse();
    const story = (body.assignments as Array<{ newStory?: Record<string, unknown> }>)[0].newStory!;
    delete story.glossary;
    const result = validate(body);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const created = result.value.assignments[0];
    expect('newStory' in created && created.newStory.glossary).toEqual([]);
  });

  it('keeps paragraph breaks in a full definition and drops only the field when it is bad', () => {
    const out = sanitizeGlossary([
      { term: 'A', definition: 'd.', full: 'What it\n does:  x.\n\n\nThis differs.' },
      { term: 'B', definition: 'd.', full: 'x'.repeat(2000) },
      { term: 'C', definition: 'd.', full: 7 },
    ]);
    expect(out).toEqual([
      { term: 'A', definition: 'd.', full: 'What it does: x.\n\nThis differs.' },
      { term: 'B', definition: 'd.' },
      { term: 'C', definition: 'd.' },
    ]);
  });

  it('skips malformed and duplicate terms, collapses whitespace and caps the list', () => {
    const raw = [
      { term: '  Vocoder ', definition: 'Turns acoustic\n features into audio.' },
      { term: 'vocoder', definition: 'A second definition that loses.' },
      { term: '', definition: 'No term.' },
      { term: 'No definition' },
      'not an object',
      { term: 'Long', definition: 'x'.repeat(500) },
      ...Array.from({ length: 20 }, (_, i) => ({ term: `T${i}`, definition: 'd.' })),
    ];
    const out = sanitizeGlossary(raw);
    expect(out[0]).toEqual({ term: 'Vocoder', definition: 'Turns acoustic features into audio.' });
    expect(out.map((t) => t.term)).not.toContain('vocoder');
    expect(out.map((t) => t.term)).not.toContain('Long');
    expect(out).toHaveLength(MAX_GLOSSARY_TERMS);
    expect(sanitizeGlossary('nope')).toEqual([]);
  });
});

describe('event facts', () => {
  const megajam = {
    kind: 'jam',
    starts: '2026-11-12',
    ends: '2026-11-19',
    deadline: '2026-11-19',
    deadlineLabel: 'Submit by',
    where: 'Online + San Francisco',
    cost: 'Free',
    prize: 'US$50k pool',
  };

  function eventsResponse(lane: string, event: unknown): Record<string, unknown> {
    const body = validResponse();
    const first = (body.assignments as Array<Record<string, unknown>>)[0];
    first.newStory = { ...(first.newStory as Record<string, unknown>), lane, event };
    return body;
  }

  it('carries the facts of a new events story through', () => {
    const result = validate(eventsResponse('events', megajam));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [created] = result.value.assignments;
    expect('newStory' in created && created.newStory.event).toEqual(megajam);
  });

  it('ignores an event object on a story in another lane', () => {
    const result = validate(eventsResponse('ai', megajam));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [created] = result.value.assignments;
    expect('newStory' in created && created.newStory.event).toBeUndefined();
  });

  it('never fails the batch over the facts: a missing object becomes null', () => {
    const result = validate(eventsResponse('events', undefined));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [created] = result.value.assignments;
    expect('newStory' in created && created.newStory.event).toBeNull();
  });

  it('carries an updatedEvent through and leaves a malformed one out', () => {
    const body = validResponse();
    const update = (body.assignments as Array<Record<string, unknown>>)[1];
    update.updatedEvent = { ...megajam, deadline: '2026-11-21' };
    const result = validate(body);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const second = result.value.assignments[1];
    expect('storyId' in second && second.updatedEvent?.deadline).toBe('2026-11-21');

    update.updatedEvent = 'next week';
    const bad = validate(body);
    expect(bad.ok).toBe(true);
    if (!bad.ok) return;
    const again = bad.value.assignments[1];
    expect('storyId' in again && again.updatedEvent).toBeUndefined();
  });

  it('keeps only real calendar days, because SQL casts them', () => {
    const facts = sanitizeEvent({ ...megajam, starts: '12 Nov 2026', ends: '2026-02-30', deadline: '2026-11-19T09:00' });
    expect(facts).toMatchObject({ starts: null, ends: null, deadline: null, deadlineLabel: null });
  });

  it('drops an end that is not after the start, and a label with no deadline', () => {
    expect(sanitizeEvent({ ...megajam, ends: '2026-11-12' })?.ends).toBeNull();
    expect(sanitizeEvent({ ...megajam, ends: '2026-11-01' })?.ends).toBeNull();
    expect(sanitizeEvent({ ...megajam, deadline: null })?.deadlineLabel).toBeNull();
  });

  it('falls back to a kind it knows, trims long text and turns blanks into null', () => {
    const facts = sanitizeEvent({ kind: 'festival', where: '  ', cost: 'x'.repeat(200), prize: 7 });
    expect(facts?.kind).toBe('program');
    expect(facts?.where).toBeNull();
    expect(facts?.cost).toHaveLength(80);
    expect(facts?.prize).toBeNull();
  });

  it('returns null for anything that is not an object', () => {
    expect(sanitizeEvent(null)).toBeNull();
    expect(sanitizeEvent('jam')).toBeNull();
    expect(sanitizeEvent([megajam])).toBeNull();
  });
});

describe('extractJsonObject', () => {
  const answer = { assignments: [], dropped: [1] };

  it('reads bare JSON', () => {
    expect(extractJsonObject(JSON.stringify(answer))).toEqual(answer);
  });

  it('skips a brace in the prose that is not JSON and reads the answer after it', () => {
    expect(extractJsonObject('Grouped by {lane}: ' + JSON.stringify(answer))).toEqual(answer);
  });

  it('reads a fenced block', () => {
    expect(extractJsonObject('```json\n' + JSON.stringify(answer) + '\n```')).toEqual(answer);
  });

  it('reads an object buried in prose with braces in its strings', () => {
    const text = `Here you go:\n{"assignments":[],"dropped":[1],"note":"a } brace"}\nDone.`;
    expect(extractJsonObject(text)).toMatchObject(answer);
  });

  it('throws when there is no object at all', () => {
    expect(() => extractJsonObject('sorry, I cannot do that')).toThrow(/no JSON object/);
  });
});

// ---- one live call, on Gadi's subscription ----

function claudeOnPath(): boolean {
  try {
    execFileSync('which', ['claude'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function liveItem(id: number, title: string, body: string): Item {
  return {
    id,
    source: 'hn',
    externalId: `live-${id}`,
    laneHint: 'ai' as Lane,
    url: `https://example.com/${id}`,
    title,
    body,
    author: null,
    engagement: { points: 120, comments: 30 },
    publishedAt: new Date('2026-09-13T02:00:00Z'),
    fetchedAt: new Date('2026-09-13T02:10:00Z'),
    storyId: null,
  };
}

/**
 * The only test that spends Gadi's subscription. Three tiny items, one call, one
 * assertion: the real CLI transport produces something this pipeline can write.
 * Do not add a second one and do not loop it.
 */
describe.skipIf(!claudeOnPath())('live claude CLI transport', () => {
  it(
    'returns JSON that parses and validates',
    async () => {
      const items = [
        liveItem(1, 'Acme Labs releases Nimbus 3, its new flagship model', 'Acme Labs today released Nimbus 3, a new flagship language model, priced at $2 per million input tokens.'),
        liveItem(2, 'Nimbus 3 is out', 'Discussion thread about the Acme Labs Nimbus 3 release and its pricing.'),
        liveItem(3, 'FREE CRYPTO GIVEAWAY click here now', 'Join our airdrop and claim 5000 tokens instantly, no strings attached.'),
      ];

      const completion = await completeViaCli(
        buildSystemPrompt(),
        buildUserPrompt('ai', [], items),
      );

      // stderr, not console.log: vitest swallows console output from a passing test
      // and this number is the whole point of running a live call.
      process.stderr.write(
        `\nlive call usage: in=${completion.usage.inputTokens} ` +
          `cacheWrite=${completion.usage.cacheCreationTokens} ` +
          `cacheRead=${completion.usage.cacheReadTokens} ` +
          `out=${completion.usage.outputTokens} cost=$${completion.costUsd ?? 0}\n`,
      );

      const parsed = extractJsonObject(completion.text);
      const result = validateEnrichResult(parsed, [1, 2, 3], []);
      if (!result.ok) throw new Error(`model broke the schema: ${result.errors.join('; ')}`);

      const value: EnrichResult = result.value;
      expect(value.assignments.length + value.dropped.length).toBeGreaterThan(0);
    },
    180_000,
  );
});
