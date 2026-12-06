import { describe, expect, it } from 'vitest';
import {
  MAX_SYNTHETIC_IPS,
  isDocumentationIp,
  syntheticIp,
} from './network.js';

describe('syntheticIp', () => {
  it('walks the three documentation blocks, hosts .1 to .254', () => {
    expect(syntheticIp(0)).toBe('192.0.2.1');
    expect(syntheticIp(253)).toBe('192.0.2.254');
    expect(syntheticIp(254)).toBe('198.51.100.1');
    expect(syntheticIp(508)).toBe('203.0.113.1');
    expect(syntheticIp(MAX_SYNTHETIC_IPS - 1)).toBe('203.0.113.254');
  });
  it('is unique for every index and always a documentation address', () => {
    const seen = new Set<string>();
    for (let i = 0; i < MAX_SYNTHETIC_IPS; i += 1) {
      const ip = syntheticIp(i);
      expect(isDocumentationIp(ip)).toBe(true);
      seen.add(ip);
    }
    expect(seen.size).toBe(MAX_SYNTHETIC_IPS);
  });
  it('refuses an index outside the range', () => {
    expect(() => syntheticIp(-1)).toThrow(RangeError);
    expect(() => syntheticIp(MAX_SYNTHETIC_IPS)).toThrow(RangeError);
    expect(() => syntheticIp(1.5)).toThrow(RangeError);
  });
});

describe('isDocumentationIp', () => {
  it('accepts the three ranges and nothing else', () => {
    expect(isDocumentationIp('198.51.100.7')).toBe(true);
    expect(isDocumentationIp('10.0.0.1')).toBe(false);
    expect(isDocumentationIp('192.168.1.1')).toBe(false);
    expect(isDocumentationIp('8.8.8.8')).toBe(false);
    expect(isDocumentationIp('203.0.113.300')).toBe(false);
    expect(isDocumentationIp('not an ip')).toBe(false);
  });
});
