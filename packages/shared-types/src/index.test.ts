import { describe, expect, expectTypeOf, it } from 'vitest';
import * as shared from './index.js';
import type { AlertStatus, UserRole } from './index.js';

describe('shared constants', () => {
  it('use the versioned base path', () => {
    expect(shared.API_BASE_PATH).toBe('/api/v1');
  });

  it('match the approved enumerations', () => {
    expect(shared.USER_ROLES).toEqual(['viewer', 'admin']);
    expect(shared.OS_FAMILIES).toEqual(['windows', 'linux']);
    expect(shared.MACHINE_STATUSES).toEqual(['online', 'offline', 'stale']);
    expect(shared.GPU_STATUSES).toEqual([
      'supported',
      'unsupported',
      'permission_denied',
    ]);
    expect(shared.ALERT_SEVERITIES).toEqual(['warning', 'critical']);
    expect(shared.ALERT_STATUSES).toEqual(['open', 'acknowledged', 'cleared']);
    expect(shared.AUTH_KINDS).toEqual([
      'none',
      'agent',
      'enrollment_token',
      'session',
    ]);
  });

  it('derive their types from the constants (one definition)', () => {
    expectTypeOf<UserRole>().toEqualTypeOf<'viewer' | 'admin'>();
    expectTypeOf<AlertStatus>().toEqualTypeOf<
      'open' | 'acknowledged' | 'cleared'
    >();
  });

  it('never name a machine key other than the IP address (rule R1)', () => {
    const everything = JSON.stringify(Object.keys(shared));
    expect(everything).not.toMatch(/machine_?id/i);
  });
});
