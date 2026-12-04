// Primary IPv4 detection (E4-6). The agent reports one address: the first usable IPv4 of the interface that
// carries the default route, or of the admin-chosen interface. Release 1 is IPv4 only and the address is a
// claim; the API decides whether this agent may hold it (CLAUDE.md section 4). Nothing here creates any
// other machine identity: hostname, MAC address and machine GUID are never read.
import { parseMachineIp } from '@smd/validation';
import type { InterfaceAddress } from '../config/interface-override.js';
import type { Logger } from '../logging/types.js';

/** `os.networkInterfaces()` as far as this module needs it. */
export type InterfaceAddresses = Readonly<
  Record<
    string,
    readonly (InterfaceAddress & { readonly address: string })[] | undefined
  >
>;

export type PrimaryIp =
  | { readonly ok: true; readonly ipv4: string; readonly interface: string }
  | { readonly ok: false; readonly reason: string };

const RTF_UP = 0x1;

/**
 * The interface of the default route in `/proc/net/route`: destination and mask all zero, route up, and the
 * lowest metric when there are several. `null` when there is none or the table is unreadable.
 */
export function parseLinuxDefaultRoute(text: string): string | null {
  let best: { name: string; metric: number } | null = null;
  for (const line of text.split('\n').slice(1)) {
    const columns = line.trim().split(/\s+/);
    const [name, destination, , flags, , , metric, mask] = columns;
    if (!name || destination !== '00000000' || mask !== '00000000') continue;
    const flagBits = Number.parseInt(flags ?? '', 16);
    const metricValue = Number.parseInt(metric ?? '', 10);
    if (!Number.isFinite(flagBits) || !Number.isFinite(metricValue)) continue;
    if ((flagBits & RTF_UP) === 0) continue;
    if (best === null || metricValue < best.metric) {
      best = { name, metric: metricValue };
    }
  }
  return best?.name ?? null;
}

/** The PowerShell query for the default routes (fixed text; run by the persistent host). */
export const WINDOWS_DEFAULT_ROUTE_SCRIPT = {
  id: 'default-route',
  body:
    "Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 | ForEach-Object { " +
    '$m = (Get-NetIPInterface -InterfaceIndex $_.InterfaceIndex -AddressFamily IPv4).InterfaceMetric; ' +
    '@{ InterfaceAlias = $_.InterfaceAlias; RouteMetric = $_.RouteMetric; InterfaceMetric = $m } }',
} as const;

/** The default-route interface from the Windows query result (one object or a list); lowest total metric. */
export function parseWindowsDefaultRoute(json: unknown): string | null {
  const rows = Array.isArray(json) ? json : json === null ? [] : [json];
  let best: { name: string; metric: number } | null = null;
  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue;
    const { InterfaceAlias, RouteMetric, InterfaceMetric } = row as Record<
      string,
      unknown
    >;
    if (typeof InterfaceAlias !== 'string' || InterfaceAlias === '') continue;
    const metric =
      (typeof RouteMetric === 'number' ? RouteMetric : 0) +
      (typeof InterfaceMetric === 'number' ? InterfaceMetric : 0);
    if (best === null || metric < best.metric) {
      best = { name: InterfaceAlias, metric };
    }
  }
  return best?.name ?? null;
}

/** The first non-loopback, valid machine IPv4 of one interface (validated by the shared utility). */
export function pickIpv4(
  interfaceName: string,
  interfaces: InterfaceAddresses,
): string | null {
  for (const address of interfaces[interfaceName] ?? []) {
    if (address.family !== 'IPv4' && address.family !== 4) continue;
    if (address.internal) continue;
    const parsed = parseMachineIp(address.address);
    if (parsed.ok) return parsed.ip;
  }
  return null;
}

export interface PrimaryIpSources {
  /** The name of the interface that carries the default route, or null when there is none. */
  readonly defaultRouteInterface: () => Promise<string | null>;
  readonly interfaces: () => InterfaceAddresses;
  /** A validated admin override (see `resolveInterfaceOverride`), or null. */
  readonly overrideInterface?: string | null;
}

export async function detectPrimaryIp(
  sources: PrimaryIpSources,
): Promise<PrimaryIp> {
  let name = sources.overrideInterface ?? null;
  if (name === null) {
    try {
      name = await sources.defaultRouteInterface();
    } catch {
      return { ok: false, reason: 'default route could not be read' };
    }
    if (name === null) return { ok: false, reason: 'no default route' };
  }
  let ipv4: string | null;
  try {
    ipv4 = pickIpv4(name, sources.interfaces());
  } catch {
    return { ok: false, reason: 'interface addresses could not be read' };
  }
  if (ipv4 === null) {
    return { ok: false, reason: 'the interface has no usable IPv4 address' };
  }
  return { ok: true, ipv4, interface: name };
}

export interface IpChange {
  readonly previous: string;
  readonly current: string;
}

/**
 * Re-detects the address on demand (the heartbeat calls `check`) and raises one event per change. The agent
 * never edits its own record: a changed address makes the API create a new machine record and re-associate
 * the agent (audited server-side, E6). A failed detection keeps the last known address.
 */
export class PrimaryIpWatcher {
  private current: string | null = null;

  constructor(
    private readonly sources: PrimaryIpSources,
    private readonly logger: Logger,
    private readonly onChange: (change: IpChange) => void = () => undefined,
  ) {}

  get ipv4(): string | null {
    return this.current;
  }

  async check(): Promise<PrimaryIp> {
    const result = await detectPrimaryIp(this.sources);
    if (!result.ok) {
      this.logger.log('warn', 'network', 'Primary IPv4 not detected', {
        reason: result.reason,
      });
      return result;
    }
    if (this.current !== null && this.current !== result.ipv4) {
      this.logger.log('warn', 'network', 'Primary IPv4 changed', {
        previous: this.current,
        current: result.ipv4,
        interface: result.interface,
      });
      const change = { previous: this.current, current: result.ipv4 };
      this.current = result.ipv4;
      this.onChange(change);
    } else {
      this.current = result.ipv4;
    }
    return result;
  }
}
