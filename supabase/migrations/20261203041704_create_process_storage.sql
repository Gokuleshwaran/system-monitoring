-- SMD-15 (E2-6): process snapshot storage.
-- Design from the approved data dictionary (decision L): top-N process snapshots as a daily-partitioned
-- time series, the latest full inventory per machine, and a rolling inventory history.
-- Privacy (CLAUDE.md section 8): only pid, executable name, CPU, memory and start time are stored.
-- There is no command line, argument, environment, path or user column, and the inventory JSON is
-- validated so it cannot carry one either.
begin;

-- ---------------------------------------------------------------------------------------------
-- Retention settings (singleton). The inventory history window is configurable; SMD-20's job reads it.
-- ---------------------------------------------------------------------------------------------
create table app.retention_settings (
  singleton                 boolean primary key default true,
  inventory_history_hours   integer not null default 24,
  updated_at                timestamptz not null default now(),
  constraint retention_settings_singleton check (singleton),
  constraint retention_settings_inventory_window_range check (inventory_history_hours between 1 and 168)
);
insert into app.retention_settings default values;
comment on table app.retention_settings is
  'One row of retention knobs. inventory_history_hours is how long process_inventory_history is kept (default 24).';

-- ---------------------------------------------------------------------------------------------
-- Top-N size. Decision 10 approves N = 20 as the default. This function is the single place that
-- answers "what is N for this machine"; SMD-16 redefines it to read per-machine agent configuration.
-- ---------------------------------------------------------------------------------------------
create function app.top_n_for(p_machine_ip inet)
returns integer
language sql
stable
set search_path = ''
as $$
  select 20;
$$;

-- ---------------------------------------------------------------------------------------------
-- A process list is a JSON array of objects holding only pid, name, cpu_pct, mem_bytes, started_at.
-- ---------------------------------------------------------------------------------------------
create function app.process_list_is_valid(p_processes jsonb)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select case
    when jsonb_typeof(p_processes) is distinct from 'array' then false
    else not exists (
      select 1
      from jsonb_array_elements(p_processes) as e
      where jsonb_typeof(e) <> 'object'
         or jsonb_typeof(e -> 'pid') is distinct from 'number'
         or jsonb_typeof(e -> 'name') is distinct from 'string'
         or char_length(e ->> 'name') not between 1 and 255
         or exists (
              select 1 from jsonb_object_keys(e) as k
              where k not in ('pid', 'name', 'cpu_pct', 'mem_bytes', 'started_at'))
    )
  end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Top processes by CPU and by memory per snapshot (a deduplicated union, about 20 rows).
-- Retention shape (approved 2026-12-01): 5 s resolution for 24 h, then one snapshot per minute to 30 days (SMD-20).
-- ---------------------------------------------------------------------------------------------
create table app.process_top_snapshots (
  machine_ip inet not null references app.machines (ip_address) on delete restrict,
  sampled_at timestamptz not null,
  pid        integer not null,
  name       text not null,           -- executable name only, never a command line
  cpu_pct    real,                    -- NULL = unavailable
  mem_bytes  bigint,
  cpu_rank   smallint,                -- NULL = not in the CPU top list
  mem_rank   smallint,                -- NULL = not in the memory top list
  primary key (machine_ip, sampled_at, pid),
  constraint process_top_snapshots_pid_positive check (pid > 0),
  constraint process_top_snapshots_name_length check (char_length(name) between 1 and 255),
  constraint process_top_snapshots_cpu_pct_nonneg check (cpu_pct >= 0),
  constraint process_top_snapshots_mem_bytes_nonneg check (mem_bytes >= 0),
  constraint process_top_snapshots_cpu_rank_positive check (cpu_rank >= 1),
  constraint process_top_snapshots_mem_rank_positive check (mem_rank >= 1),
  constraint process_top_snapshots_has_a_rank check (cpu_rank is not null or mem_rank is not null),
  -- Backstop: the largest N an admin may configure (SMD-16). The trigger below enforces the real N.
  constraint process_top_snapshots_rank_ceiling check (coalesce(cpu_rank, 1) <= 50 and coalesce(mem_rank, 1) <= 50)
) partition by range (sampled_at);

-- A process ranked beyond the machine's top-N is rejected (acceptance criterion: N limit).
create function app.process_top_snapshots_check_rank()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_n integer := app.top_n_for(new.machine_ip);
begin
  if coalesce(new.cpu_rank, 0) > v_n or coalesce(new.mem_rank, 0) > v_n then
    raise exception 'process rank exceeds top_n (%) for %', v_n, new.machine_ip
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger process_top_snapshots_check_rank
  before insert on app.process_top_snapshots
  for each row
  execute function app.process_top_snapshots_check_rank();

-- ---------------------------------------------------------------------------------------------
-- Latest full inventory: exactly one row per machine, replaced on every newer inventory (~30 s).
-- A process is identified by (pid, started_at) because PIDs are reused.
-- ---------------------------------------------------------------------------------------------
create table app.process_inventory_current (
  machine_ip    inet primary key references app.machines (ip_address) on delete restrict,
  captured_at   timestamptz not null,       -- when the agent captured the inventory (agent clock, UTC)
  process_count integer not null,
  processes     jsonb not null,
  constraint process_inventory_current_count_range check (process_count between 0 and 5000),
  constraint process_inventory_current_processes_valid check (app.process_list_is_valid(processes)),
  constraint process_inventory_current_count_matches check (process_count = jsonb_array_length(processes))
);

-- Only a newer inventory replaces the current one, so a late or replayed older inventory never
-- overwrites newer data (the upsert simply leaves the row alone).
create function app.process_inventory_current_keep_newest()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.captured_at <= old.captured_at then
    return null;
  end if;
  return new;
end;
$$;

create trigger process_inventory_current_keep_newest
  before update on app.process_inventory_current
  for each row
  execute function app.process_inventory_current_keep_newest();

-- ---------------------------------------------------------------------------------------------
-- Rolling inventory history (default window 24 h, see retention_settings), daily partitions.
-- ---------------------------------------------------------------------------------------------
create table app.process_inventory_history (
  machine_ip    inet not null references app.machines (ip_address) on delete restrict,
  captured_at   timestamptz not null,
  process_count integer not null,
  processes     jsonb not null,
  primary key (machine_ip, captured_at),
  constraint process_inventory_history_count_range check (process_count between 0 and 5000),
  constraint process_inventory_history_processes_valid check (app.process_list_is_valid(processes)),
  constraint process_inventory_history_count_matches check (process_count = jsonb_array_length(processes))
) partition by range (captured_at);

comment on table app.process_top_snapshots is
  'Top processes by CPU and memory per snapshot. Name, pid, CPU, memory and ranks only; never a command line.';
comment on table app.process_inventory_current is
  'Latest full process inventory per machine (one row). Items hold only pid, name, cpu_pct, mem_bytes, started_at.';
comment on table app.process_inventory_history is
  'Rolling window of process inventories (default 24 h), daily partitions by captured_at (UTC).';

-- RLS is a backstop. No client policy exists yet (policies arrive with SMD-19), so anon and
-- authenticated get no access. The server credential bypasses RLS.
alter table app.retention_settings enable row level security;
alter table app.process_top_snapshots enable row level security;
alter table app.process_inventory_current enable row level security;
alter table app.process_inventory_history enable row level security;
revoke all on app.retention_settings, app.process_top_snapshots, app.process_inventory_current,
  app.process_inventory_history from public, anon, authenticated;
revoke all on function app.top_n_for(inet) from public, anon, authenticated;
revoke all on function app.process_list_is_valid(jsonb) from public, anon, authenticated;
revoke all on function app.process_top_snapshots_check_rank() from public, anon, authenticated;
revoke all on function app.process_inventory_current_keep_newest() from public, anon, authenticated;

commit;
