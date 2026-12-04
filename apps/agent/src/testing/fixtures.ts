// Test support for the collectors (E4-8). Fixtures are sanitized captures of what each host source returns,
// kept under `apps/agent/test-fixtures/`. Parsers take text, so the Windows parsers run on Linux CI too.
// Only documentation addresses (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24) and invented names appear in
// fixtures; `fixtures-harness.test.ts` enforces that.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FIXTURE_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'test-fixtures',
);

/** Reads a fixture such as `linux/proc-stat.txt`. */
export function loadFixture(relativePath: string): string {
  return readFileSync(join(FIXTURE_ROOT, relativePath), 'utf8');
}

export function loadJsonFixture(relativePath: string): unknown {
  return JSON.parse(loadFixture(relativePath));
}

/** Errors as Node reports them for a failed read, for permission-denied and missing-source scenarios. */
export function errnoError(code: 'EACCES' | 'EPERM' | 'ENOENT' | 'EIO'): Error {
  return Object.assign(new Error(`${code}: simulated`), { code });
}
