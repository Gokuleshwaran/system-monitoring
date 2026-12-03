import { describe, expect, expectTypeOf, it } from 'vitest';
import { healthContract, healthResponseSchema } from './index.js';
import type { HealthResponse } from './index.js';

describe('H1 health contract', () => {
  it('is a public GET under the versioned base path', () => {
    expect(healthContract.method).toBe('GET');
    expect(healthContract.path).toBe('/api/v1/health');
    expect(healthContract.auth).toBe('none');
    expect(healthContract.roles).toEqual([]);
  });

  it('accepts a valid response and rejects invalid ones', () => {
    expect(healthResponseSchema.safeParse({ status: 'ok' }).success).toBe(true);
    expect(healthResponseSchema.safeParse({ status: 'down' }).success).toBe(
      false,
    );
    expect(healthResponseSchema.safeParse({}).success).toBe(false);
  });

  it('rejects unknown fields (strict contract)', () => {
    expect(
      healthResponseSchema.safeParse({ status: 'ok', machine_id: 'x' }).success,
    ).toBe(false);
  });

  it('infers its type from the schema (one definition, no duplicate interface)', () => {
    expectTypeOf<HealthResponse>().toEqualTypeOf<{ status: 'ok' }>();
  });
});
