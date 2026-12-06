import { describe, expect, it } from 'vitest';
import { assertSyntheticOnly, findUnsafeValues } from './safety.js';

describe('findUnsafeValues', () => {
  it('passes documentation addresses, sim host names and example.test e-mail', () => {
    expect(
      findUnsafeValues({
        hostname: 'sim-linux-001',
        ip: '192.0.2.10',
        note: 'from 198.51.100.4 to 203.0.113.9',
        mail: 'admin@example.test',
        version: '0.0.0-sim',
      }),
    ).toEqual([]);
  });
  it('flags a real-looking address, host name, e-mail and user path, with where it was found', () => {
    const findings = findUnsafeValues({
      machines: [{ hostname: 'alice-laptop', ip: '10.1.2.3' }],
      mail: 'someone@company.com',
      path1: '/home/alice/.ssh',
      path2: 'C:\\Users\\Bob\\Desktop',
    });
    const text = findings.join('\n');
    expect(text).toContain('$.machines[0].hostname');
    expect(text).toContain('10.1.2.3');
    expect(text).toContain('$.mail');
    expect(text).toContain('$.path1');
    expect(text).toContain('$.path2');
  });
  it('only a host name key is held to the sim-* pattern, and numbers and nulls are ignored', () => {
    expect(
      findUnsafeValues({ name: 'anything', n: 3, x: null, y: undefined }),
    ).toEqual([]);
  });
});

describe('assertSyntheticOnly', () => {
  it('throws listing every finding and returns for clean data', () => {
    expect(() => assertSyntheticOnly({ ip: '8.8.8.8' })).toThrow(/8\.8\.8\.8/);
    expect(() => assertSyntheticOnly({ ip: '192.0.2.1' })).not.toThrow();
  });
});
