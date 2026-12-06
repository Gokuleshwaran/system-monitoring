import { configOverridesSchema, mockMachineConfig } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import { buildOverrides, FIELDS, valuesFrom } from './config-form';

const empty = Object.fromEntries(FIELDS.map((f) => [f.key, '']));

describe('config form', () => {
  it('reads the limits of the contract', () => {
    const heartbeat = FIELDS.find((f) => f.key === 'intervals_s.heartbeat');
    expect(heartbeat?.min).toBeGreaterThan(0);
    expect(heartbeat?.max).toBeGreaterThan(heartbeat?.min ?? 0);
    for (const f of FIELDS.filter((x) => x.kind === 'number')) {
      expect(f.min).not.toBeNull();
      expect(f.max).not.toBeNull();
    }
  });

  it('turns empty boxes into "use the default" and the result is valid for the API', () => {
    const result = buildOverrides(empty);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(configOverridesSchema.safeParse(result.overrides).success).toBe(
        true,
      );
      expect(result.overrides.top_n).toBeNull();
      expect(result.overrides.network_interface_override).toBeNull();
    }
  });

  it('keeps a valid value', () => {
    const result = buildOverrides({
      ...empty,
      'intervals_s.heartbeat': '10',
      top_n: '10',
      network_interface_override: 'eth1',
    });
    expect(result.ok && result.overrides.intervals_s?.heartbeat).toBe(10);
    expect(result.ok && result.overrides.top_n).toBe(10);
    expect(result.ok && result.overrides.network_interface_override).toBe(
      'eth1',
    );
  });

  it('refuses text, decimals and negative numbers for a number', () => {
    for (const bad of ['abc', '1.5', '-3', '1e3']) {
      const result = buildOverrides({ ...empty, top_n: bad });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors['top_n']).toMatch(/whole number/);
    }
  });

  it('refuses a value below the floor or above the ceiling and names the limits', () => {
    const field = FIELDS.find((f) => f.key === 'intervals_s.cpu_mem');
    if (!field || field.min === null || field.max === null)
      throw new Error('no bounds');
    for (const value of [field.min - 1, field.max + 1]) {
      const result = buildOverrides({
        ...empty,
        'intervals_s.cpu_mem': String(value),
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors['intervals_s.cpu_mem']).toBe(
          `Must be between ${field.min} and ${field.max}.`,
        );
      }
    }
    expect(
      buildOverrides({ ...empty, 'intervals_s.cpu_mem': String(field.min) }).ok,
    ).toBe(true);
    expect(
      buildOverrides({ ...empty, 'intervals_s.cpu_mem': String(field.max) }).ok,
    ).toBe(true);
  });

  it('fills the form from the current overrides', () => {
    const values = valuesFrom(mockMachineConfig.overrides);
    expect(values['top_n']).toBe('30');
    expect(values['intervals_s.cpu_mem']).toBe('');
  });
});
