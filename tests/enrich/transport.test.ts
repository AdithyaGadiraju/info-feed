import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { complete, DigestLimitError, DigestUsage, EMPTY_USAGE, formatCost } from '../../lib/enrich/transport';

const spawn = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawn }));

afterEach(() => vi.unstubAllEnvs());

it('still routes cli to Claude and reads its response envelope and price', async () => {
  vi.stubEnv('LLM_TRANSPORT', 'cli');
  vi.stubEnv('LLM_MODEL', 'claude-sonnet-5');
  vi.stubEnv('CODEX_MODEL', 'other');
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  spawn.mockReturnValueOnce(child);
  const result = complete('instructions', 'feed items');
  expect(spawn).toHaveBeenCalledWith('claude', expect.arrayContaining(['--model', 'claude-sonnet-5']), expect.anything());
  expect(child.stdin.read().toString()).toBe('feed items');
  child.stdout.end(JSON.stringify({
    result: '{"assignments":[],"dropped":[1]}', total_cost_usd: 0.05,
    usage: { input_tokens: 42, output_tokens: 15, cache_read_input_tokens: 2 },
  }));
  child.emit('close', 0);
  expect(await result).toEqual({
    text: '{"assignments":[],"dropped":[1]}', costUsd: 0.05,
    usage: { inputTokens: 42, outputTokens: 15, cacheReadTokens: 2, cacheCreationTokens: 0 },
  });
  expect(formatCost(0.05)).toBe('$0.0500');
});

it('counts completed tokens and stops queued calls after a quota error', async () => {
  const usage = new DigestUsage();
  const completed = { ...EMPTY_USAGE, inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 };
  const call = vi.fn().mockResolvedValueOnce({
    text: '{}', usage: completed,
  }).mockRejectedValueOnce(new Error('You’ve hit your usage limit.'));
  await usage.run(call);
  await expect(usage.run(call, 'verify')).rejects.toBeInstanceOf(DigestLimitError);
  await expect(usage.run(call, 'explain')).rejects.toBeInstanceOf(DigestLimitError);
  expect(call).toHaveBeenCalledTimes(2);
  expect(usage.calls).toBe(2);
  expect(usage.tokens).toEqual(completed);
  expect(usage.byStage).toEqual({
    enrich: { calls: 1, tokens: completed },
    verify: { calls: 1, tokens: EMPTY_USAGE },
    explain: { calls: 0, tokens: EMPTY_USAGE },
  });
});

it('does not confuse transient failures with quota exhaustion', async () => {
  const usage = new DigestUsage();
  await expect(usage.run(async () => { throw new Error('timeout'); })).rejects.toThrow('timeout');
  expect(usage.stopReason).toBeUndefined();
});

it('reserves slots before parallel calls start and adds tokens by stage', async () => {
  const usage = new DigestUsage(3);
  const call = vi.fn().mockResolvedValue({
    text: '{}', usage: { ...EMPTY_USAGE, inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 },
  });
  const results = await Promise.allSettled([
    usage.run(call, 'verify'), usage.run(call, 'explain'), usage.run(call, 'verify'), usage.run(call),
  ]);
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
  expect(call).toHaveBeenCalledTimes(3);
  expect(usage.stopReason).toMatch(/cap/);
  expect(usage.tokens).toEqual({ ...EMPTY_USAGE, inputTokens: 30, outputTokens: 15, cacheReadTokens: 21 });
  expect(usage.byStage).toEqual({
    verify: { calls: 2, tokens: { ...EMPTY_USAGE, inputTokens: 20, outputTokens: 10, cacheReadTokens: 14 } },
    explain: { calls: 1, tokens: { ...EMPTY_USAGE, inputTokens: 10, outputTokens: 5, cacheReadTokens: 7 } },
    enrich: { calls: 0, tokens: EMPTY_USAGE },
  });
});
