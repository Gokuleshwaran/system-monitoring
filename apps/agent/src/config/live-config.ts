// The configuration the agent is running right now (E5-8). It starts as the local layers (defaults, file,
// environment) and is replaced by the server's configuration when a heartbeat delivers one. The server value
// has already passed `agentConfigSchema` (floors and ceilings) inside the transport, so a bad value never gets
// here. Collectors read it through `get()` on every cycle, so a change applies without a restart.
import type { AgentConfig } from '@smd/api-contracts';

export type ConfigListener = (
  next: AgentConfig,
  changed: readonly string[],
) => void;

export class LiveConfig {
  private current: AgentConfig;
  private currentVersion = 0;
  private readonly listeners: ConfigListener[] = [];

  constructor(initial: AgentConfig) {
    this.current = initial;
  }

  get(): AgentConfig {
    return this.current;
  }

  /**
   * The server configuration version this agent runs. 0 until a server configuration was applied, and again
   * after every restart, so the first heartbeat always receives the full configuration.
   */
  get version(): number {
    return this.currentVersion;
  }

  subscribe(listener: ConfigListener): void {
    this.listeners.push(listener);
  }

  /** Replaces the configuration. Returns the top-level settings that changed. */
  apply(next: AgentConfig, version: number): string[] {
    const changed = changedSettings(this.current, next);
    this.current = next;
    this.currentVersion = version;
    if (changed.length > 0) {
      for (const listener of this.listeners) listener(next, changed);
    }
    return changed;
  }
}

function changedSettings(a: AgentConfig, b: AgentConfig): string[] {
  const changed: string[] = [];
  for (const key of Object.keys(a.intervals_s) as Array<
    keyof AgentConfig['intervals_s']
  >) {
    if (a.intervals_s[key] !== b.intervals_s[key])
      changed.push(`intervals_s.${key}`);
  }
  if (a.top_n !== b.top_n) changed.push('top_n');
  if (a.queue.max_bytes !== b.queue.max_bytes) changed.push('queue.max_bytes');
  if (a.queue.max_age_hours !== b.queue.max_age_hours)
    changed.push('queue.max_age_hours');
  if (a.network_interface_override !== b.network_interface_override) {
    changed.push('network_interface_override');
  }
  return changed;
}
