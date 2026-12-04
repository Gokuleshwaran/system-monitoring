import {
  mockAlerts,
  mockLatestMetrics,
  mockMachineList,
  mockMe,
  roleMatrix,
} from '@smd/api-contracts';
import type { Alert, LatestMetrics, MachineListItem } from '@smd/api-contracts';
import { describe, expect, expectTypeOf, it } from 'vitest';

// The web app builds and type-checks against the read models using only mock data (SMD-32, AC6).
describe('dashboard read models', () => {
  it('give the app typed mock data', () => {
    const machine: MachineListItem | undefined = mockMachineList.items[0];
    expect(machine?.ip).toBe('192.0.2.10');
    expectTypeOf(mockLatestMetrics).toEqualTypeOf<LatestMetrics>();
    expectTypeOf(mockAlerts.items).toEqualTypeOf<Alert[]>();
  });

  it('let the app decide which actions to show from the role matrix', () => {
    expect(mockMe.role).toBe('viewer');
    expect(roleMatrix().viewer).not.toContain('D9');
    expect(roleMatrix().admin).toContain('D9');
  });
});
