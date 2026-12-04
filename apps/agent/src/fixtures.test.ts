import {
  invalidFixtures,
  runFixtureChecks,
  validFixtures,
  validateFixture,
} from '@smd/api-contracts/fixtures';
import { describe, expect, it } from 'vitest';

// The agent builds requests and reads responses against the same schemas the API uses (E3-11): the valid
// fixtures are what it may send and receive, the invalid ones what it must never send.
describe('contract fixtures (agent side)', () => {
  it('accepts every valid fixture and rejects every invalid one as declared', () => {
    expect(runFixtureChecks()).toEqual([]);
  });

  it.each(validFixtures.filter((f) => f.side === 'response'))(
    'reads the response "$name"',
    (fixture) => {
      expect(validateFixture(fixture).ok).toBe(true);
    },
  );

  it.each(invalidFixtures.filter((f) => f.side === 'request'))(
    'refuses to send "$name"',
    (fixture) => {
      expect(validateFixture(fixture).ok).toBe(false);
    },
  );
});
