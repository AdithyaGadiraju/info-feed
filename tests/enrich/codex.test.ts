import { rm } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { env } from '../../lib/env';
import { runCodex, parseCodex } from '../../lib/enrich/codex';
import { ENRICH_JSON_SCHEMA, validateEnrichResult } from '../../lib/enrich/schema';
import { VERIFY_JSON_SCHEMA } from '../../lib/verify/schema';

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function events(answer: object): string {
  return [
    { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'Searching' } },
    { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(answer) } },
    { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 3, output_tokens: 5 } },
  ].map(event => JSON.stringify(event)).join('\r\n');
}

it('keeps Claude settings separate and rejects unknown transports', () => {
  vi.stubEnv('LLM_TRANSPORT', undefined);
  vi.stubEnv('LLM_MODEL', 'claude-sonnet-5');
  vi.stubEnv('CODEX_MODEL', undefined);
  expect(env.llmTransport).toBe('cli');
  vi.stubEnv('LLM_TRANSPORT', 'codex');
  expect(env.modelLabel).toBe('gpt-6.2-sol');
  vi.stubEnv('LLM_TRANSPORT', 'api');
  expect(env.modelLabel).toBe('claude-sonnet-5');
  vi.stubEnv('LLM_TRANSPORT', 'typo');
  expect(() => env.llmTransport).toThrow(/LLM_TRANSPORT/);
});

it('keeps an unchanged detail and clears a demoted one', async () => {
  vi.stubEnv('CODEX_MODEL', '');
  let schemaPath = '';
  const result = await runCodex('instructions', 'data', {}, async (provider, args, input) => {
    expect(provider).toBe('codex');
    expect(args[args.indexOf('--model') + 1]).toBe('gpt-6.2-sol');
    expect(args).toContain('--no-subagents');
    expect(args).toContain('multi_agent_v2');
    expect(args).toContain('model_reasoning_effort="low"');
    expect(args).toContain('web_search="disabled"');
    expect(input).toContain('data');
    schemaPath = args[args.indexOf('--output-schema') + 1];
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
    const update = schema.properties.assignments.items.anyOf[0];
    expect(update.required).toEqual(Object.keys(update.properties));
    expect(ENRICH_JSON_SCHEMA.properties.assignments.items.anyOf[0].required).toEqual(['itemIds', 'storyId']);
    const fields = { updatedDetail: null, updatedShort: null, updatedGlossary: null, updatedEvent: null };
    return events({ assignments: [
      { ...fields, itemIds: [1], storyId: 10, updatedScore: null },
      { ...fields, itemIds: [2], storyId: 11, updatedScore: 2 },
    ], dropped: [] });
  });
  expect(existsSync(schemaPath)).toBe(false);
  expect(result.usage).toMatchObject({ inputTokens: 7, cacheReadTokens: 3, outputTokens: 5 });
  const answer = JSON.parse(result.text);
  expect(answer.assignments[0]).toEqual({ itemIds: [1], storyId: 10 });
  expect(answer.assignments[1].updatedDetail).toBeNull();
  expect(validateEnrichResult(answer, [1, 2], [10, 11]).ok).toBe(true);
});

it('passes web search, effort, model and timeout and cleans up failures', async () => {
  vi.stubEnv('CODEX_MODEL', 'sample');
  let dir: string | undefined;
  await expect(runCodex('system', 'user', {
    schema: VERIFY_JSON_SCHEMA, webSearch: true, timeoutMs: 123, effort: 'medium',
  }, async (_, args, input, timeout, cwd) => {
    dir = cwd;
    expect(timeout).toBe(123);
    expect(args).toEqual(expect.arrayContaining(['web_search="live"', 'model_reasoning_effort="medium"', '--model', 'sample']));
    expect(input).toContain('system');
    throw new Error('test failure');
  })).rejects.toThrow('test failure');
  expect(dir).toBeTruthy();
  expect(existsSync(dir!)).toBe(false);
});

it('rejects interrupted or failed turns', () => {
  expect(() => parseCodex('')).toThrow(/Incomplete/);
  expect(() => parseCodex('{"type":"turn.failed","error":{"message":"failed"}}')).toThrow('failed');
});

it('preserves the original failure when cleanup also fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const original = new Error('CLI timeout');
  vi.mocked(rm).mockImplementationOnce(async (...args) => {
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    await fs.rm(...args);
    throw new Error('EBUSY');
  });
  await expect(runCodex('system', 'user', {}, async () => { throw original; })).rejects.toBe(original);
  expect(warn).toHaveBeenCalledOnce();
});
