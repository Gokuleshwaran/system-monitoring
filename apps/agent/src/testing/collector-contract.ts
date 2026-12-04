// The checks every collector must pass (E4-8): the default permission-denied and malformed-output scenarios.
// A collector test builds the collector over a fake source and calls `expectCollectorContract`.
import { expect } from 'vitest';
import type { Collector, CollectorResult } from '../collectors/types.js';

export interface CollectorScenarios<T> {
  /** The collector reading well-formed fixture data. */
  readonly healthy: () => Collector<T>;
  /** The collector whose source refuses access. */
  readonly permissionDenied: () => Collector<T>;
  /** The collector whose source returns garbage. */
  readonly malformed: () => Collector<T>;
  /** The collector whose source does not exist on this host (optional: not every metric can be absent). */
  readonly missing?: () => Collector<T>;
}

function expectUnavailable<T>(
  result: CollectorResult<T>,
  reason: 'permission_denied' | 'unsupported' | 'error',
): void {
  expect(result.status).toBe('unavailable');
  if (result.status === 'unavailable') expect(result.reason).toBe(reason);
}

export async function expectCollectorContract<T>(
  scenarios: CollectorScenarios<T>,
): Promise<void> {
  const healthy = await scenarios.healthy().collect();
  expect(healthy.status).toBe('ok');

  // Denied access is reported as such, never as a zero reading.
  expectUnavailable(
    await scenarios.permissionDenied().collect(),
    'permission_denied',
  );

  // Malformed output is an error result: it neither throws nor fabricates a value.
  expectUnavailable(await scenarios.malformed().collect(), 'error');

  if (scenarios.missing) {
    expectUnavailable(await scenarios.missing().collect(), 'unsupported');
  }
}
