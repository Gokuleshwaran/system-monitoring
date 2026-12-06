import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkExceptions, ignoredIds } from './exceptions-lib.mjs';

const now = new Date('2026-12-06T00:00:00Z');
const ok = {
  id: 'CVE-2026-0001',
  reason: 'No fix yet; not reachable in our use',
  expires: '2027-01-31',
};

describe('ignoredIds', () => {
  it('reads ids and drops comments and blank lines', () => {
    assert.deepEqual(ignoredIds('# header\nCVE-1 # why\n\n  CVE-2  \r\n'), [
      'CVE-1',
      'CVE-2',
    ]);
  });
});

describe('checkExceptions', () => {
  it('is quiet when every ignored id is listed and unexpired', () => {
    assert.deepEqual(checkExceptions([ok], 'CVE-2026-0001\n', now), []);
    assert.deepEqual(checkExceptions([], '', now), []);
  });
  it('fails an expired exception', () => {
    const p = checkExceptions([{ ...ok, expires: '2026-12-05' }], '', now);
    assert.match(p.join('\n'), /expired on 2026-12-05/);
  });
  it('fails a missing or short reason, a bad date and a duplicate', () => {
    assert.match(
      checkExceptions([{ ...ok, reason: 'x' }], '', now).join('\n'),
      /needs a reason/,
    );
    assert.match(
      checkExceptions([{ ...ok, expires: 'soon' }], '', now).join('\n'),
      /expires must be a date/,
    );
    assert.match(checkExceptions([ok, ok], '', now).join('\n'), /listed twice/);
  });
  it('fails an exception longer than 90 days', () => {
    assert.match(
      checkExceptions([{ ...ok, expires: '2027-06-30' }], '', now).join('\n'),
      /at most 90 days/,
    );
  });
  it('fails an ignored id that is not listed', () => {
    assert.match(
      checkExceptions([ok], 'CVE-2026-9999\n', now).join('\n'),
      /CVE-2026-9999.*not listed/,
    );
  });
});
