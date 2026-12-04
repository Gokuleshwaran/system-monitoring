import { enrollContract, enrollRequestSchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The API validates enrollment requests with the schema it shares with the agent (SMD-30).
describe('enrollment contract', () => {
  it('resolves through the workspace', () => {
    expect(enrollContract.path).toBe('/api/v1/agent/enroll');
    expect(enrollContract.request).toBe(enrollRequestSchema);
  });
});
