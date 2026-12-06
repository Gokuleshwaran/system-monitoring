import { describe, expect, it } from 'vitest';
import {
  buildCsp,
  cspHeaderName,
  newNonce,
  originOf,
  parseCspMode,
} from './csp';

const base = { nonce: 'abc123' };

describe('buildCsp', () => {
  it('allows the site, the API origin and the Supabase origin for connections, and nothing else', () => {
    const csp = buildCsp({
      ...base,
      apiUrl: 'https://monitoring.example.com/api/v1',
      supabaseUrl: 'https://abcdefgh.supabase.co',
    });
    expect(csp).toContain(
      "connect-src 'self' https://monitoring.example.com https://abcdefgh.supabase.co",
    );
  });
  it('does not repeat an origin that is the same for the API and the site', () => {
    const csp = buildCsp({ ...base, apiUrl: 'https://a.example' });
    expect(csp.match(/https:\/\/a\.example/g)).toHaveLength(1);
  });
  it('ignores a setting that is not a URL instead of widening the policy', () => {
    const csp = buildCsp({
      ...base,
      apiUrl: 'not a url',
      supabaseUrl: 'ftp://x',
    });
    expect(csp).toContain("connect-src 'self';");
  });
  it('uses the nonce for scripts and styles and never allows inline or eval scripts in production', () => {
    const csp = buildCsp(base);
    expect(csp).toContain("script-src 'self' 'nonce-abc123' 'strict-dynamic'");
    expect(csp).toContain("style-src 'self' 'nonce-abc123'");
    expect(csp).not.toContain(
      "script-src 'self' 'nonce-abc123' 'strict-dynamic' 'unsafe-eval'",
    );
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });
  it('allows eval only in development', () => {
    expect(buildCsp({ ...base, development: true })).toContain("'unsafe-eval'");
    expect(buildCsp(base)).not.toContain("'unsafe-eval'");
  });
  it('blocks framing, plugins, base-tag changes and foreign form targets', () => {
    const csp = buildCsp(base);
    for (const rule of [
      "frame-ancestors 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "default-src 'self'",
    ]) {
      expect(csp).toContain(rule);
    }
  });
  it('upgrades insecure requests in production only', () => {
    expect(buildCsp(base)).toContain('upgrade-insecure-requests');
    expect(buildCsp({ ...base, development: true })).not.toContain(
      'upgrade-insecure-requests',
    );
  });
  it('limits inline styles to attributes', () => {
    const csp = buildCsp(base);
    expect(csp).toContain("style-src-attr 'unsafe-inline'");
    expect(csp).not.toMatch(/style-src 'self'[^;]*'unsafe-inline'/);
  });
});

describe('mode, origin and nonce', () => {
  it('is report-only unless the word enforce is given exactly', () => {
    expect(parseCspMode(undefined)).toBe('report-only');
    expect(parseCspMode('')).toBe('report-only');
    expect(parseCspMode('Enforce')).toBe('report-only');
    expect(parseCspMode('enforce')).toBe('enforce');
  });
  it('names the header for each mode', () => {
    expect(cspHeaderName('enforce')).toBe('Content-Security-Policy');
    expect(cspHeaderName('report-only')).toBe(
      'Content-Security-Policy-Report-Only',
    );
  });
  it('reduces a URL to its origin and refuses other schemes', () => {
    expect(originOf('https://a.example:8443/x?y=1')).toBe(
      'https://a.example:8443',
    );
    expect(originOf('javascript:alert(1)')).toBeUndefined();
    expect(originOf(undefined)).toBeUndefined();
    expect(originOf('')).toBeUndefined();
  });
  it('makes a different, unpredictable nonce each time', () => {
    const a = newNonce();
    expect(a).not.toBe(newNonce());
    expect(a).toMatch(/^[A-Za-z0-9+/=]{20,}$/);
  });
});
