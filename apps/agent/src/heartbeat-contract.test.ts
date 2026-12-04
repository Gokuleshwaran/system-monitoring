import { heartbeatContract, heartbeatRequestSchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The agent builds heartbeats against the schema it shares with the API (SMD-31).
describe('heartbeat contract', () => {
  it('resolves through the workspace', () => {
    expect(heartbeatContract.path).toBe('/api/v1/agent/heartbeat');
    expect(heartbeatContract.request).toBe(heartbeatRequestSchema);
  });
});
