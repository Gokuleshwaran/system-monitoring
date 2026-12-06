import { metricsHistoryQuerySchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HISTORY_RANGE,
  HISTORY_RANGES,
  parseRange,
  RANGE_LABEL,
} from './ranges';

describe('history ranges', () => {
  it.each(HISTORY_RANGES)('the API accepts %s', (range) => {
    expect(metricsHistoryQuerySchema.safeParse({ range }).success).toBe(true);
    expect(RANGE_LABEL[range]).toBeTruthy();
  });

  it('parses a known range and falls back for anything else', () => {
    expect(parseRange('7d')).toBe('7d');
    for (const bad of ['2h', '', null, undefined, '7D']) {
      expect(parseRange(bad)).toBe(DEFAULT_HISTORY_RANGE);
    }
  });
});
