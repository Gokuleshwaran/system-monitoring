import { enrollRequestSchema } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import { enrollFields, generateMachines } from './machines.js';
import { MAX_SYNTHETIC_IPS } from './network.js';
import { assertSyntheticOnly } from './safety.js';

describe('generateMachines', () => {
  it('is reproducible from the seed and differs for another', () => {
    const a = generateMachines({ count: 20, seed: 7 });
    expect(generateMachines({ count: 20, seed: 7 })).toEqual(a);
    expect(generateMachines({ count: 20, seed: 8 })).not.toEqual(a);
  });
  it('gives each machine its own address and an invented host name', () => {
    const machines = generateMachines({ count: 100, seed: 1 });
    expect(new Set(machines.map((m) => m.ip)).size).toBe(100);
    expect(new Set(machines.map((m) => m.hostname)).size).toBe(100);
    for (const m of machines) {
      expect(m.hostname).toMatch(/^sim-(linux|windows)-\d{3}$/);
      expect(m.cpuModel).toMatch(/^Example CPU/);
    }
  });
  it('honors the Windows and GPU shares at the extremes', () => {
    const none = generateMachines({
      count: 30,
      seed: 3,
      gpuShare: 0,
      windowsShare: 0,
    });
    expect(none.every((m) => m.gpu === null && m.osFamily === 'linux')).toBe(
      true,
    );
    const all = generateMachines({
      count: 30,
      seed: 3,
      gpuShare: 1,
      windowsShare: 1,
    });
    expect(all.every((m) => m.gpu !== null && m.osFamily === 'windows')).toBe(
      true,
    );
    expect(all[0]?.disks[0]?.device).toMatch(/^[CD]:$/);
  });
  it('refuses a count above the number of documentation addresses', () => {
    expect(() =>
      generateMachines({ count: MAX_SYNTHETIC_IPS + 1, seed: 1 }),
    ).toThrow(RangeError);
    expect(() => generateMachines({ count: -1, seed: 1 })).toThrow(RangeError);
    expect(generateMachines({ count: 0, seed: 1 })).toEqual([]);
  });
  it('produces only safe data and a valid A1 enrollment body', () => {
    const machines = generateMachines({ count: 50, seed: 11 });
    assertSyntheticOnly(machines);
    for (const m of machines) {
      const body = { enrollment_token: 'smdt_placeholder', ...enrollFields(m) };
      expect(enrollRequestSchema.safeParse(body).success).toBe(true);
    }
  });
});
