// Agent configuration, read and write side (E7-8, contracts S1 to S4). Reads come from the tables and the view
// `effective_agent_config`; writes only through `update_machine_config` and `update_default_config`, which check the
// acting admin again, apply the floors and ceilings (the database constraints are the backstop of the contract's own
// validation), bump the version only on a real change and audit it.
import type { Queryable } from '../db/database.js';

export interface UserRef {
  readonly userId: string;
  readonly displayName: string | null;
}

export interface Intervals {
  readonly cpu_mem: number;
  readonly slow: number;
  readonly device: number;
  readonly batch: number;
  readonly heartbeat: number;
  readonly top_process: number;
  readonly inventory: number;
}

export interface EffectiveConfig {
  readonly intervals_s: Intervals;
  readonly top_n: number;
  readonly queue: {
    readonly max_bytes: number;
    readonly max_age_hours: number;
  };
  readonly network_interface_override: string | null;
}

/** A machine's overrides with every unset value as null. */
export interface Overrides {
  readonly intervals_s: { readonly [K in keyof Intervals]: number | null };
  readonly top_n: number | null;
  readonly queue: {
    readonly max_bytes: number | null;
    readonly max_age_hours: number | null;
  };
  readonly network_interface_override: string | null;
}

export interface MachineConfigRecord {
  readonly machineIp: string;
  readonly overrides: Overrides;
  readonly effective: EffectiveConfig;
  readonly effectiveVersion: number;
  readonly updatedAt: Date | null;
  readonly updatedBy: UserRef | null;
}

export interface DefaultConfigRecord {
  readonly config: EffectiveConfig;
  readonly configVersion: number;
  readonly updatedAt: Date | null;
  readonly updatedBy: UserRef | null;
}

export type ConfigWriteResult = 'updated' | 'unchanged';

const INTERVAL_COLUMNS = `
  cpu_mem_interval_s, slow_interval_s, device_interval_s, batch_interval_s, heartbeat_interval_s,
  top_process_interval_s, inventory_interval_s, top_n, queue_max_bytes::text as queue_max_bytes,
  queue_max_age_hours`;

interface ValuesRaw {
  cpu_mem_interval_s: number | null;
  slow_interval_s: number | null;
  device_interval_s: number | null;
  batch_interval_s: number | null;
  heartbeat_interval_s: number | null;
  top_process_interval_s: number | null;
  inventory_interval_s: number | null;
  top_n: number | null;
  queue_max_bytes: string | null;
  queue_max_age_hours: number | null;
}

const num = (value: number | string | null): number | null =>
  value === null ? null : Number(value);

function overridesFrom(raw: ValuesRaw, iface: string | null): Overrides {
  return {
    intervals_s: {
      cpu_mem: raw.cpu_mem_interval_s,
      slow: raw.slow_interval_s,
      device: raw.device_interval_s,
      batch: raw.batch_interval_s,
      heartbeat: raw.heartbeat_interval_s,
      top_process: raw.top_process_interval_s,
      inventory: raw.inventory_interval_s,
    },
    top_n: raw.top_n,
    queue: {
      max_bytes: num(raw.queue_max_bytes),
      max_age_hours: raw.queue_max_age_hours,
    },
    network_interface_override: iface,
  };
}

function effectiveFrom(raw: ValuesRaw, iface: string | null): EffectiveConfig {
  const o = overridesFrom(raw, iface);
  const need = (value: number | null, name: string): number => {
    if (value === null)
      throw new Error(`effective configuration has no ${name}`);
    return value;
  };
  return {
    intervals_s: {
      cpu_mem: need(o.intervals_s.cpu_mem, 'cpu_mem'),
      slow: need(o.intervals_s.slow, 'slow'),
      device: need(o.intervals_s.device, 'device'),
      batch: need(o.intervals_s.batch, 'batch'),
      heartbeat: need(o.intervals_s.heartbeat, 'heartbeat'),
      top_process: need(o.intervals_s.top_process, 'top_process'),
      inventory: need(o.intervals_s.inventory, 'inventory'),
    },
    top_n: need(o.top_n, 'top_n'),
    queue: {
      max_bytes: need(o.queue.max_bytes, 'queue.max_bytes'),
      max_age_hours: need(o.queue.max_age_hours, 'queue.max_age_hours'),
    },
    network_interface_override: iface,
  };
}

interface UpdaterRaw {
  updated_at: Date | null;
  updated_by: string | null;
  updated_by_name: string | null;
}

const userRef = (raw: UpdaterRaw): UserRef | null =>
  raw.updated_by === null
    ? null
    : { userId: raw.updated_by, displayName: raw.updated_by_name };

export class ConfigRepository {
  constructor(private readonly db: Queryable) {}

  /** S1: the overrides and the effective configuration of one machine, or null for an unknown IP. */
  async getMachineConfig(ip: string): Promise<MachineConfigRecord | null> {
    const effective = await this.db.query<
      ValuesRaw & {
        network_interface_override: string | null;
        effective_version: number;
      }
    >(
      `select ${INTERVAL_COLUMNS}, network_interface_override, effective_version
         from app.effective_agent_config where machine_ip = $1::inet`,
      [ip],
    );
    const eff = effective[0];
    if (eff === undefined) return null;
    const overrides = await this.db.query<
      ValuesRaw & UpdaterRaw & { network_interface_override: string | null }
    >(
      `select ${INTERVAL_COLUMNS}, c.network_interface_override, c.updated_at, c.updated_by,
              p.display_name as updated_by_name
         from app.agent_config c
         left join app.profiles p on p.user_id = c.updated_by
        where c.machine_ip = $1::inet`,
      [ip],
    );
    const own = overrides[0];
    const empty: ValuesRaw = {
      cpu_mem_interval_s: null,
      slow_interval_s: null,
      device_interval_s: null,
      batch_interval_s: null,
      heartbeat_interval_s: null,
      top_process_interval_s: null,
      inventory_interval_s: null,
      top_n: null,
      queue_max_bytes: null,
      queue_max_age_hours: null,
    };
    return {
      machineIp: ip,
      overrides: overridesFrom(
        own ?? empty,
        own?.network_interface_override ?? null,
      ),
      effective: effectiveFrom(eff, eff.network_interface_override),
      effectiveVersion: eff.effective_version,
      updatedAt: own?.updated_at ?? null,
      updatedBy: own === undefined ? null : userRef(own),
    };
  }

  /** S2: replaces all overrides of a machine. `machine_not_found` for an unknown IP. */
  async updateMachineConfig(input: {
    readonly ip: string;
    readonly actor: string;
    readonly overrides: unknown;
    readonly requestId: string;
  }): Promise<ConfigWriteResult | 'machine_not_found'> {
    const rows = await this.db.query<{ result: { outcome: string } }>(
      'select app.update_machine_config($1::inet, $2::uuid, $3::jsonb, $4::text) as result',
      [input.ip, input.actor, JSON.stringify(input.overrides), input.requestId],
    );
    const outcome = rows[0]?.result.outcome;
    if (
      outcome === 'updated' ||
      outcome === 'unchanged' ||
      outcome === 'machine_not_found'
    ) {
      return outcome;
    }
    throw new Error('update_machine_config returned an unknown outcome');
  }

  /** S3: the default configuration. */
  async getDefaults(): Promise<DefaultConfigRecord> {
    const rows = await this.db.query<
      ValuesRaw & UpdaterRaw & { config_version: number }
    >(
      `select ${INTERVAL_COLUMNS}, d.config_version, d.updated_at, d.updated_by,
              p.display_name as updated_by_name
         from app.agent_config_defaults d
         left join app.profiles p on p.user_id = d.updated_by
        where d.singleton`,
    );
    const row = rows[0];
    if (row === undefined)
      throw new Error('the default configuration row is missing');
    return {
      config: effectiveFrom(row, null),
      configVersion: row.config_version,
      updatedAt: row.updated_at,
      updatedBy: userRef(row),
    };
  }

  /** S4: replaces the default configuration. */
  async updateDefaults(input: {
    readonly actor: string;
    readonly config: unknown;
    readonly requestId: string;
  }): Promise<ConfigWriteResult> {
    const rows = await this.db.query<{ result: { outcome: string } }>(
      'select app.update_default_config($1::uuid, $2::jsonb, $3::text) as result',
      [input.actor, JSON.stringify(input.config), input.requestId],
    );
    const outcome = rows[0]?.result.outcome;
    if (outcome === 'updated' || outcome === 'unchanged') return outcome;
    throw new Error('update_default_config returned an unknown outcome');
  }
}
