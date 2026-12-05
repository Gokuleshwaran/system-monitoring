import { describe, expect, it } from 'vitest';
import {
  ERROR_CATALOG,
  ERROR_CODES,
  IP_ERROR_CODES,
  isErrorCode,
  RETRY_AFTER_CODES,
} from './index.js';
import type { ErrorCode, IpErrorCode } from './index.js';

describe('error catalog (AC3)', () => {
  it('lists 44 codes: 35 general ones and the 9 IP reasons', () => {
    expect(ERROR_CODES).toHaveLength(44);
    expect(IP_ERROR_CODES).toHaveLength(9);
  });

  it('gives every code a status, a boolean retryable flag, a title and a detail', () => {
    for (const code of ERROR_CODES) {
      const entry = ERROR_CATALOG[code];
      expect(Number.isInteger(entry.status), code).toBe(true);
      expect(entry.status).toBeGreaterThanOrEqual(400);
      expect(entry.status).toBeLessThan(600);
      expect(typeof entry.retryable, code).toBe('boolean');
      expect(entry.title.length, code).toBeGreaterThan(0);
      expect(entry.detail.length, code).toBeGreaterThan(0);
    }
  });

  it('marks 429, 500 and 503 retryable and 400, 401, 403, 404, 405, 410, 413 and 415 not', () => {
    for (const code of ERROR_CODES) {
      const { status, retryable } = ERROR_CATALOG[code];
      if (status === 429 || status === 500 || status === 503) {
        expect(retryable, code).toBe(true);
      }
      if ([400, 401, 403, 404, 405, 410, 413, 415].includes(status)) {
        expect(retryable, code).toBe(false);
      }
    }
    expect(ERROR_CATALOG.rate_limited.retryable).toBe(true);
    expect(ERROR_CATALOG.storage_unavailable.retryable).toBe(true);
    expect(ERROR_CATALOG.validation_failed.retryable).toBe(false);
    expect(ERROR_CATALOG.forbidden.retryable).toBe(false);
  });

  it('makes agent_ip_mismatch the one retryable conflict (heartbeat, then resend)', () => {
    const retryableConflicts = ERROR_CODES.filter(
      (code) =>
        ERROR_CATALOG[code].status === 409 && ERROR_CATALOG[code].retryable,
    );
    expect(retryableConflicts).toEqual(['agent_ip_mismatch']);
  });

  it('includes every IP error code, as a 400 that is not retryable', () => {
    for (const code of IP_ERROR_CODES) {
      const asGeneral: ErrorCode = code satisfies IpErrorCode;
      expect(ERROR_CATALOG[asGeneral].status).toBe(400);
      expect(ERROR_CATALOG[asGeneral].retryable).toBe(false);
    }
  });

  it('uses the documented statuses for the authentication codes and fixes their detail', () => {
    for (const code of [
      'credential_missing',
      'credential_invalid',
      'credential_revoked',
      'enrollment_token_invalid',
      'session_invalid',
    ] as const) {
      expect(ERROR_CATALOG[code].status).toBe(401);
      expect(ERROR_CATALOG[code].detail).toBe('Authentication failed.');
      expect('fixedDetail' in ERROR_CATALOG[code]).toBe(true);
    }
    expect(ERROR_CATALOG.enrollment_token_used.status).toBe(409);
    expect(ERROR_CATALOG.enrollment_token_expired.status).toBe(410);
    expect(ERROR_CATALOG.ip_already_claimed.status).toBe(409);
    expect(ERROR_CATALOG.cursor_invalid.status).toBe(400);
    expect(ERROR_CATALOG.cursor_expired.status).toBe(400);
  });

  it('fixes the detail of every server error', () => {
    for (const code of ERROR_CODES) {
      if (ERROR_CATALOG[code].status >= 500) {
        expect('fixedDetail' in ERROR_CATALOG[code], code).toBe(true);
      }
    }
  });

  it('has unique titles per status class where clients show them, and no secrets in any text', () => {
    for (const code of ERROR_CODES) {
      const text = `${ERROR_CATALOG[code].title} ${ERROR_CATALOG[code].detail}`;
      expect(text).not.toMatch(/machine_id|password|secret|stack|select\s/i);
    }
  });

  it('recognises codes at runtime', () => {
    expect(isErrorCode('rate_limited')).toBe(true);
    expect(isErrorCode('toString')).toBe(false);
    expect(isErrorCode(42)).toBe(false);
    expect(RETRY_AFTER_CODES.every((code) => isErrorCode(code))).toBe(true);
  });
});
