/**
 * Copies everything a CLI entrypoint prints to `logs/<name>.log`, so a run can be
 * read while it is going (`Get-Content logs\\digest.log -Wait`, or by an agent)
 * and after the terminal that started it has closed.
 *
 * One file per entrypoint, started fresh on every run: the last run is the only one
 * anyone reads, and the `runs` table keeps the history. Writes are synchronous so a
 * line is on disk before the next one is printed, a crash included. A log that
 * cannot be written must never stop the run, so every file error is swallowed.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The worker never exits, so its file starts over once it reaches this size. */
const MAX_BYTES = 5 * 1024 * 1024;

type Write = typeof process.stdout.write;

function stamp(now: Date): string {
  return now.toISOString().slice(11, 19);
}

/**
 * Starts the copy and returns the log path plus a function that stops it (for tests).
 * `dir` defaults to `logs/` under the working directory, which `npm run` sets to the
 * repo root.
 */
export function logToFile(name: string, dir = join(process.cwd(), 'logs')): { path: string; stop: () => void } {
  const path = join(dir, `${name}.log`);
  let bytes = 0;
  let ok = true;

  const start = (): void => {
    try {
      mkdirSync(dir, { recursive: true });
      const header = `# ${name} · started ${new Date().toISOString()} · pid ${process.pid}\n`;
      writeFileSync(path, header, 'utf8');
      bytes = header.length;
    } catch {
      ok = false;
    }
  };
  start();

  // A chunk can end mid-line (a progress write with no newline), so the timestamp
  // goes only at the start of a line.
  let atLineStart = true;
  const copy = (chunk: unknown): void => {
    if (!ok) return;
    const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (!text) return;
    let out = '';
    for (const part of text.split(/(?<=\n)/)) {
      out += atLineStart && part !== '\n' ? `${stamp(new Date())} ${part}` : part;
      atLineStart = part.endsWith('\n');
    }
    try {
      if (bytes + out.length > MAX_BYTES) start();
      appendFileSync(path, out, 'utf8');
      bytes += out.length;
    } catch {
      ok = false;
    }
  };

  const streams = [process.stdout, process.stderr];
  const originals: Write[] = streams.map((s) => s.write);
  for (const [i, stream] of streams.entries()) {
    const original = originals[i];
    stream.write = ((...args: Parameters<Write>) => {
      copy(args[0]);
      return original.apply(stream, args);
    }) as Write;
  }

  return {
    path,
    stop: () => {
      for (const [i, stream] of streams.entries()) stream.write = originals[i];
    },
  };
}
