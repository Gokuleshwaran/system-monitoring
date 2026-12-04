import { enrollContract, enrollRequestSchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The agent builds enrollment requests against the schema it shares with the API (SMD-30).
describe('enrollment contract', () => {
  it('resolves through the workspace', () => {
    expect(enrollContract.path).toBe('/api/v1/agent/enroll');
    expect(enrollContract.request).toBe(enrollRequestSchema);
  });
});
