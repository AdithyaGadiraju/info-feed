import { afterEach, describe, expect, it, vi } from 'vitest';
import { enrichLane, writeWithConnectRetry } from '../../lib/enrich/run';
import * as transport from '../../lib/enrich/transport';
import type { Item } from '../../lib/db/types';

const queries = vi.hoisted(() => ({
  startRun: vi.fn(), finishRun: vi.fn(), countPendingItems: vi.fn(() => 2),
  getPendingItems: vi.fn(), getOpenStories: vi.fn(() => []),
  applyAssignments: vi.fn(() => ({ created: 0, updated: 0, extended: 0, dropped: 2 })),
}));
vi.mock('../../lib/db/queries', () => queries);

describe('3D generator listings', () => {
  afterEach(() => vi.restoreAllMocks());

  function listing(id: number, tag: string, body: string | null = null): Item {
    const externalId = `studio/model-${id}`;
    return {
      id, externalId, title: `${externalId} (${tag})`, body, source: 'huggingface',
      laneHint: 'ai_gamedev', url: `https://huggingface.co/${externalId}`, author: 'studio',
      engagement: {}, publishedAt: new Date(), fetchedAt: new Date(), storyId: null,
    };
  }

  it('drops bare image and text listings without a model call', async () => {
    const complete = vi.spyOn(transport, 'complete').mockRejectedValue(new Error('unexpected call'));
    queries.getPendingItems.mockResolvedValueOnce([listing(1, 'image-to-3d'), listing(2, 'text-to-3d', ' ')]);
    await enrichLane('ai_gamedev');
    expect(complete).not.toHaveBeenCalled();
    expect(queries.applyAssignments).toHaveBeenLastCalledWith('ai_gamedev', { assignments: [], dropped: [1, 2] });
  });

  it('reviews model cards and other asset types and writes all drops together', async () => {
    const complete = vi.spyOn(transport, 'complete').mockResolvedValue({
      text: JSON.stringify({ assignments: [], dropped: [2, 3] }), usage: transport.EMPTY_USAGE,
    });
    queries.getPendingItems.mockResolvedValueOnce([
      listing(1, 'image-to-3d'), listing(2, 'image-to-3d', 'Topology comparison with Meshy'),
      listing(3, 'text-to-audio'),
    ]);
    await enrichLane('ai_gamedev');
    const prompt = complete.mock.calls[0][1];
    expect(prompt).not.toContain('studio/model-1');
    expect(prompt).toContain('Topology comparison with Meshy');
    expect(prompt).toContain('studio/model-3');
    expect(queries.applyAssignments).toHaveBeenLastCalledWith('ai_gamedev', { assignments: [], dropped: [2, 3, 1] });
  });
});

function pgError(code: string): Error {
  return Object.assign(new Error(`write ${code} pooler.example:6543`), { code });
}

describe('writeWithConnectRetry', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retries a write whose connection was never opened', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(pgError('CONNECT_TIMEOUT'))
      .mockResolvedValueOnce('written');

    await expect(writeWithConnectRetry('betting', write)).resolves.toBe('written');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('gives up after three failed connects', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = vi.fn<() => Promise<string>>().mockRejectedValue(pgError('CONNECT_TIMEOUT'));

    await expect(writeWithConnectRetry('betting', write)).rejects.toThrow('CONNECT_TIMEOUT');
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('never retries an error that may have landed after the commit', async () => {
    const write = vi.fn<() => Promise<string>>().mockRejectedValue(pgError('CONNECTION_CLOSED'));

    await expect(writeWithConnectRetry('betting', write)).rejects.toThrow('CONNECTION_CLOSED');
    expect(write).toHaveBeenCalledTimes(1);
  });
});
