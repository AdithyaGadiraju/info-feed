/**
 * `lib/env.ts` and the query layer are mocked and the model call is injected, so
 * nothing here spawns the CLI, searches the web or touches the database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoryWithLink, Verification } from '../../lib/db/types';

const mockEnv = vi.hoisted(() => ({ verifyStories: true }));

vi.mock('../../lib/env.js', () => ({
  env: {
    get verifyStories() {
      return mockEnv.verifyStories;
    },
  },
}));

const mockQueries = vi.hoisted(() => ({
  getStorySources: vi.fn(),
  setVerification: vi.fn(),
  startRun: vi.fn(),
  finishRun: vi.fn(),
}));

vi.mock('../../lib/db/queries.js', () => mockQueries);

const { needsCheck, verifyStories } = await import('../../lib/verify/run');

const UPDATED = new Date('2026-10-06T12:00:00Z');
const NOW = new Date('2026-10-07T00:00:00Z');

function story(overrides: Partial<StoryWithLink> = {}): StoryWithLink {
  return {
    id: 1,
    primaryUrl: 'https://outlet.test/report',
    lane: 'games',
    title: 'Xbox secures GTA 6 streaming rights',
    summaryShort: 'Microsoft reportedly bought exclusive streaming rights.',
    glossary: [],
    products: [],
    event: null,
    summaryDetail: null,
    score: 4,
    firstSeenAt: UPDATED,
    updatedAt: UPDATED,
    digestedAt: null,
    verification: null,
    doneAt: null,
    ...overrides,
  };
}

function verdict(overrides: Partial<Verification> = {}): Verification {
  return { verdict: 'confirmed', note: 'Announced.', sources: [], checkedAt: NOW, ...overrides };
}

function answer(...results: object[]) {
  return {
    text: JSON.stringify({ results }),
    usage: { inputTokens: 8, outputTokens: 3, cacheCreationTokens: 0, cacheReadTokens: 0 },
    costUsd: 0.1,
  };
}

const DISPUTED = {
  verdict: 'disputed',
  note: 'Xbox says the game will not be streaming exclusively.',
  sources: [{ title: 'Exec clarifies', url: 'https://news.test/denial' }],
};

beforeEach(() => {
  mockEnv.verifyStories = true;
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mockQueries.startRun.mockResolvedValue(1);
  mockQueries.finishRun.mockResolvedValue(undefined);
  mockQueries.getStorySources.mockResolvedValue(new Map());
  mockQueries.setVerification.mockImplementation(async (_id: number, v: object) => ({ ...v, checkedAt: NOW }));
});

describe('needsCheck', () => {
  it('is true for a story that has never been checked', () => {
    expect(needsCheck(story())).toBe(true);
  });

  it('is false while the verdict is newer than the story', () => {
    expect(needsCheck(story({ verification: verdict({ checkedAt: NOW }) }))).toBe(false);
  });

  it('is true again once the story has changed since the check', () => {
    const checkedBefore = new Date(UPDATED.getTime() - 60_000);
    expect(needsCheck(story({ verification: verdict({ checkedAt: checkedBefore }) }))).toBe(true);
  });
});

describe('verifyStories', () => {
  it('stores the verdict and returns the story carrying it', async () => {
    const completer = vi.fn().mockResolvedValue(answer({ ...DISPUTED, id: 7 }));

    const result = await verifyStories('games', [story({ id: 7 })], { completer, now: NOW });

    expect(mockQueries.setVerification).toHaveBeenCalledWith(7, { ...DISPUTED, method: 'web' }, UPDATED);
    expect(result.stories[0].verification).toEqual({ ...DISPUTED, method: 'web', checkedAt: NOW });
    expect(result).toMatchObject({ checked: 1, failed: 0, costUsd: 0.1 });
    // Web search on, and the fact-check schema rather than the enrichment default.
    const opts = completer.mock.calls[0][2];
    expect(opts.webSearch).toBe(true);
    expect(opts.schema.properties.results.items.properties).toHaveProperty('verdict');
  });

  it('puts the story and its source items in the prompt', async () => {
    mockQueries.getStorySources.mockResolvedValue(
      new Map([[7, [{ source: 'rss', url: 'https://outlet.test/report', title: 'The original report', publishedAt: UPDATED }]]]),
    );
    const completer = vi.fn().mockResolvedValue(answer({ ...DISPUTED, id: 7 }));

    await verifyStories('games', [story({ id: 7 })], { completer, now: NOW });

    const user = completer.mock.calls[0][1] as string;
    expect(user).toContain('Xbox secures GTA 6 streaming rights');
    expect(user).toContain('https://outlet.test/report');
    expect(user).toContain('The original report');
    expect(user).toContain('Now: 2026-10-07 00:00 UTC');
  });

  it('only checks stories without a current verdict', async () => {
    const current = story({ id: 1, verification: verdict() });
    const completer = vi.fn().mockResolvedValue(answer({ ...DISPUTED, id: 2 }));

    const result = await verifyStories('games', [current, story({ id: 2 })], { completer, now: NOW });

    expect(completer).toHaveBeenCalledTimes(1);
    expect(result.stories[0]).toBe(current);
    expect(result.stories[1].verification?.verdict).toBe('disputed');
  });

  it('makes no call and opens no run when every verdict is current', async () => {
    const completer = vi.fn();

    const result = await verifyStories('games', [story({ verification: verdict() })], { completer });

    expect(completer).not.toHaveBeenCalled();
    expect(mockQueries.startRun).not.toHaveBeenCalled();
    expect(result.checked).toBe(0);
  });

  it('leaves a story unchecked when its call fails, and still checks the others', async () => {
    const completer = vi
      .fn()
      .mockRejectedValueOnce(new Error('claude CLI timed out'))
      .mockResolvedValueOnce(answer({ ...DISPUTED, id: 4 }));

    const result = await verifyStories('games', [1, 2, 3, 4].map(id => story({ id })), { completer, now: NOW });

    expect(result.stories[0].verification).toBeNull();
    expect(result.stories[3].verification?.verdict).toBe('disputed');
    expect(result).toMatchObject({ checked: 1, failed: 3 });
    const [, ok, counts] = mockQueries.finishRun.mock.calls[0];
    expect(ok).toBe(false);
    expect(counts).toMatchObject({ due: 4, checked: 1, failed: 3, disputed: 1 });
  });

  it('drops the old verdict of a changed story when the re-check fails', async () => {
    // The old verdict was about the story before it changed.
    const stale = story({ verification: verdict({ checkedAt: new Date(UPDATED.getTime() - 60_000) }) });
    const completer = vi.fn().mockRejectedValue(new Error('boom'));

    const result = await verifyStories('games', [stale], { completer, now: NOW });

    expect(result.stories[0].verification).toBeNull();
  });

  it('rejects an answer the validator refuses and writes nothing', async () => {
    const completer = vi.fn().mockResolvedValue(answer({ id: 1, verdict: 'false', note: 'Not found anywhere.', sources: [] }));

    const result = await verifyStories('games', [story()], { completer, now: NOW });

    expect(mockQueries.setVerification).not.toHaveBeenCalled();
    expect(result.stories[0].verification).toBeNull();
  });

  it('still checks when the runs table is unreachable', async () => {
    mockQueries.startRun.mockRejectedValue(new Error('db down'));
    const completer = vi.fn().mockResolvedValue(answer({ ...DISPUTED, id: 1 }));

    const result = await verifyStories('games', [story()], { completer, now: NOW });

    expect(result.checked).toBe(1);
    expect(mockQueries.finishRun).not.toHaveBeenCalled();
  });

  it('does nothing when verification is switched off', async () => {
    mockEnv.verifyStories = false;
    const completer = vi.fn();
    const stories = [story()];

    const result = await verifyStories('games', stories, { completer });

    expect(completer).not.toHaveBeenCalled();
    expect(result.stories).toBe(stories);
  });
});

const quote = 'The new plugin adds OBJ export to Blender.';
const primary = { source: 'github', url: 'https://github.com/owner/tool', title: 'Release notes',
  body: quote.repeat(10), publishedAt: UPDATED };
const release = (id: number) => story({ id, title: 'Plugin adds OBJ export', summaryShort: quote });

describe('selective verification', () => {
  it('keeps related releases together and treats a missing price as context', async () => {
    const titles = ['Acme adds support', 'Other plugin', 'Another release', 'Acme releases editor'];
    const stories = titles.map((title, i) => ({ ...release(i + 1), title, summaryDetail: 'Price unknown.' }));
    mockQueries.getStorySources.mockResolvedValue(new Map([[3, [primary]]]));
    const completer = vi.fn().mockResolvedValueOnce(answer({ id: 3, quote, note: 'Release notes.' }))
      .mockResolvedValue(answer());
    await verifyStories('games', stories, { completer });
    expect(completer.mock.calls[0][2].webSearch).toBe(false);
    expect(completer.mock.calls[1][1].match(/^ID \d+/gm)).toEqual(['ID 1', 'ID 4', 'ID 2']);
  });

  it('matches exact quotes to their own story and escalates unsupported claims', async () => {
    mockQueries.getStorySources.mockResolvedValue(new Map([[1, [primary]], [2, [primary]]]));
    const completer = vi.fn()
      .mockResolvedValueOnce(answer({ id: 2, note: 'Wrong', quote: 'An invented quotation that is long enough.' },
        { id: 1, note: 'The author documents OBJ export.', quote }))
      .mockResolvedValueOnce(answer({ ...DISPUTED, id: 2 }));
    const result = await verifyStories('games', [release(1), release(2)], { completer });
    expect(completer.mock.calls.map(c => c[2].webSearch)).toEqual([false, true]);
    expect(completer.mock.calls.every(c => c[2].stage === 'verify')).toBe(true);
    expect(completer.mock.calls[1][1]).toContain('ID 2 | FULL');
    expect(completer.mock.calls[1][1]).not.toContain('ID 1 |');
    expect(result.stories[0].verification).toMatchObject({ method: 'source', sources: [{ url: primary.url }] });
    expect(result.stories[1].verification?.verdict).toBe('disputed');
    expect(mockQueries.finishRun.mock.calls[0][2]).toMatchObject({ calls: 2, sourceBacked: 1, inputTokens: 16, outputTokens: 6 });
  });

  it('ignores unknown IDs and rejects duplicates without losing other checks', async () => {
    const completer = vi.fn().mockResolvedValue(answer(...[1, 2, 99, 1].map(id => ({ ...DISPUTED, id }))));
    const result = await verifyStories('games', [release(1), release(2), release(3)], { completer });
    expect(completer).toHaveBeenCalledTimes(1);
    expect(completer.mock.calls[0][1]).toContain('ID 1 | ROUTINE');
    expect(result).toMatchObject({ checked: 1, failed: 2 });
    expect(mockQueries.setVerification.mock.calls.map(c => c[0])).toEqual([2]);
  });

  it('requires separate cited hosts and a positive independence assessment', async () => {
    const a = { ...DISPUTED, verdict: 'confirmed', independent: true };
    const sources = [...a.sources, { title: 'Independent report', url: 'https://other.test/news' }];
    const completer = vi.fn().mockResolvedValue(answer({ ...a, id: 1 }, { ...a, id: 2, sources },
      { ...a, id: 3, sources, independent: false }));
    const result = await verifyStories('games', [1, 2, 3].map(release), { completer });
    expect(result.stories.map(s => s.verification?.method)).toEqual(['web', 'independent', 'web']);
  });

  it('keeps full checks for high-risk claims and responses regardless of score', async () => {
    mockQueries.getStorySources.mockResolvedValue(new Map([[1, [primary]], [2, [primary]],
      [3, [primary, { ...primary, title: 'Publisher denies report' }]]]));
    const completer = vi.fn().mockResolvedValue(answer());
    await verifyStories('ai', [{ ...release(1), score: 2, summaryShort: 'Reportedly 2x faster' },
      { ...release(2), lane: 'events' }, release(3)], { completer });
    expect(completer).toHaveBeenCalledTimes(1);
    expect(completer.mock.calls[0][1].match(/\| FULL/g)).toHaveLength(3);
    expect(completer.mock.calls[0][0]).toContain('at least two searches');
    expect(completer.mock.calls[0][2].webSearch).toBe(true);
  });

  it('reuses an older verdict for an unchanged reminder', () => {
    expect(needsCheck(story({ verification: verdict({ checkedAt: new Date(0), stale: false }) }))).toBe(false);
  });
});
