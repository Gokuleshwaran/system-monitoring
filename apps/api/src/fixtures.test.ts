import {
  invalidFixtures,
  runFixtureChecks,
  validFixtures,
  validateFixture,
} from '@smd/api-contracts/fixtures';
import { describe, expect, it } from 'vitest';

// The API validates agent requests with the schemas and parse helpers in the contract package (E3-11).
describe('contract fixtures (API side)', () => {
  it('accepts every valid fixture and rejects every invalid one as declared', () => {
    expect(runFixtureChecks()).toEqual([]);
  });

  it.each(validFixtures.filter((f) => f.side === 'request'))(
    'accepts the request "$name"',
    (fixture) => {
      expect(validateFixture(fixture).ok).toBe(true);
    },
  );

  it.each(invalidFixtures.filter((f) => f.side === 'request'))(
    'rejects the request "$name" at $path',
    (fixture) => {
      const outcome = validateFixture(fixture);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok)
        expect(outcome.errors).toContainEqual(
          expect.objectContaining({ path: fixture.path, code: fixture.code }),
        );
    },
  );
});
