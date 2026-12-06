import { describe, expect, it } from 'vitest';
import {
  formatBytes,
  formatNumber,
  formatPct,
  formatRate,
  NOT_AVAILABLE,
} from './format';

describe('format', () => {
  it('shows a missing value as n/a, never as zero', () => {
    for (const text of [
      formatBytes(null),
      formatRate(null),
      formatPct(null),
      formatNumber(null, ' C'),
    ]) {
      expect(text).toBe(NOT_AVAILABLE);
    }
  });

  it('keeps a real zero as zero', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatRate(0)).toBe('0 B/s');
    expect(formatPct(0)).toBe('0.0 %');
  });

  it('scales bytes in steps of 1024', () => {
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1024)).toBe('1.0 kB');
    expect(formatBytes(17179869184)).toBe('16.0 GB');
    expect(formatRate(20000)).toBe('19.5 kB/s');
  });
});
