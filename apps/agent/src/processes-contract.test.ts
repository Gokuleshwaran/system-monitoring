import {
  processInventoryContract,
  processInventoryRequestSchema,
  topProcessesContract,
  topProcessesRequestSchema,
} from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';

// The agent builds process payloads against the schemas it shares with the API (SMD-29).
describe('process contracts', () => {
  it('resolve through the workspace', () => {
    expect(topProcessesContract.request).toBe(topProcessesRequestSchema);
    expect(processInventoryContract.request).toBe(
      processInventoryRequestSchema,
    );
  });
});
