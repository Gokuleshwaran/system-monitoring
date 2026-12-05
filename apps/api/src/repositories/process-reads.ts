// D5 and D6 read side (E7-11): the latest top processes of a machine (or the nearest earlier snapshot) and its
// latest full process inventory, paged. Plain selects only. Only executable name, pid, CPU, memory and start time
// exist in the tables, so nothing sensitive can be returned. Bigint columns are cast to float8 in SQL (the driver
// returns bigint as text). Caller text never enters a statement: the sort is chosen from a closed table.
import type { Queryable } from '../db/database.js';

export interface RankedProcess {
  readonly rank: number;
  readonly pid: number;
  readonly name: string;
  readonly cpuPct: number | null;
  readonly memBytes: number | null;
}

export type TopProcessesRead =
  | { readonly kind: 'machine_not_found' }
  | { readonly kind: 'no_data' }
  | {
      readonly kind: 'ok';
      readonly ip: string;
      readonly sampledAt: Date;
      readonly byCpu: readonly RankedProcess[];
      readonly byMemory: readonly RankedProcess[];
    };

export interface InventoryItem {
  readonly pid: number;
  readonly name: string;
  readonly cpuPct: number | null;
  readonly memBytes: number | null;
  readonly startedAt: Date | null;
}

export type InventorySort = 'cpu_pct' | 'mem_bytes' | 'name' | 'pid';

export interface InventoryQuery {
  readonly sort: InventorySort;
  readonly order: 'asc' | 'desc';
  readonly offset: number;
  /** Rows to read (the caller asks for one more than the page to learn whether there is a next page). */
  readonly limit: number;
}

export type InventoryRead =
  | { readonly kind: 'machine_not_found' }
  | { readonly kind: 'no_data' }
  | {
      readonly kind: 'ok';
      readonly ip: string;
      readonly capturedAt: Date;
      /** The capture time exactly as the database prints it (microseconds): the cursor is bound to it. */
      readonly capturedKey: string;
      readonly processCount: number;
      readonly items: readonly InventoryItem[];
    };

interface MachineRaw {
  ip: string;
  newest: Date | null;
}
interface TopRaw {
  pid: number;
  name: string;
  cpu_pct: number | null;
  mem_bytes: number | null;
  cpu_rank: number | null;
  mem_rank: number | null;
}
interface InventoryRaw {
  ip: string;
  captured_at: Date | null;
  captured_key: string | null;
  process_count: number | null;
  pid: number | null;
  name: string | null;
  cpu_pct: number | null;
  mem_bytes: number | null;
  started_at: Date | null;
}

/** The ordering of each sort in terms of a row alias, chosen from this closed table. Nulls sort last. */
const ORDER_BY: Record<
  InventorySort,
  (alias: string, dir: 'asc' | 'desc') => string
> = {
  cpu_pct: (a, dir) => `${a}.cpu_pct ${dir} nulls last`,
  mem_bytes: (a, dir) => `${a}.mem_bytes ${dir} nulls last`,
  name: (a, dir) => `${a}.name collate "C" ${dir}`,
  pid: (a, dir) => `${a}.pid ${dir}`,
};

/** Within one inventory a row is unique by pid and start time, so these make every order total and stable. */
const tieBreak = (a: string): string =>
  `${a}.pid asc, ${a}.started_at asc nulls last, ${a}.name collate "C" asc`;

/**
 * One statement for the head and the page, so the page always belongs to the capture time returned with it (a
 * newer inventory cannot slip in between two statements). A machine without an inventory yields one row with
 * null capture fields; a page past the end yields one row with null process fields. The outer ORDER BY repeats
 * the page order because the order of a lateral subquery is not guaranteed to survive the join.
 */
function inventorySql(sort: InventorySort, dir: 'asc' | 'desc'): string {
  return `
select host(m.ip_address) as ip, c.captured_at, c.process_count,
       to_char(c.captured_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as captured_key,
       p.pid, p.name, p.cpu_pct, p.mem_bytes, p.started_at
  from app.machines m
  left join app.process_inventory_current c on c.machine_ip = m.ip_address
  left join lateral (
    select e.pid, e.name, e.cpu_pct, e.mem_bytes, e.started_at
      from jsonb_to_recordset(c.processes)
           as e(pid int, name text, cpu_pct float8, mem_bytes float8, started_at timestamptz)
     order by ${ORDER_BY[sort]('e', dir)}, ${tieBreak('e')}
     offset $2::int
     limit $3::int) p on true
 where m.ip_address = $1::inet
 order by (p.pid is null), ${ORDER_BY[sort]('p', dir)}, ${tieBreak('p')}`;
}

export class ProcessReadRepository {
  constructor(private readonly db: Queryable) {}

  /** The newest snapshot at or before `at` (default: the newest), as two ranked lists (D5). */
  async top(ip: string, at: Date | null): Promise<TopProcessesRead> {
    const machine = await this.db.query<MachineRaw>(
      `select host(m.ip_address) as ip,
              (select max(s.sampled_at)
                 from app.process_top_snapshots s
                where s.machine_ip = m.ip_address
                  and ($2::timestamptz is null or s.sampled_at <= $2::timestamptz)) as newest
         from app.machines m
        where m.ip_address = $1::inet`,
      [ip, at],
    );
    const head = machine[0];
    if (head === undefined) return { kind: 'machine_not_found' };
    if (head.newest === null) return { kind: 'no_data' };

    // The same bound again inside the statement, so the snapshot read is the one the head query found even if a
    // newer snapshot was written in between, and the time never makes a lossy round trip through a JS Date.
    const rows = await this.db.query<TopRaw>(
      `select s.pid, s.name, s.cpu_pct, s.mem_bytes::float8 as mem_bytes, s.cpu_rank, s.mem_rank
         from app.process_top_snapshots s
        where s.machine_ip = $1::inet
          and s.sampled_at = (select max(x.sampled_at)
                                from app.process_top_snapshots x
                               where x.machine_ip = $1::inet
                                 and ($2::timestamptz is null or x.sampled_at <= $2::timestamptz))`,
      [ip, at],
    );
    const ranked = (rank: 'cpu_rank' | 'mem_rank'): RankedProcess[] =>
      rows
        .flatMap((r) => {
          const value = r[rank];
          return value === null
            ? []
            : [
                {
                  rank: value,
                  pid: r.pid,
                  name: r.name,
                  cpuPct: r.cpu_pct,
                  memBytes: r.mem_bytes,
                },
              ];
        })
        .sort((a, b) => a.rank - b.rank || a.pid - b.pid);
    return {
      kind: 'ok',
      ip: head.ip,
      sampledAt: head.newest,
      byCpu: ranked('cpu_rank'),
      byMemory: ranked('mem_rank'),
    };
  }

  /** One page of the latest inventory in the requested order (D6). */
  async inventory(ip: string, query: InventoryQuery): Promise<InventoryRead> {
    const rows = await this.db.query<InventoryRaw>(
      inventorySql(query.sort, query.order),
      [ip, query.offset, query.limit],
    );
    const first = rows[0];
    if (first === undefined) return { kind: 'machine_not_found' };
    if (
      first.captured_at === null ||
      first.captured_key === null ||
      first.process_count === null
    ) {
      return { kind: 'no_data' };
    }
    return {
      kind: 'ok',
      ip: first.ip,
      capturedAt: first.captured_at,
      capturedKey: first.captured_key,
      processCount: first.process_count,
      items: rows.flatMap((r) =>
        r.pid === null || r.name === null
          ? []
          : [
              {
                pid: r.pid,
                name: r.name,
                cpuPct: r.cpu_pct,
                memBytes: r.mem_bytes,
                startedAt: r.started_at,
              },
            ],
      ),
    };
  }
}
