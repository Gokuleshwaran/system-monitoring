import {
  processInventoryContract,
  processInventoryRequestSchema,
  topProcessesContract,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The API validates process payloads with the schemas it shares with the agent (SMD-29).
describe('process contracts', () => {
  it('resolve through the workspace', () => {
    expect(topProcessesContract.request).toBe(topProcessesRequestSchema);
    expect(processInventoryContract.request).toBe(
      processInventoryRequestSchema,
    );
  });
});
