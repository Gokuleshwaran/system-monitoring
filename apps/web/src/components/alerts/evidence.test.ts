import { describe, expect, it } from 'vitest';
import { evidenceLabel, evidenceRows, evidenceValue } from './evidence';

describe('evidence', () => {
  it('labels a key in words', () => {
    expect(evidenceLabel('window_seconds')).toBe('Window seconds');
  });

  it('formats numbers, text, null and objects', () => {
    expect(evidenceValue(97.123)).toBe('97.12');
    expect(evidenceValue(300)).toBe('300');
    expect(evidenceValue('C:')).toBe('C:');
    expect(evidenceValue(null)).toBe('n/a');
    expect(evidenceValue({ a: 1 })).toBe('{"a":1}');
    expect(evidenceValue(true)).toBe('true');
  });

  it('keeps a real zero as zero and bounds a long value', () => {
    expect(evidenceValue(0)).toBe('0');
    expect(evidenceValue('x'.repeat(500))).toHaveLength(200);
  });

  it('lists every pair in order', () => {
    expect(evidenceRows({ cpu_pct: 97.1, window_seconds: 300 })).toEqual([
      ['Cpu pct', '97.10'],
      ['Window seconds', '300'],
    ]);
  });
});
