// Enrollment tokens and agent credentials (E6-2, docs/security/enrollment-credentials-design.md section 4.3):
// 256 bits from the operating system's random source, a fixed prefix so a leaked value is recognizable (and
// redacted from logs, see @smd/shared-types), shown once and stored only as a SHA-256 digest. Digests are compared
// in constant time. Nothing here logs or returns a secret except `generateSecret`, whose caller shows it once.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOKEN_PREFIX = 'smdt_';
export const CREDENTIAL_PREFIX = 'smdc_';
const SECRET_BYTES = 32;

export interface GeneratedSecret {
  /** The value to show once. */
  readonly secret: string;
  /** SHA-256 hex of `secret`: the only form that is stored. */
  readonly hash: string;
}

export function generateSecret(prefix: string): GeneratedSecret {
  const secret = `${prefix}${randomBytes(SECRET_BYTES).toString('base64url')}`;
  return { secret, hash: sha256Hex(secret) };
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Constant-time comparison of two SHA-256 hex digests; false for anything that is not one. */
export function digestsEqual(a: string, b: string): boolean {
  const HEX_DIGEST = /^[0-9a-f]{64}$/;
  if (!HEX_DIGEST.test(a) || !HEX_DIGEST.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** True for a value shaped like a token or credential of this prefix (checked before any hashing or lookup). */
export function hasSecretShape(value: string, prefix: string): boolean {
  return new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`).test(value);
}
