// A size-bounded rotating log file (E4-4, AC3). The newest lines are in `<name>.log`; older ones move to
// `<name>.1.log`, `<name>.2.log` and so on, and the oldest is deleted. Total storage never exceeds
// `maxFileBytes * maxFiles`. A write failure (disk full, permission) never throws: logging must not crash the
// agent; the failure is counted instead.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

export interface RotatingFileOptions {
  readonly dir: string;
  readonly baseName?: string;
  readonly maxFileBytes: number;
  /** How many files are kept, including the current one. At least 1. */
  readonly maxFiles: number;
}

export interface RotatingFileWriter {
  write(line: string): void;
  /** The most storage the log can use. */
  readonly capBytes: number;
  /** Lines that could not be written. */
  readonly failedWrites: () => number;
}

/** Cuts text to at most `maxBytes` bytes of UTF-8 without splitting a character. */
export function truncateToBytes(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return text;
  let end = maxBytes;
  // Step back over continuation bytes so the cut falls on a character boundary.
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buffer.subarray(0, end).toString('utf8');
}

export function createRotatingFileWriter(
  options: RotatingFileOptions,
): RotatingFileWriter {
  const { dir, maxFileBytes, maxFiles } = options;
  const baseName = options.baseName ?? 'agent';
  if (!Number.isInteger(maxFileBytes) || maxFileBytes < 256) {
    throw new RangeError('maxFileBytes must be an integer of at least 256');
  }
  if (!Number.isInteger(maxFiles) || maxFiles < 1) {
    throw new RangeError('maxFiles must be an integer of at least 1');
  }
  const pathOf = (index: number) =>
    join(dir, index === 0 ? `${baseName}.log` : `${baseName}.${index}.log`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  let size = existsSync(pathOf(0)) ? statSync(pathOf(0)).size : 0;
  let failed = 0;

  function rotate(): void {
    rmSync(pathOf(maxFiles - 1), { force: true });
    for (let index = maxFiles - 2; index >= 0; index -= 1) {
      if (existsSync(pathOf(index)))
        renameSync(pathOf(index), pathOf(index + 1));
    }
    size = 0;
  }

  return {
    capBytes: maxFileBytes * maxFiles,
    failedWrites: () => failed,
    write(line) {
      try {
        // A single line larger than a whole file is cut so the cap always holds.
        const text =
          Buffer.byteLength(line) + 1 > maxFileBytes
            ? truncateToBytes(line, Math.max(0, maxFileBytes - 2))
            : line;
        const bytes = Buffer.byteLength(text) + 1;
        if (size > 0 && size + bytes > maxFileBytes) rotate();
        appendFileSync(pathOf(0), `${text}\n`, { mode: 0o600 });
        size += bytes;
      } catch {
        failed += 1;
      }
    },
  };
}
