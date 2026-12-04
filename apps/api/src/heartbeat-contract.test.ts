import { heartbeatContract, heartbeatRequestSchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The API validates heartbeats with the schema it shares with the agent (SMD-31).
describe('heartbeat contract', () => {
  it('resolves through the workspace', () => {
    expect(heartbeatContract.path).toBe('/api/v1/agent/heartbeat');
    expect(heartbeatContract.request).toBe(heartbeatRequestSchema);
  });
});
