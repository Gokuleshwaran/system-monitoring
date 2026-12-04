import { describe, expect, it } from 'vitest';
import type { LogFields, LogLevel, Logger } from '../logging/types.js';
import { loadFixture, loadJsonFixture } from '../testing/fixtures.js';
import {
  PrimaryIpWatcher,
  detectPrimaryIp,
  parseLinuxDefaultRoute,
  parseWindowsDefaultRoute,
  pickIpv4,
} from './primary-ip.js';
import type { InterfaceAddresses } from './primary-ip.js';
import { createPrimaryIpSources } from './sources.js';

const addr = (
  address: string,
  family: string | number = 'IPv4',
  internal = false,
) => ({ address, family, internal });

const interfaces: InterfaceAddresses = {
  lo: [addr('127.0.0.1', 'IPv4', true)],
  eth0: [addr('fe80::1', 'IPv6'), addr('192.0.2.10')],
  eth1: [addr('198.51.100.20')],
  Ethernet: [addr('192.0.2.30', 4)],
  down: [addr('169.254.1.5')],
  v6only: [addr('2001:db8::1', 'IPv6')],
};

function makeLogger() {
  const entries: { level: LogLevel; message: string; fields?: LogFields }[] =
    [];
  const logger: Logger = {
    log: (level, _c, message, fields) =>
      entries.push({ level, message, fields }),
  };
  return { logger, entries };
}

describe('parseLinuxDefaultRoute', () => {
  it('finds the default-route interface in a real-looking table', () => {
    expect(
      parseLinuxDefaultRoute(loadFixture('linux/proc-net-route.txt')),
    ).toBe('eth0');
  });
  it('prefers the lowest metric and ignores routes that are down', () => {
    const header =
      'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n';
    const table =
      header +
      'eth1\t00000000\t0100C800\t0003\t0\t0\t300\t00000000\n' +
      'wlan0\t00000000\t0100C900\t0003\t0\t0\t50\t00000000\n' +
      'tun0\t00000000\t0100CA00\t0002\t0\t0\t10\t00000000\n';
    expect(parseLinuxDefaultRoute(table)).toBe('wlan0');
  });
  it('returns null with no default route or garbage', () => {
    expect(parseLinuxDefaultRoute('Iface\tDestination\n')).toBeNull();
    expect(parseLinuxDefaultRoute('')).toBeNull();
    expect(parseLinuxDefaultRoute('x y z\nnonsense')).toBeNull();
  });
});

describe('parseWindowsDefaultRoute', () => {
  it('takes the lowest combined metric from a list', () => {
    expect(
      parseWindowsDefaultRoute(loadJsonFixture('windows/net-route.json')),
    ).toBe('Ethernet');
  });
  it('accepts a single object, and null or junk', () => {
    expect(
      parseWindowsDefaultRoute({ InterfaceAlias: 'Wi-Fi', RouteMetric: 0 }),
    ).toBe('Wi-Fi');
    expect(parseWindowsDefaultRoute(null)).toBeNull();
    expect(parseWindowsDefaultRoute([1, 'x', {}])).toBeNull();
  });
});

describe('pickIpv4', () => {
  it('picks the IPv4, skipping IPv6 and loopback', () => {
    expect(pickIpv4('eth0', interfaces)).toBe('192.0.2.10');
    expect(pickIpv4('Ethernet', interfaces)).toBe('192.0.2.30');
  });
  it('returns null for loopback, link-local, IPv6-only and unknown interfaces', () => {
    expect(pickIpv4('lo', interfaces)).toBeNull();
    expect(pickIpv4('down', interfaces)).toBeNull();
    expect(pickIpv4('v6only', interfaces)).toBeNull();
    expect(pickIpv4('nope', interfaces)).toBeNull();
  });
});

describe('detectPrimaryIp', () => {
  const sources = (name: string | null, override: string | null = null) => ({
    defaultRouteInterface: async () => name,
    interfaces: () => interfaces,
    overrideInterface: override,
  });

  it('uses the default-route interface', async () => {
    expect(await detectPrimaryIp(sources('eth0'))).toEqual({
      ok: true,
      ipv4: '192.0.2.10',
      interface: 'eth0',
    });
  });
  it('uses the override instead of the default route', async () => {
    expect(await detectPrimaryIp(sources('eth0', 'eth1'))).toMatchObject({
      ok: true,
      ipv4: '198.51.100.20',
      interface: 'eth1',
    });
  });
  it('reports no default route, a missing address and a failing source', async () => {
    expect(await detectPrimaryIp(sources(null))).toEqual({
      ok: false,
      reason: 'no default route',
    });
    expect(await detectPrimaryIp(sources('v6only'))).toMatchObject({
      ok: false,
    });
    expect(
      await detectPrimaryIp({
        ...sources('eth0'),
        defaultRouteInterface: async () => {
          throw new Error('boom');
        },
      }),
    ).toMatchObject({ ok: false });
  });
});

describe('PrimaryIpWatcher', () => {
  it('raises one event when the address changes and keeps the last one on failure', async () => {
    const { logger, entries } = makeLogger();
    let name: string | null = 'eth0';
    const changes: unknown[] = [];
    const watcher = new PrimaryIpWatcher(
      {
        defaultRouteInterface: async () => name,
        interfaces: () => interfaces,
      },
      logger,
      (change) => changes.push(change),
    );
    await watcher.check();
    expect(watcher.ipv4).toBe('192.0.2.10');
    await watcher.check();
    expect(changes).toEqual([]);

    name = 'eth1';
    await watcher.check();
    expect(changes).toEqual([
      { previous: '192.0.2.10', current: '198.51.100.20' },
    ]);
    await watcher.check();
    expect(changes).toHaveLength(1);
    expect(entries.some((e) => e.message === 'Primary IPv4 changed')).toBe(
      true,
    );

    name = null;
    await watcher.check();
    expect(watcher.ipv4).toBe('198.51.100.20');
  });
});

describe('createPrimaryIpSources', () => {
  it('needs a PowerShell host on Windows and reports its failures', async () => {
    const noHost = createPrimaryIpSources('windows');
    await expect(noHost.defaultRouteInterface()).rejects.toThrow();
    const failing = createPrimaryIpSources('windows', {
      host: {
        run: async () => ({ ok: false, reason: 'permission_denied' }),
      } as never,
    });
    await expect(failing.defaultRouteInterface()).rejects.toThrow(
      'permission_denied',
    );
    const working = createPrimaryIpSources('windows', {
      host: {
        run: async () => ({
          ok: true,
          json: loadJsonFixture('windows/net-route.json'),
        }),
      } as never,
    });
    await expect(working.defaultRouteInterface()).resolves.toBe('Ethernet');
  });
});
