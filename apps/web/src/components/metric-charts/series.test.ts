import { describe, expect, it } from 'vitest';
import { formatTick, formatUtc, summarize, toSeries } from './series';
import { levelFor, thresholdsFor } from './thresholds';

const T = (iso: string) => Date.parse(iso);

describe('toSeries', () => {
  const points = [
    { t: '2026-12-03T10:00:00.000Z', v: 10 },
    { t: '2026-12-03T10:05:00.000Z', v: 11 },
    { t: '2026-12-03T10:15:00.000Z', v: 12 },
  ];

  it('breaks the line after a gap instead of bridging it', () => {
    const s = toSeries(points, (p) => p.v, 300);
    expect(s.map((p) => p.v)).toEqual([10, 11, null, 12]);
    expect(s[2]?.t).toBe(T('2026-12-03T10:10:00.000Z'));
  });

  it('adds nothing when there is no gap', () => {
    expect(toSeries(points.slice(0, 2), (p) => p.v, 300)).toHaveLength(2);
  });

  it('turns a missing value into null, never 0', () => {
    const s = toSeries(points, () => undefined, 300);
    expect(s.every((p) => p.v === null)).toBe(true);
  });
});

describe('summarize', () => {
  it('ignores nulls and reports latest, lowest and highest', () => {
    const s = summarize([
      { t: 1, v: 5 },
      { t: 2, v: null },
      { t: 3, v: 9 },
      { t: 4, v: 7 },
    ]);
    expect(s).toEqual({ count: 3, latest: 7, min: 5, max: 9 });
  });
  it('is empty without values', () => {
    expect(summarize([{ t: 1, v: null }]).count).toBe(0);
  });
});

describe('time formatting', () => {
  it('writes UTC', () => {
    expect(formatUtc(T('2026-12-03T10:15:00.000Z'))).toBe(
      '2026-12-03 10:15:00 UTC',
    );
  });
  it('shows the date only for windows longer than a day', () => {
    const ms = T('2026-12-03T10:15:00.000Z');
    expect(formatTick(ms, 3600_000)).toBe('10:15');
    expect(formatTick(ms, 7 * 24 * 3600_000)).toBe('12-03 10:15');
  });
});

describe('levelFor (decision J)', () => {
  it.each([
    ['cpu', 84.9, 'normal'],
    ['cpu', 85, 'warning'],
    ['cpu', 95, 'critical'],
    ['memory', 90, 'warning'],
    ['disk', 99, 'critical'],
    ['gpu', 89, 'normal'],
    ['gpu', 90, 'warning'],
    ['gpu', 100, 'warning'],
  ] as const)('%s at %s is %s', (kind, value, level) => {
    expect(levelFor(kind, value)).toBe(level);
  });
  it('has no level for a missing value', () => {
    expect(levelFor('cpu', null)).toBeNull();
  });
  it('gives the GPU no critical threshold', () => {
    expect(thresholdsFor('gpu').critical).toBeNull();
  });
});
