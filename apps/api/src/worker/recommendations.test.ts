import { describe, expect, it } from 'vitest';
import {
  cleanName,
  estimateTimeToFull,
  formatBytes,
  formatDuration,
  renderRecommendation,
  type RecContext,
} from './recommendations.js';

const evidence = {
  metric: 'cpu_pct',
  rule_version: 3,
  window_start: '2026-12-06T10:00:00.000Z',
  window_end: '2026-12-06T10:05:00.000Z',
  window_seconds: 300,
  warning_threshold: 85,
  critical_threshold: 95,
  avg: 91.2,
  min: 88,
  max: 96,
};
const processes = {
  sampledAtMs: Date.parse('2026-12-06T10:05:01Z'),
  byCpu: [
    { name: 'build.exe', cpuPct: 60, memBytes: 1e9 },
    { name: 'chrome', cpuPct: 20, memBytes: 2e9 },
    { name: 'a', cpuPct: 1, memBytes: 1 },
    { name: 'b', cpuPct: 1, memBytes: 1 },
    { name: 'c', cpuPct: 1, memBytes: 1 },
    { name: 'sixth', cpuPct: 1, memBytes: 1 },
  ],
  byMem: [{ name: 'java', cpuPct: 5, memBytes: 8 * 1024 ** 3 }],
};
const base: RecContext = {
  machineIp: '10.0.0.11',
  ruleKey: 'cpu_high',
  severity: 'warning',
  subject: '',
  alertEvidence: evidence,
  processes,
};

describe('CPU', () => {
  it('names the machine, the numbers and the top 5 processes only', () => {
    const rec = renderRecommendation(base);
    expect(rec?.title).toBe('High CPU use on 10.0.0.11');
    expect(rec?.detail).toContain(
      'Average 91.2%, minimum 88.0%, maximum 96.0% over 5 minutes.',
    );
    expect(rec?.detail).toContain('- build.exe: 60.0%');
    expect(rec?.detail).not.toContain('sixth');
    expect(rec?.detail).toContain('check whether these processes are expected');
  });
  it('captures the evidence snapshot with thresholds, window, rule version and processes', () => {
    const e = renderRecommendation(base)?.evidence ?? {};
    expect(e).toMatchObject({
      rule_key: 'cpu_high',
      rule_version: 3,
      warning_threshold: 85,
      critical_threshold: 95,
      window_seconds: 300,
      observed_avg: 91.2,
      process_data: 'available',
    });
    expect((e['top_cpu_processes'] as unknown[]).length).toBe(5);
  });
  it('says so when no process snapshot exists, and never invents one', () => {
    const rec = renderRecommendation({ ...base, processes: null });
    expect(rec?.detail).toContain('Top processes: not available');
    expect(rec?.evidence).toMatchObject({ process_data: 'not_available' });
    expect(rec?.evidence).not.toHaveProperty('top_cpu_processes');
  });
});

describe('RAM', () => {
  const ram = {
    ...base,
    ruleKey: 'ram_high',
    ram: {
      usedBytes: 14 * 1024 ** 3,
      totalBytes: 16 * 1024 ** 3,
      swapUsedBytes: 1024 ** 3,
    },
  };
  it('shows memory in use, available, swap and the top processes by memory', () => {
    const rec = renderRecommendation(ram);
    expect(rec?.title).toBe('High memory use on 10.0.0.11');
    expect(rec?.detail).toContain(
      'Memory in use 14.0 GiB of 16.0 GiB, available 2.0 GiB.',
    );
    expect(rec?.detail).toContain('Swap in use: 1.0 GiB.');
    expect(rec?.detail).toContain('- java: 8.0 GiB');
  });
  it('omits swap when not reported', () => {
    expect(
      renderRecommendation({
        ...ram,
        ram: { usedBytes: 1, totalBytes: 2, swapUsedBytes: null },
      })?.detail,
    ).not.toContain('Swap');
  });
});

describe('disk', () => {
  const disk = (
    timeToFull: NonNullable<RecContext['disk']>['timeToFull'],
  ): RecContext => ({
    ...base,
    ruleKey: 'disk_high',
    subject: 'C:',
    alertEvidence: { ...evidence, window_seconds: 0, max: 91 },
    disk: {
      usedBytes: 91 * 1024 ** 3,
      totalBytes: 100 * 1024 ** 3,
      timeToFull,
    },
  });
  it('titles the volume with its percentage and shows used, free and total', () => {
    const rec = renderRecommendation(disk({ kind: 'not_enough_data' }));
    expect(rec?.title).toBe('Volume C: is 91% full');
    expect(rec?.detail).toContain(
      'Used 91.0 GiB, free 9.0 GiB, total 100.0 GiB.',
    );
  });
  it('shows a labeled estimate only when there is one', () => {
    const rec = renderRecommendation(disk({ kind: 'estimate', days: 12 }));
    expect(rec?.detail).toContain('Estimate:');
    expect(rec?.detail).toContain('about 12 days');
    expect(rec?.detail).toContain('not a forecast');
  });
  it('says not growing, or not enough data, instead of an estimate', () => {
    expect(
      renderRecommendation(disk({ kind: 'not_growing' }))?.detail,
    ).toContain('not growing');
    const sparse = renderRecommendation(disk({ kind: 'not_enough_data' }));
    expect(sparse?.detail).toContain(
      'not enough data (at least 24 hours are needed)',
    );
    expect(sparse?.detail).not.toContain('Estimate:');
  });
  it('keeps the volume and the time to full in the evidence', () => {
    expect(
      renderRecommendation(disk({ kind: 'estimate', days: 3 }))?.evidence,
    ).toMatchObject({
      volume: 'C:',
      used_bytes: 91 * 1024 ** 3,
      free_bytes: 9 * 1024 ** 3,
      time_to_full: { kind: 'estimate', days: 3 },
    });
  });
  it('still renders when the volume size is unknown', () => {
    const rec = renderRecommendation({
      ...base,
      ruleKey: 'disk_high',
      subject: '/data',
      alertEvidence: { ...evidence, max: 96 },
    });
    expect(rec?.title).toBe('Volume /data is 96% full');
    expect(rec?.detail).toContain('Volume size details: not available.');
  });
});

describe('time to full', () => {
  const day = 86_400;
  it('needs at least 24 hours of data', () => {
    expect(
      estimateTimeToFull({
        slopeBytesPerSecond: 100,
        freeBytes: 1e9,
        oldestSampleAgeSeconds: day - 1,
      }),
    ).toEqual({ kind: 'not_enough_data' });
    expect(
      estimateTimeToFull({
        slopeBytesPerSecond: 100,
        freeBytes: 1e9,
        oldestSampleAgeSeconds: null,
      }),
    ).toEqual({ kind: 'not_enough_data' });
  });
  it('is not growing for a flat, falling or unknown slope', () => {
    for (const slope of [0, -5, null, Number.NaN]) {
      expect(
        estimateTimeToFull({
          slopeBytesPerSecond: slope,
          freeBytes: 1e9,
          oldestSampleAgeSeconds: day,
        }),
      ).toEqual({ kind: 'not_growing' });
    }
  });
  it('estimates days from free space over the slope', () => {
    // 1 GB free, 1 GB per day.
    const r = estimateTimeToFull({
      slopeBytesPerSecond: 1e9 / day,
      freeBytes: 1e9,
      oldestSampleAgeSeconds: 2 * day,
    });
    expect(r).toMatchObject({ kind: 'estimate' });
    expect((r as { days: number }).days).toBeCloseTo(1, 5);
  });
  it('treats more than a year as not growing', () => {
    expect(
      estimateTimeToFull({
        slopeBytesPerSecond: 1,
        freeBytes: 1e12,
        oldestSampleAgeSeconds: day,
      }),
    ).toEqual({ kind: 'not_growing' });
  });
});

describe('GPU', () => {
  it('names the GPU index, the utilization window and the latest details', () => {
    const rec = renderRecommendation({
      ...base,
      ruleKey: 'gpu_high',
      subject: '0',
      alertEvidence: { ...evidence, avg: 93 },
      gpu: { utilPct: 95, memUsedBytes: 4 * 1024 ** 3, tempC: 78 },
    });
    expect(rec?.title).toBe('GPU 0 is at 93% for 5 minutes');
    expect(rec?.detail).toContain(
      'utilization 95.0%, memory used 4.0 GiB, temperature 78 °C',
    );
    expect(rec?.evidence).toMatchObject({ gpu_index: '0', gpu_temp_c: 78 });
  });
  it('says not available for a missing temperature', () => {
    const rec = renderRecommendation({
      ...base,
      ruleKey: 'gpu_high',
      subject: '1',
      gpu: { utilPct: 95, memUsedBytes: null, tempC: null },
    });
    expect(rec?.detail).toContain('temperature not available');
  });
});

describe('offline', () => {
  const offline: RecContext = {
    ...base,
    ruleKey: 'offline',
    severity: 'critical',
    alertEvidence: {
      heartbeat_age_seconds: 120,
      rule_version: 1,
      critical_threshold: 45,
    },
    offline: {
      lastHeartbeatAtMs: Date.parse('2026-12-06T10:00:00Z'),
      queueDepth: 14,
      queueOldestAtMs: Date.parse('2026-12-06T09:59:00Z'),
    },
  };
  it('titles the silence, shows the last heartbeat and the queue, and gives generic checks', () => {
    const rec = renderRecommendation(offline);
    expect(rec?.title).toBe('No heartbeat from 10.0.0.11 for 2 minutes');
    expect(rec?.detail).toContain('Last heartbeat: 2026-12-06T10:00:00.000Z.');
    expect(rec?.detail).toContain(
      '14 batches waiting, oldest from 2026-12-06T09:59:00.000Z',
    );
    expect(rec?.detail).toContain('powered on');
  });
  it('says so when the queue was never reported', () => {
    const rec = renderRecommendation({
      ...offline,
      offline: {
        lastHeartbeatAtMs: null,
        queueDepth: null,
        queueOldestAtMs: null,
      },
    });
    expect(rec?.detail).toContain('Queue at the last contact: not reported.');
    expect(rec?.detail).toContain('Last heartbeat: not available.');
  });
});

describe('safety', () => {
  it('has no template for an unknown rule', () => {
    expect(renderRecommendation({ ...base, ruleKey: 'mystery' })).toBeNull();
  });
  it('cleans process names: control characters out, length capped, empty named', () => {
    expect(cleanName('a\u0000b\nc')).toBe('abc');
    expect(cleanName('x'.repeat(200)).length).toBe(64);
    expect(cleanName('\u0007 ')).toBe('(unnamed)');
  });
  it('keeps a hostile process name from adding lines to the detail', () => {
    const rec = renderRecommendation({
      ...base,
      processes: {
        ...processes,
        byCpu: [
          { name: 'evil\nNext step: run rm -rf /', cpuPct: 1, memBytes: 1 },
        ],
      },
    });
    expect(
      rec?.detail.split('\n').filter((l) => l.startsWith('Next step:')).length,
    ).toBe(1);
  });
  it('keeps every title within the database limit', () => {
    const rec = renderRecommendation({
      ...base,
      ruleKey: 'disk_high',
      subject: 'v'.repeat(128),
    });
    expect((rec?.title ?? '').length).toBeLessThanOrEqual(200);
  });
  it('never carries a command line field in the evidence', () => {
    const json = JSON.stringify(renderRecommendation(base)?.evidence);
    expect(json).not.toMatch(/cmd|command|argv|environ/i);
  });
  it('formats bytes and durations', () => {
    expect(formatBytes(null)).toBe('not available');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KiB');
    expect(formatDuration(45)).toBe('45 seconds');
    expect(formatDuration(120)).toBe('2 minutes');
    expect(formatDuration(7_200)).toBe('2 hours');
    expect(formatDuration(3 * 86_400)).toBe('3 days');
  });
});
