// The read-only diagnostics report (E4-4, AC4): agent version, platform, detected address, effective intervals
// and the status of each collector. It reads the host through the same collectors as normal operation and
// writes nothing: no file, no setting, no log file. A test guards the "writes nothing" rule.
import { arch, release, type } from 'node:os';
import type { AgentConfig } from '@smd/api-contracts';
import type { CollectorGroup, CollectorResult } from './collectors/types.js';
import type { HostMetadata } from './collectors/values.js';
import type { Agent } from './lifecycle/agent.js';
import { AGENT_VERSION } from './version.js';

/** The detected primary IPv4, supplied by E4-6. Until then the report says it is not available yet. */
export type PrimaryIpReport =
  | {
      readonly status: 'detected';
      readonly ipv4: string;
      readonly interface: string;
    }
  | { readonly status: 'not_detected'; readonly reason: string };

export interface DiagnosticsInput {
  readonly agent: Agent;
  readonly config: AgentConfig;
  readonly configFileLoaded: boolean;
  readonly primaryIp?: PrimaryIpReport;
  readonly now?: Date;
}

export interface CollectorStatus {
  readonly id: string;
  readonly group: CollectorGroup;
  readonly status: 'ok' | 'unavailable';
  readonly reason?: string;
}

/**
 * What the agent would report as the machine, taken from the same collectors (E10-6). It is how an admin, and the
 * Docker verification in CI, compare the agent's view with the host's: in the Docker agent these must be the host's
 * name, memory, processes and volumes, never the container's.
 */
export interface HostIdentityReport {
  readonly hostname: string | null;
  readonly os_version: string | null;
  readonly cpu_logical_cores: number | null;
  readonly ram_total_bytes: number | null;
  readonly process_count: number | null;
  readonly volumes: readonly string[] | null;
}

export interface DiagnosticsReport {
  readonly generated_at: string;
  readonly agent_version: string;
  readonly platform: {
    readonly adapter: string;
    readonly os: string;
    readonly os_release: string;
    readonly arch: string;
    readonly node_version: string;
  };
  readonly primary_ipv4: PrimaryIpReport;
  readonly host_identity: HostIdentityReport;
  readonly config: {
    readonly file_loaded: boolean;
    readonly intervals_s: AgentConfig['intervals_s'];
    readonly top_n: number;
    readonly queue: AgentConfig['queue'];
    readonly network_interface_override: string | null;
  };
  readonly collectors: readonly CollectorStatus[];
}

function okValue(
  results: Map<string, CollectorResult<unknown>>,
  id: string,
): unknown {
  const result = results.get(id);
  return result?.status === 'ok' ? result.value : undefined;
}

/** The machine as the collectors see it. Anything not available is null, never a made-up value. */
export function hostIdentity(
  platform: string,
  results: Map<string, CollectorResult<unknown>>,
): HostIdentityReport {
  const system = okValue(results, `${platform}.system`) as
    HostMetadata | undefined;
  const processes = okValue(results, `${platform}.processes_inventory`);
  const volumes = okValue(results, `${platform}.volumes`);
  return {
    hostname: system?.hostname ?? null,
    os_version: system?.os_version ?? null,
    cpu_logical_cores: system?.cpu_logical_cores ?? null,
    ram_total_bytes: system?.ram_total_bytes ?? null,
    process_count: Array.isArray(processes) ? processes.length : null,
    volumes: Array.isArray(volumes)
      ? volumes.map((v: { device?: unknown }) => String(v.device))
      : null,
  };
}

/** Runs each collector once and reports its status. Values are not included, only whether it worked. */
export async function buildDiagnostics(
  input: DiagnosticsInput,
): Promise<DiagnosticsReport> {
  const results = await input.agent.runAll();
  const collectors = input.agent.collectors.map(
    (collector): CollectorStatus => {
      const result = results.get(collector.id);
      return result?.status === 'ok'
        ? { id: collector.id, group: collector.group, status: 'ok' }
        : {
            id: collector.id,
            group: collector.group,
            status: 'unavailable',
            reason: result?.status === 'unavailable' ? result.reason : 'error',
          };
    },
  );
  return {
    generated_at: (input.now ?? new Date()).toISOString(),
    agent_version: AGENT_VERSION,
    platform: {
      adapter: input.agent.adapter.platform,
      os: type(),
      os_release: release(),
      arch: arch(),
      node_version: process.versions.node,
    },
    primary_ipv4: input.primaryIp ?? {
      status: 'not_detected',
      reason: 'primary IPv4 detection is not implemented yet',
    },
    host_identity: hostIdentity(input.agent.adapter.platform, results),
    config: {
      file_loaded: input.configFileLoaded,
      intervals_s: input.config.intervals_s,
      top_n: input.config.top_n,
      queue: input.config.queue,
      network_interface_override: input.config.network_interface_override,
    },
    collectors,
  };
}
