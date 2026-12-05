// The machine registry, read side (E7-3). The IP is the key; no UUID machine key exists. `host()` returns the
// address without the mask, so the value is the canonical text the rest of the system uses.
import type { Queryable } from '../db/database.js';

export interface MachineRow {
  readonly ip: string;
  readonly hostname: string | null;
  readonly osFamily: 'windows' | 'linux';
  readonly lastHeartbeatAt: Date | null;
  readonly status: 'online' | 'offline' | 'stale';
}

interface Raw {
  ip: string;
  hostname: string | null;
  os_family: 'windows' | 'linux';
  last_heartbeat_at: Date | null;
  status: 'online' | 'offline' | 'stale';
}

export class MachineRepository {
  constructor(private readonly db: Queryable) {}

  /** The machine with this canonical IP, or null. */
  async findByIp(ip: string): Promise<MachineRow | null> {
    const rows = await this.db.query<Raw>(
      `select host(m.ip_address) as ip, m.hostname, m.os_family, m.last_heartbeat_at, s.status
         from app.machines m
         join app.machine_status s on s.ip_address = m.ip_address
        where m.ip_address = $1::inet`,
      [ip],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          ip: row.ip,
          hostname: row.hostname,
          osFamily: row.os_family,
          lastHeartbeatAt: row.last_heartbeat_at,
          status: row.status,
        };
  }
}
