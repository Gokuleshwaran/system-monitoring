import { ERROR_CATALOG } from '@smd/shared-types';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../http/errors.js';
import { claimAgentIp, claimOutcomeToResult } from './ip-claim.js';

describe('IP claim outcomes', () => {
  it('passes the IP through for a same or re-associated agent', () => {
    expect(
      claimOutcomeToResult({ outcome: 'same', machineIp: '10.0.0.5' }),
    ).toEqual({
      machineIp: '10.0.0.5',
    });
    expect(
      claimOutcomeToResult({
        outcome: 'reassociated',
        machineIp: '10.0.0.6',
        previousIp: '10.0.0.5',
      }),
    ).toEqual({ machineIp: '10.0.0.6', previousIp: '10.0.0.5' });
  });

  it.each([
    ['ip_not_allowed', 403, 'ip_not_allowed'],
    ['ip_already_claimed', 409, 'ip_already_claimed'],
    ['revoked', 401, 'credential_revoked'],
  ] as const)('maps %s to %s', (outcome, status, code) => {
    try {
      claimOutcomeToResult({ outcome });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).code).toBe(code);
      expect(ERROR_CATALOG[(error as ApiError).code].status).toBe(status);
    }
  });

  it('maps rate_limited to 429 with Retry-After', () => {
    try {
      claimOutcomeToResult({ outcome: 'rate_limited', retryAfterSeconds: 321 });
      expect.unreachable();
    } catch (error) {
      expect((error as ApiError).code).toBe('rate_limited');
      expect((error as ApiError).options.retryAfterSeconds).toBe(321);
    }
  });

  it('calls the repository once with the request id', async () => {
    const calls: unknown[] = [];
    const result = await claimAgentIp(
      {
        claimIp: (input) => {
          calls.push(input);
          return Promise.resolve({ outcome: 'same', machineIp: '10.0.0.5' });
        },
      },
      { agentId: 'a', reportedIp: '10.0.0.5', requestId: 'r' },
    );
    expect(result.machineIp).toBe('10.0.0.5');
    expect(calls).toEqual([
      { agentId: 'a', reportedIp: '10.0.0.5', requestId: 'r' },
    ]);
  });
});
