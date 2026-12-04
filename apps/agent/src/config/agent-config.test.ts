import { DEFAULT_AGENT_CONFIG } from '@smd/api-contracts';
import { describe, expect, it } from 'vitest';
import {
  CONFIG_FILE_ENV,
  loadAgentConfig,
  loadAgentConfigOrExit,
} from './agent-config.js';
import { findCredentialFields } from './credentials.js';
import { resolveInterfaceOverride } from './interface-override.js';

const withFile = (content: string, env: Record<string, string> = {}) =>
  loadAgentConfig({
    env: { [CONFIG_FILE_ENV]: 'agent.json', ...env },
    readFile: () => content,
  });

const errorsOf = (result: ReturnType<typeof loadAgentConfig>): string[] =>
  result.ok ? [] : [...result.errors];

describe('defaults (AC1)', () => {
  it('uses the approved intervals when there is no config file', () => {
    const result = loadAgentConfig({ env: {} });
    expect(result).toMatchObject({ ok: true, fileLoaded: false });
    if (!result.ok) return;
    expect(result.config).toEqual(DEFAULT_AGENT_CONFIG);
    expect(result.config.intervals_s).toMatchObject({
      cpu_mem: 2,
      slow: 5,
      batch: 5,
      heartbeat: 15,
      top_process: 5,
      inventory: 30,
    });
  });

  it('does not read any file unless AGENT_CONFIG_FILE is set', () => {
    const result = loadAgentConfig({
      env: {},
      readFile: () => {
        throw new Error('must not be called');
      },
    });
    expect(result.ok).toBe(true);
  });
});

describe('file and environment layers', () => {
  it('applies the file over the defaults, and the environment over the file', () => {
    const file = JSON.stringify({
      intervals_s: { cpu_mem: 3, slow: 6 },
      top_n: 30,
    });
    const result = withFile(file, { AGENT_INTERVAL_SLOW_S: '10' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.intervals_s.cpu_mem).toBe(3);
    expect(result.config.intervals_s.slow).toBe(10);
    expect(result.config.intervals_s.batch).toBe(5);
    expect(result.config.top_n).toBe(30);
    expect(result.fileLoaded).toBe(true);
  });

  it('treats null in the file as "use the default"', () => {
    const result = withFile(
      JSON.stringify({ top_n: null, intervals_s: { slow: null } }),
    );
    expect(result.ok && result.config).toEqual(DEFAULT_AGENT_CONFIG);
  });

  it('reads the interface override from the environment', () => {
    const result = loadAgentConfig({
      env: { AGENT_NETWORK_INTERFACE: 'eth1' },
    });
    expect(result.ok && result.config.network_interface_override).toBe('eth1');
  });

  it('rejects an environment value that is not a whole number', () => {
    for (const bad of ['2.5', 'abc', '-1', '1e3']) {
      const result = loadAgentConfig({
        env: { AGENT_INTERVAL_CPU_MEM_S: bad },
      });
      expect(errorsOf(result)).toEqual([
        'environment: AGENT_INTERVAL_CPU_MEM_S must be a whole number',
      ]);
    }
  });

  it('rejects a file that is missing, not JSON or too large, without echoing its text', () => {
    const missing = loadAgentConfig({
      env: { [CONFIG_FILE_ENV]: 'nope.json' },
      readFile: () => {
        throw new Error('ENOENT secret-path');
      },
    });
    expect(errorsOf(missing)[0]).toContain('cannot read the file');
    expect(JSON.stringify(missing)).not.toContain('secret-path');
    expect(errorsOf(withFile('{ "x": SECRET_TEXT'))).toEqual([
      'config file: not valid JSON',
    ]);
    expect(errorsOf(withFile(' '.repeat(70_000)))[0]).toContain('too large');
  });
});

describe('floors and ceilings (AC2)', () => {
  it.each([
    ['cpu_mem', 0],
    ['cpu_mem', 31],
    ['slow', 1],
    ['device', 301],
    ['heartbeat', 16],
    ['top_process', 4],
    ['inventory', 9],
  ])('rejects %s = %i and names the setting', (key, value) => {
    const errors = errorsOf(
      withFile(JSON.stringify({ intervals_s: { [key]: value } })),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`intervals_s.${key}`);
    expect(errors[0]).toMatch(/whole number from \d+ to \d+/);
  });

  it('accepts the floor and the ceiling themselves', () => {
    expect(withFile(JSON.stringify({ intervals_s: { cpu_mem: 1 } })).ok).toBe(
      true,
    );
    expect(withFile(JSON.stringify({ intervals_s: { cpu_mem: 30 } })).ok).toBe(
      true,
    );
  });

  it('rejects top_n outside 5 to 50 and a non-integer interval', () => {
    expect(errorsOf(withFile(JSON.stringify({ top_n: 4 })))[0]).toContain(
      '"top_n"',
    );
    expect(errorsOf(withFile(JSON.stringify({ top_n: 51 })))[0]).toContain(
      '"top_n"',
    );
    expect(
      errorsOf(withFile(JSON.stringify({ intervals_s: { slow: 5.5 } })))[0],
    ).toContain('intervals_s.slow');
  });

  it('reports every problem at once and exits non-zero', () => {
    const reported: string[] = [];
    expect(() =>
      loadAgentConfigOrExit(
        {
          env: { [CONFIG_FILE_ENV]: 'a.json', AGENT_TOP_N: '99' },
          readFile: () => JSON.stringify({ intervals_s: { cpu_mem: 0 } }),
        },
        {
          report: (m) => reported.push(m),
          exit: (code): never => {
            throw new Error(`exit:${code}`);
          },
        },
      ),
    ).toThrowError('exit:1');
    expect(reported[0]).toContain('intervals_s.cpu_mem');
    expect(reported[0]).toContain('top_n');
  });
});

describe('unknown keys (AC3)', () => {
  it('rejects an unknown top-level or nested key', () => {
    expect(errorsOf(withFile(JSON.stringify({ colour: 'red' })))).toEqual([
      'config file: unknown setting "colour"',
    ]);
    expect(
      errorsOf(withFile(JSON.stringify({ intervals_s: { fast: 1 } }))),
    ).toEqual(['config file: unknown setting "intervals_s.fast"']);
  });

  it('rejects an identity field such as machine_id', () => {
    expect(
      errorsOf(withFile(JSON.stringify({ machine_id: 'x' })))[0],
    ).toContain('machine_id');
  });
});

describe('credentials in the file (AC4)', () => {
  const SECRET = 'fixture_not_a_real_secret_12345';

  it.each([
    'enrollment_token',
    'credential',
    'apiKey',
    'Authorization',
    'password',
  ])('refuses a %s field without printing its value', (key) => {
    const result = withFile(JSON.stringify({ [key]: SECRET }));
    expect(result.ok).toBe(false);
    expect(errorsOf(result)[0]).toContain(`"${key}"`);
    expect(errorsOf(result)[0]).toContain(
      'credentials are not read from the config file',
    );
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('refuses a nested credential and a secret-shaped value under an innocent key', () => {
    expect(
      errorsOf(withFile(JSON.stringify({ queue: { api_key: SECRET } })))[0],
    ).toContain('"queue.api_key"');
    const shaped = withFile(
      JSON.stringify({ network_interface_override: 'Bearer abcdef123456' }),
    );
    expect(errorsOf(shaped)[0]).toContain('"network_interface_override"');
    expect(JSON.stringify(shaped)).not.toContain('abcdef123456');
  });

  it('the detector returns paths only and ignores harmless fields', () => {
    expect(
      findCredentialFields({ top_n: 20, intervals_s: { slow: 5 } }),
    ).toEqual([]);
    expect(findCredentialFields({ a: [{ secret: 'x' }] })).toEqual([
      'a[0].secret',
    ]);
  });
});

describe('interface override (AC5)', () => {
  const interfaces = {
    eth0: [{ family: 'IPv4', internal: false }],
    lo: [{ family: 'IPv4', internal: true }],
    v6only: [{ family: 'IPv6', internal: false }],
  };

  it('keeps an override that exists and has an IPv4 address', () => {
    const warnings: string[] = [];
    expect(
      resolveInterfaceOverride('eth0', interfaces, (m) => warnings.push(m)),
    ).toBe('eth0');
    expect(warnings).toEqual([]);
  });

  it('warns and falls back when the interface does not exist', () => {
    const warnings: string[] = [];
    expect(
      resolveInterfaceOverride('eth9', interfaces, (m) => warnings.push(m)),
    ).toBeNull();
    expect(warnings[0]).toContain('does not exist');
  });

  it('warns and falls back when it has no usable IPv4', () => {
    const warnings: string[] = [];
    for (const name of ['lo', 'v6only']) {
      expect(
        resolveInterfaceOverride(name, interfaces, (m) => warnings.push(m)),
      ).toBeNull();
    }
    expect(warnings).toHaveLength(2);
  });

  it('does nothing when no override is configured', () => {
    const warnings: string[] = [];
    expect(
      resolveInterfaceOverride(null, interfaces, (m) => warnings.push(m)),
    ).toBeNull();
    expect(warnings).toEqual([]);
  });
});
