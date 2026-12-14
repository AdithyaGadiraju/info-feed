import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { logToFile } from '../lib/runLog';

describe('logToFile', () => {
  let dir = '';
  let stop = (): void => {};

  afterEach(() => {
    stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const begin = (): string => {
    dir = mkdtempSync(join(tmpdir(), 'runlog-'));
    const log = logToFile('digest', dir);
    stop = log.stop;
    return log.path;
  };

  it('copies stdout and stderr lines with a timestamp, under a header', () => {
    const path = begin();
    process.stdout.write('first line\n');
    process.stderr.write('a warning\n');
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(lines[0]).toMatch(/^# digest · started \d{4}-/);
    expect(lines[1]).toMatch(/^\d\d:\d\d:\d\d first line$/);
    expect(lines[2]).toMatch(/^\d\d:\d\d:\d\d a warning$/);
  });

  it('stamps a line once when it arrives in pieces', () => {
    const path = begin();
    process.stdout.write('half ');
    process.stdout.write('and half\nnext\n');
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(lines[1]).toMatch(/^\d\d:\d\d:\d\d half and half$/);
    expect(lines[2]).toMatch(/^\d\d:\d\d:\d\d next$/);
  });

  it('starts the file over on the next run', () => {
    const path = begin();
    process.stdout.write('old run\n');
    stop();
    stop = logToFile('digest', dir).stop;
    process.stdout.write('new run\n');
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain('old run');
    expect(text).toContain('new run');
  });

  it('stops copying after stop()', () => {
    const path = begin();
    stop();
    process.stdout.write('not copied\n');
    expect(readFileSync(path, 'utf8')).not.toContain('not copied');
  });
});
