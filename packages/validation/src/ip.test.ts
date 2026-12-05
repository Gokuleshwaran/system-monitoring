import { describe, expect, it } from 'vitest';
import {
  decodeIpFromPath,
  encodeIpForPath,
  IpFormatError,
  ipAddressSchema,
  ipPathParamSchema,
  isIpInCidr,
  parseBoundCidr,
  parseTrustedProxy,
  parseMachineIp,
} from './index.js';

describe('parseMachineIp: valid machine addresses (AC1)', () => {
  it.each(['192.168.1.10', '10.0.0.1', '8.8.8.8', '172.16.254.1', '1.0.0.1'])(
    '%s passes and returns the same canonical string',
    (ip) => {
      expect(parseMachineIp(ip)).toEqual({ ok: true, ip });
      expect(ipAddressSchema.parse(ip)).toBe(ip);
    },
  );
});

describe('parseMachineIp: rejected addresses carry a specific code (AC2, AC3, AC5)', () => {
  it.each([
    ['127.0.0.1', 'ip_loopback'],
    ['127.255.255.254', 'ip_loopback'],
    ['169.254.1.1', 'ip_link_local'],
    ['169.254.0.0', 'ip_link_local'],
    ['0.0.0.0', 'ip_unspecified'],
    ['0.1.2.3', 'ip_unspecified'],
    ['224.0.0.1', 'ip_multicast'],
    ['239.255.255.255', 'ip_multicast'],
    ['240.0.0.1', 'ip_reserved'],
    ['255.255.255.255', 'ip_reserved'],
    ['10.0.0.0/24', 'ip_range_not_allowed'],
    ['10.0.0.5/32', 'ip_range_not_allowed'],
    ['192.168.001.010', 'ip_ambiguous_spelling'],
    ['192.168.1.010', 'ip_ambiguous_spelling'],
    ['08.1.1.1', 'ip_ambiguous_spelling'],
    ['192.168.1', 'ip_ambiguous_spelling'],
    ['2130706433', 'ip_ambiguous_spelling'],
    ['1.2.3.256', 'ip_malformed'],
    ['1.2.3.4.5', 'ip_malformed'],
    [' 1.2.3.4', 'ip_malformed'],
    ['1.2.3.4 ', 'ip_malformed'],
    ['0x7f.0.0.1', 'ip_malformed'],
    ['abc', 'ip_malformed'],
    ['', 'ip_malformed'],
    ['2001:db8::1', 'ip_ipv6_not_supported'],
    ['::1', 'ip_ipv6_not_supported'],
    ['fe80::1%eth0', 'ip_malformed'],
    ['1::2::3', 'ip_malformed'],
  ])('%j is rejected as %s', (input, code) => {
    expect(parseMachineIp(input)).toEqual({ ok: false, code });
  });

  it('rejects values that are not strings', () => {
    for (const value of [null, undefined, 42, {}, ['1.2.3.4']]) {
      expect(parseMachineIp(value)).toEqual({
        ok: false,
        code: 'ip_malformed',
      });
    }
  });

  it('reports the code through the Zod schema (params.code)', () => {
    const result = ipAddressSchema.safeParse('127.0.0.1');
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues[0];
      expect(issue?.code).toBe('custom');
      expect((issue as { params?: { code?: string } }).params?.code).toBe(
        'ip_loopback',
      );
    }
  });
});

describe('path encoding (AC4, AC5)', () => {
  it('round-trips IPv4 unchanged', () => {
    for (const ip of ['192.168.1.10', '10.0.0.1', '8.8.8.8']) {
      expect(encodeIpForPath(ip)).toBe(ip);
      expect(decodeIpFromPath(encodeIpForPath(ip))).toBe(ip);
    }
  });

  it('percent-encodes the colons of IPv6 and decodes them back', () => {
    const encoded = encodeIpForPath('2001:db8::1');
    expect(encoded).toBe('2001%3Adb8%3A%3A1');
    expect(encoded).not.toContain(':');
    expect(decodeIpFromPath(encoded)).toBe('2001:db8::1');
  });

  it.each([
    ['2001:DB8:0:0:0:0:0:1', '2001:db8::1'],
    ['2001:0db8:0000:0000:0000:0000:0000:0001', '2001:db8::1'],
    ['2001:db8:0:0:1:0:0:1', '2001:db8::1:0:0:1'],
    ['2001:db8:0:1:1:1:1:1', '2001:db8:0:1:1:1:1:1'],
    ['2001:0db8:0:0:0:0:0:0', '2001:db8::'],
    ['0:0:0:0:0:0:0:1', '::1'],
    ['0:0:0:0:0:0:0:0', '::'],
    ['fe80::', 'fe80::'],
    ['1:0:0:2:0:0:0:3', '1:0:0:2::3'],
  ])('canonicalises %s to the RFC 5952 form %s', (input, canonical) => {
    expect(decodeIpFromPath(encodeIpForPath(input))).toBe(canonical);
  });

  it('decodes an IPv6 segment written with lowercase percent escapes', () => {
    expect(decodeIpFromPath('2001%3adb8%3a%3a1')).toBe('2001:db8::1');
  });

  it('throws IpFormatError with the reason for invalid input', () => {
    expect(() => encodeIpForPath('999.1.1.1')).toThrow(IpFormatError);
    expect(() => decodeIpFromPath('%ZZ')).toThrow(IpFormatError);
    expect(() => decodeIpFromPath('1.2.3')).toThrow(/leading zeros/);
    try {
      decodeIpFromPath('not-an-ip');
      expect.unreachable();
    } catch (error) {
      expect((error as IpFormatError).code).toBe('ip_malformed');
    }
  });

  it('applies machine rules to a path parameter, with the specific code', () => {
    expect(ipPathParamSchema.parse('192.168.1.10')).toBe('192.168.1.10');
    expect(ipPathParamSchema.safeParse('127.0.0.1').success).toBe(false);
    const ipv6 = ipPathParamSchema.safeParse('2001%3Adb8%3A%3A1');
    expect(ipv6.success).toBe(false);
    if (!ipv6.success) {
      expect(
        (ipv6.error.issues[0] as { params?: { code?: string } }).params?.code,
      ).toBe('ip_ipv6_not_supported');
    }
    expect(ipPathParamSchema.safeParse('%ZZ').success).toBe(false);
  });
});

describe('bound networks (E6-2)', () => {
  it('accepts IPv4 networks with a prefix of 8 to 32 and no host bits', () => {
    for (const cidr of ['10.0.0.0/8', '192.168.1.0/24', '10.20.30.40/32']) {
      expect(parseBoundCidr(cidr)).toMatchObject({ ok: true, cidr });
    }
  });

  it('refuses anything else, with a reason', () => {
    for (const bad of [
      '',
      '10.0.0.0',
      '10.0.0.0/7',
      '10.0.0.0/33',
      '10.0.0.0/08',
      '10.0.0.5/24',
      '0.0.0.0/0',
      '10.0.0/24',
      '010.0.0.0/8',
      '2001:db8::/32',
      '10.0.0.0/24 ',
      '10.0.0.0/24/1',
    ]) {
      expect(parseBoundCidr(bad), bad).toMatchObject({ ok: false });
    }
    expect(parseBoundCidr(42)).toMatchObject({ ok: false });
    expect(parseBoundCidr(null)).toMatchObject({ ok: false });
  });

  it('tells whether an IP is inside a network', () => {
    expect(isIpInCidr('10.20.5.9', '10.20.0.0/16')).toBe(true);
    expect(isIpInCidr('10.21.0.1', '10.20.0.0/16')).toBe(false);
    expect(isIpInCidr('10.20.30.40', '10.20.30.40/32')).toBe(true);
    expect(isIpInCidr('10.20.30.41', '10.20.30.40/32')).toBe(false);
    expect(isIpInCidr('192.168.255.255', '192.168.0.0/16')).toBe(true);
    expect(isIpInCidr('10.20.5.9', 'not a network')).toBe(false);
    expect(isIpInCidr('not an ip', '10.0.0.0/8')).toBe(false);
  });
});

describe('trusted proxies (E6-11)', () => {
  it('accepts an address or a network of /16 or smaller and canonicalises to a CIDR', () => {
    expect(parseTrustedProxy('127.0.0.1')).toEqual({
      ok: true,
      cidr: '127.0.0.1/32',
    });
    expect(parseTrustedProxy('10.0.0.5')).toEqual({
      ok: true,
      cidr: '10.0.0.5/32',
    });
    expect(parseTrustedProxy('10.1.0.0/16')).toEqual({
      ok: true,
      cidr: '10.1.0.0/16',
    });
    expect(parseTrustedProxy('192.168.1.0/24')).toEqual({
      ok: true,
      cidr: '192.168.1.0/24',
    });
  });

  it('refuses a wide network, junk, IPv6, and a network with host bits', () => {
    for (const bad of [
      '',
      '0.0.0.0/0',
      '10.0.0.0/8',
      '10.0.0.0/15',
      '*',
      'true',
      'loopback',
      '10.0.0',
      '010.0.0.1',
      '10.0.0.5/24',
      '10.0.0.0/33',
      '10.0.0.0/016',
      '10.0.0.0/24/1',
      '::1',
    ]) {
      expect(parseTrustedProxy(bad), bad).toMatchObject({ ok: false });
    }
    expect(parseTrustedProxy(42)).toMatchObject({ ok: false });
  });
});
