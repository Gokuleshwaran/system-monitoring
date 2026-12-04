import { metricsBatchSchema, metricsContract } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The API validates agent batches with the schema it shares with the agent (SMD-28, AC7).
describe('metrics contract', () => {
  it('resolves through the workspace', () => {
    expect(metricsContract.path).toBe('/api/v1/agent/metrics');
    expect(metricsContract.request).toBe(metricsBatchSchema);
  });
});
