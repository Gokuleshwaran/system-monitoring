import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LATEST_SCHEMA_VERSION } from './index.js';

const here = dirname(fileURLToPath(import.meta.url));
const page = join(
  here,
  '..',
  '..',
  '..',
  '..',
  'docs',
  'packaging',
  'upgrade-and-rollback.md',
);

// A change of the queue schema decides whether a rollback of the agent still works (an older agent refuses a newer
// queue). This test makes that decision visible: bump the number on the page only after reading its "Condition" note.
describe('queue schema and the upgrade page (E10-12)', () => {
  it('the page names the schema version of this code', () => {
    const text = readFileSync(page, 'utf8');
    const match = /\*\*Queue schema version: (\d+)\*\*/.exec(text);
    expect(
      match,
      'docs/packaging/upgrade-and-rollback.md has no "Queue schema version" line',
    ).not.toBeNull();
    expect(Number(match?.[1])).toBe(LATEST_SCHEMA_VERSION);
  });
});
