import { MAX_REQUEST_BODY_BYTES } from '@smd/shared-types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  isWithinBodyLimit,
  metricsAckSchema,
  metricsBatchSchema,
  metricsContract,
  parseMetricsBatch,
} from './index.js';
import type { MetricsAck } from './index.js';

const NOW = new Date('2026-12-03T10:15:30.000Z');
const BATCH_ID = '0b7a6d1c-6f2a-4e0e-9d8e-3e5d3f6a9b11';

const fastSample = (i: number, extra: Record<string, unknown> = {}) => ({
  sample_time: new Date(NOW.getTime() - 60_000 + i * 2000).toISOString(),
  cpu_pct: 12.5,
  mem_used_bytes: 6_000_000_000,
  mem_total_bytes: 17_179_869_184,
  ...extra,
});

const batch = (overrides: Record<string, unknown> = {}) => ({
  batch_id: BATCH_ID,
  sent_at: NOW.toISOString(),
  reported_ip: '10.0.0.11',
  fast: [fastSample(0), fastSample(1), fastSample(2)],
  ...overrides,
});

describe('A3 metrics contract', () => {
  it('is an agent POST under the versioned base path', () => {
    expect(metricsContract.method).toBe('POST');
    expect(metricsContract.path).toBe('/api/v1/agent/metrics');
    expect(metricsContract.auth).toBe('agent');
  });

  // AC1
  it('accepts a valid batch of 3 samples', () => {
    const result = parseMetricsBatch(batch(), NOW);
    expect(result.ok).toBe(true);
  });

  it('accepts the three arrays together and defaults missing arrays to empty', () => {
    const result = parseMetricsBatch(
      batch({
        slow: [{ sample_time: fastSample(0).sample_time, net_rx_bps: 20000 }],
        devices: [
          {
            sample_time: fastSample(0).sample_time,
            kind: 'disk',
            device: '/',
            used_bytes: 5,
            total_bytes: 10,
          },
          {
            sample_time: fastSample(0).sample_time,
            kind: 'nic',
            device: 'eth0',
            rx_bps: 1,
            tx_bps: 2,
          },
        ],
      }),
      NOW,
    );
    expect(result.ok).toBe(true);
    const only = parseMetricsBatch(
      batch({
        fast: undefined,
        slow: [{ sample_time: fastSample(0).sample_time }],
      }),
      NOW,
    );
    expect(only.ok && only.batch.fast).toEqual([]);
  });

  it('rejects cpu_pct = 120 naming the field', () => {
    const result = parseMetricsBatch(
      batch({ fast: [fastSample(0), fastSample(1, { cpu_pct: 120 })] }),
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('validation_failed');
      expect(result.errors.map((e) => e.path)).toContain('fast[1].cpu_pct');
    }
  });

  it('rejects RAM used greater than RAM total naming the field', () => {
    const result = parseMetricsBatch(
      batch({
        fast: [fastSample(0, { mem_used_bytes: 20_000_000_000 })],
      }),
      NOW,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain(
        'fast[0].mem_used_bytes',
      );
    }
  });

  it('rejects disk used greater than total and negative values', () => {
    const disk = parseMetricsBatch(
      batch({
        fast: [],
        devices: [
          {
            sample_time: fastSample(0).sample_time,
            kind: 'disk',
            device: '/',
            used_bytes: 11,
            total_bytes: 10,
          },
        ],
      }),
      NOW,
    );
    expect(!disk.ok && disk.errors.map((e) => e.path)).toContain(
      'devices[0].used_bytes',
    );
    expect(
      parseMetricsBatch(batch({ fast: [fastSample(0, { cpu_pct: -1 })] }), NOW)
        .ok,
    ).toBe(false);
  });

  it('rejects fields that do not belong to a device kind', () => {
    const result = parseMetricsBatch(
      batch({
        fast: [],
        devices: [
          {
            sample_time: fastSample(0).sample_time,
            kind: 'nic',
            device: 'eth0',
            used_bytes: 1,
          },
        ],
      }),
      NOW,
    );
    expect(result.ok).toBe(false);
  });

  // AC2
  it('keeps unavailable GPU values null, never 0', () => {
    const result = parseMetricsBatch(
      batch({
        fast: [],
        slow: [
          {
            sample_time: fastSample(0).sample_time,
            gpu_util_pct: null,
            gpu_mem_used_bytes: null,
            net_rx_bps: 20000,
          },
        ],
      }),
      NOW,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const sample = result.batch.slow[0]!;
      expect(sample.gpu_util_pct).toBeNull();
      expect(sample.gpu_mem_used_bytes).toBeNull();
      // Omitted fields stay undefined (unavailable): the contract never fills in a 0.
      expect(sample.gpu_temp_c).toBeUndefined();
      expect(sample.gpu_power_w).toBeUndefined();
    }
  });

  // AC3
  it('rejects more than 500 samples with batch_too_large', () => {
    const result = parseMetricsBatch(
      batch({
        fast: Array.from({ length: 501 }, (_, i) => fastSample(i % 50)),
      }),
      NOW,
    );
    expect(!result.ok && result.code).toBe('batch_too_large');
  });

  it('counts the three arrays together, and 500 is accepted', () => {
    const at = fastSample(0).sample_time;
    const nics = (length: number) =>
      Array.from({ length }, () => ({
        sample_time: at,
        kind: 'nic',
        device: 'eth0',
      }));
    const split = (devices: number) =>
      batch({
        fast: Array.from({ length: 200 }, () => fastSample(0)),
        slow: Array.from({ length: 200 }, () => ({ sample_time: at })),
        devices: nics(devices),
      });
    const over = parseMetricsBatch(split(101), NOW);
    expect(!over.ok && over.code).toBe('batch_too_large');
    const exact = parseMetricsBatch(split(100), NOW);
    expect(exact.ok).toBe(true);
  });

  it('rejects an empty batch with empty_batch', () => {
    const result = parseMetricsBatch(batch({ fast: [] }), NOW);
    expect(!result.ok && result.code).toBe('empty_batch');
  });

  it('knows the 1 MiB body limit (the HTTP layer maps it to payload_too_large)', () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(1_048_576);
    expect(isWithinBodyLimit(1_048_576)).toBe(true);
    expect(isWithinBodyLimit(1_048_577)).toBe(false);
  });

  // AC4
  it('has an acknowledgement that carries already_accepted and unchanged counts', () => {
    const first: MetricsAck = {
      batch_id: BATCH_ID,
      already_accepted: false,
      accepted: { fast: 3, slow: 0, devices: 0 },
      duplicate_samples: 0,
      server_time: NOW.toISOString() as MetricsAck['server_time'],
    };
    const repeat = { ...first, already_accepted: true };
    expect(metricsAckSchema.safeParse(first).success).toBe(true);
    const parsed = metricsAckSchema.parse(repeat);
    expect(parsed.already_accepted).toBe(true);
    expect(parsed.accepted).toEqual(first.accepted);
    expect(
      metricsAckSchema.safeParse({ ...first, already_accepted: 'yes' }).success,
    ).toBe(false);
  });

  // AC5
  it('rejects a sample more than 5 minutes in the future', () => {
    const future = new Date(NOW.getTime() + 5 * 60_000 + 1).toISOString();
    const result = parseMetricsBatch(
      batch({
        fast: [fastSample(0), { ...fastSample(1), sample_time: future }],
      }),
      NOW,
    );
    expect(!result.ok && result.code).toBe('sample_in_future');
    expect(!result.ok && result.errors[0]?.path).toBe('fast[1].sample_time');
  });

  it('accepts a sample exactly 5 minutes ahead and rejects one older than 30 days', () => {
    const edge = new Date(NOW.getTime() + 5 * 60_000).toISOString();
    expect(
      parseMetricsBatch(
        batch({ fast: [{ ...fastSample(0), sample_time: edge }] }),
        NOW,
      ).ok,
    ).toBe(true);
    const old = new Date(NOW.getTime() - 30 * 86_400_000 - 1).toISOString();
    const result = parseMetricsBatch(
      batch({ fast: [{ ...fastSample(0), sample_time: old }] }),
      NOW,
    );
    expect(!result.ok && result.code).toBe('sample_too_old');
  });

  it('accepts out-of-order samples', () => {
    const result = parseMetricsBatch(
      batch({ fast: [fastSample(5), fastSample(1), fastSample(3)] }),
      NOW,
    );
    expect(result.ok).toBe(true);
  });

  it('rejects a timestamp without milliseconds or UTC', () => {
    expect(
      parseMetricsBatch(
        batch({
          fast: [{ ...fastSample(0), sample_time: '2026-12-03T10:15:00Z' }],
        }),
        NOW,
      ).ok,
    ).toBe(false);
  });

  // AC6
  it('rejects machine_id, agent_id, command line, environment and secret fields', () => {
    for (const field of [
      'machine_id',
      'agent_id',
      'command_line',
      'environment',
      'credential',
      'token',
    ]) {
      const top = parseMetricsBatch({ ...batch(), [field]: 'x' }, NOW);
      expect(top.ok, `top level ${field}`).toBe(false);
      const sample = parseMetricsBatch(
        batch({ fast: [fastSample(0, { [field]: 'x' })] }),
        NOW,
      );
      expect(sample.ok, `sample ${field}`).toBe(false);
      if (!sample.ok) {
        expect(sample.errors.some((e) => e.code === 'unrecognized_key')).toBe(
          true,
        );
      }
    }
    expect(Object.keys(metricsBatchSchema.shape)).not.toContain('machine_id');
  });

  it('requires a valid batch_id and a valid reported IP', () => {
    expect(parseMetricsBatch(batch({ batch_id: 'nope' }), NOW).ok).toBe(false);
    const ip = parseMetricsBatch(batch({ reported_ip: '127.0.0.1' }), NOW);
    expect(!ip.ok && ip.errors[0]?.code).toBe('ip_loopback');
    expect(parseMetricsBatch(batch({ reported_ip: '::1' }), NOW).ok).toBe(
      false,
    );
  });

  it('rejects an unknown device kind', () => {
    const result = parseMetricsBatch(
      batch({
        fast: [],
        devices: [
          { sample_time: fastSample(0).sample_time, kind: 'cpu', device: 'x' },
        ],
      }),
      NOW,
    );
    expect(!result.ok && result.code).toBe('validation_failed');
    expect(!result.ok && result.errors[0]?.path).toBe('devices[0].kind');
  });

  it('does not echo submitted values in field errors', () => {
    const result = parseMetricsBatch(
      batch({ fast: [fastSample(0, { cpu_pct: 987654.321 })] }),
      NOW,
    );
    expect(JSON.stringify(result)).not.toContain('987654');
  });

  it('throws on an invalid clock instead of accepting every sample', () => {
    expect(() => parseMetricsBatch(batch(), new Date('nope'))).toThrow(
      RangeError,
    );
  });

  it('rejects a non-object body', () => {
    expect(parseMetricsBatch(null, NOW).ok).toBe(false);
    expect(parseMetricsBatch('x', NOW).ok).toBe(false);
  });

  // AC7
  it('infers its types from the schemas (one definition for agent and API)', () => {
    expectTypeOf<MetricsAck['already_accepted']>().toEqualTypeOf<boolean>();
    expect(metricsContract.request).toBe(metricsBatchSchema);
    expect(metricsContract.response).toBe(metricsAckSchema);
  });
});
