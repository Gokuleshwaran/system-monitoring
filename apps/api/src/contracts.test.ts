import { healthContract, healthResponseSchema } from '@smd/api-contracts';
import type { HealthResponse } from '@smd/api-contracts';
import { describe, expect, expectTypeOf, it } from 'vitest';

// Proves this app consumes the shared contracts through the workspace (SMD-24, AC1).
describe('shared contracts', () => {
  it('resolve through the workspace', () => {
    expect(healthContract.path).toBe('/api/v1/health');
    expect(healthResponseSchema.parse({ status: 'ok' })).toEqual({
      status: 'ok',
    });
  });

  it('give the app the type inferred from the schema', () => {
    expectTypeOf<HealthResponse>().toEqualTypeOf<{ status: 'ok' }>();
  });
});
