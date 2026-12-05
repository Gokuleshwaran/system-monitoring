import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_PREFIX,
  TOKEN_PREFIX,
  digestsEqual,
  generateSecret,
  hasSecretShape,
  sha256Hex,
} from './secrets.js';

describe('generated secrets', () => {
  it('have the prefix, 256 bits of entropy and a SHA-256 hash of themselves', () => {
    const { secret, hash } = generateSecret(TOKEN_PREFIX);
    expect(secret).toMatch(/^smdt_[A-Za-z0-9_-]{43}$/);
    expect(hash).toBe(sha256Hex(secret));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(secret);
    expect(generateSecret(CREDENTIAL_PREFIX).secret).toMatch(/^smdc_/);
  });

  it('never repeat', () => {
    const seen = new Set(
      Array.from({ length: 2000 }, () => generateSecret(TOKEN_PREFIX).secret),
    );
    expect(seen.size).toBe(2000);
  });

  it('are redacted from log text by the shared patterns', async () => {
    const { redactText } = await import('@smd/shared-types');
    const { secret } = generateSecret(TOKEN_PREFIX);
    expect(redactText(`enrolling with ${secret} now`)).not.toContain(secret);
  });
});

describe('digest comparison', () => {
  it('is true only for equal SHA-256 digests', () => {
    const a = sha256Hex('a');
    expect(digestsEqual(a, sha256Hex('a'))).toBe(true);
    expect(digestsEqual(a, sha256Hex('b'))).toBe(false);
    expect(digestsEqual(a, a.slice(1))).toBe(false);
    expect(digestsEqual(a, a.toUpperCase())).toBe(false);
    expect(digestsEqual('', '')).toBe(false);
    expect(digestsEqual('zz'.repeat(32), 'zz'.repeat(32))).toBe(false);
  });
});

describe('secret shape', () => {
  it('accepts only the prefix plus 43 URL-safe characters', () => {
    const { secret } = generateSecret(CREDENTIAL_PREFIX);
    expect(hasSecretShape(secret, CREDENTIAL_PREFIX)).toBe(true);
    expect(hasSecretShape(secret, TOKEN_PREFIX)).toBe(false);
    expect(hasSecretShape(`${secret}x`, CREDENTIAL_PREFIX)).toBe(false);
    expect(hasSecretShape(secret.slice(0, -1), CREDENTIAL_PREFIX)).toBe(false);
    expect(hasSecretShape(`${secret.slice(0, -1)} `, CREDENTIAL_PREFIX)).toBe(
      false,
    );
  });
});
