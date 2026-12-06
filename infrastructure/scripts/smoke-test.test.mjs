// Tests of the smoke test's own helpers (E10-11). The smoke test itself needs a running stack and runs in CI (job `smoke`).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { mintToken } from './smoke-test.mjs';

const decode = (part) =>
  JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('mintToken', () => {
  const now = Date.parse('2026-12-06T10:00:00Z');
  const token = mintToken({
    secret: 's'.repeat(40),
    supabaseUrl: 'https://abcdefgh.supabase.co/',
    userId: '00000000-0000-0000-0000-0000000000aa',
    now,
  });
  const [head, body, signature] = token.split('.');

  it('is a three-part HS256 token', () => {
    assert.equal(token.split('.').length, 3);
    assert.deepEqual(decode(head), { alg: 'HS256', typ: 'JWT' });
  });
  it('carries what the API requires: subject, audience, issuer and an expiry', () => {
    const claims = decode(body);
    assert.equal(claims.sub, '00000000-0000-0000-0000-0000000000aa');
    assert.equal(claims.aud, 'authenticated');
    assert.equal(claims.iss, 'https://abcdefgh.supabase.co/auth/v1');
    assert.equal(claims.exp, Math.floor(now / 1000) + 600);
  });
  it('is signed with the secret', () => {
    const expected = createHmac('sha256', 's'.repeat(40))
      .update(`${head}.${body}`)
      .digest('base64url');
    assert.equal(signature, expected);
  });
  it('is not valid for another secret', () => {
    const other = createHmac('sha256', 'x'.repeat(40))
      .update(`${head}.${body}`)
      .digest('base64url');
    assert.notEqual(signature, other);
  });
});
