-- SMD-20 (E2-11): 30-day retention and hourly rollups.
-- Approved shapes: decision L (daily partitions dropped whole, top-process snapshots at 5 s for 24 h
-- then one per minute, inventory history by its configured window) and the 2026-12-02 rollup decision
-- (hourly rollups kept 12 months, no 5-minute rollup).
--
-- Every job is a SQL function with a p_now parameter (default now()) so tests can fake the clock, and
-- every job is idempotent, so a failed run is simply retried on the next schedule.
-- These jobs never touch machines, alerts, recommendations, agents or the audit log (their retention is
-- not part of this story; see .claude/OPEN_DECISIONS.md, section M).
begin;

create extension if not exists pg_cron with schema pg_catalog;

-- ---------------------------------------------------------------------------------------------
-- Hourly rollups. One wide row per machine and UTC hour, only for hours that have raw data
-- (a gap in the data produces no row). sample_count is the number of raw rows (fast + slow) used.
-- ---------------------------------------------------------------------------------------------
create table app.metric_rollups_hourly (
  machine_ip         inet not null references app.machines (ip_address) on delete restrict,
  bucket_start       timestamptz not null,        -- start of the UTC hour
  sample_count       integer not null,
  cpu_avg            real,
  cpu_min            real,
  cpu_max            real,
  cpu_p95            real,
  mem_avg            real,
  mem_min            real,
  mem_max            real,
  gpu_avg            real,                         -- NULL when the machine has no supported GPU
  gpu_min            real,
  gpu_max            real,
  disk_used_pct_max  real,
  disk_read_bps_avg  bigint,
  disk_write_bps_avg bigint,
  net_rx_bps_avg     bigint,
  net_tx_bps_avg     bigint,
  primary key (machine_ip, bucket_start),
  constraint metric_rollups_hourly_hour_aligned
    check (date_trunc('hour', bucket_start at time zone 'UTC') = bucket_start at time zone 'UTC'),
  constraint metric_rollups_hourly_sample_count_positive check (sample_count > 0)
);
create index metric_rollups_hourly_bucket_idx on app.metric_rollups_hourly (bucket_start);
comment on table app.metric_rollups_hourly is
  'Hourly rollups (avg/min/max, CPU p95). Kept 12 months. Serves charts for data older than 30 days.';

-- ---------------------------------------------------------------------------------------------
-- Job log. A failed run is logged here and retried on the next schedule.
-- ---------------------------------------------------------------------------------------------
create table app.maintenance_log (
  id            bigint generated always as identity primary key,
  job           text not null,
  started_at    timestamptz not null default clock_timestamp(),
  finished_at   timestamptz,
  status        text not null,
  rows_affected bigint,                 -- partitions created/dropped or rows written/deleted, per job
  error         text,
  constraint maintenance_log_status_valid check (status in ('ok', 'failed')),
  constraint maintenance_log_failed_has_error check (status <> 'failed' or error is not null)
);
create index maintenance_log_job_started_idx on app.maintenance_log (job, started_at desc);

-- ---------------------------------------------------------------------------------------------
-- Jobs. Each returns a count (see the comment on each).
-- ---------------------------------------------------------------------------------------------

-- Create today's and the next three days' partitions for every partitioned table. Returns partitions created.
create function app.maintain_partitions(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_today date := (p_now at time zone 'UTC')::date;
  v_total bigint := 0;
  v_table text;
begin
  foreach v_table in array array['metric_samples_fast', 'metric_samples_slow', 'metric_device_samples',
                                 'process_top_snapshots', 'process_inventory_history'] loop
    v_total := v_total + app.create_daily_partitions(v_table, v_today, v_today + 3);
  end loop;
  return v_total;
end;
$$;

-- Drop whole daily partitions whose upper bound is older than the retention window: 30 days for raw
-- metrics and top-process snapshots, the configured window for inventory history. Rows older than the
-- inventory window inside a partition that stays are deleted too. Returns partitions dropped.
create function app.drop_expired_partitions(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_window interval := make_interval(hours => (select s.inventory_history_hours from app.retention_settings as s));
  v_part   record;
  v_cutoff timestamptz;
  v_total  bigint := 0;
begin
  for v_part in
    select c.relname as part,
           p.relname as parent,
           ((to_date(substring(c.relname from '_p([0-9]{8})$'), 'YYYYMMDD') + 1)::timestamp at time zone 'UTC') as upper_bound
    from pg_inherits as i
    join pg_class as c on c.oid = i.inhrelid
    join pg_class as p on p.oid = i.inhparent
    where c.relnamespace = 'app'::regnamespace
      and p.relnamespace = 'app'::regnamespace
      and p.relname in ('metric_samples_fast', 'metric_samples_slow', 'metric_device_samples',
                        'process_top_snapshots', 'process_inventory_history')
      and c.relname ~ '_p[0-9]{8}$'
  loop
    v_cutoff := p_now - (case when v_part.parent = 'process_inventory_history' then v_window else interval '30 days' end);
    if v_part.upper_bound <= v_cutoff then
      execute format('drop table app.%I', v_part.part);
      v_total := v_total + 1;
    end if;
  end loop;

  delete from app.process_inventory_history where captured_at < p_now - v_window;

  return v_total;
end;
$$;

-- After 24 hours keep one snapshot per machine and minute (the first one) in the window
-- [p_now - 48 h, p_now - 24 h). Returns rows deleted.
create function app.thin_top_snapshots(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_from timestamptz := p_now - interval '48 hours';
  v_to   timestamptz := p_now - interval '24 hours';
  v_rows bigint;
begin
  with snapshots as (
    select distinct machine_ip, sampled_at
    from app.process_top_snapshots
    where sampled_at >= v_from and sampled_at < v_to
  ),
  extra as (
    select machine_ip, sampled_at
    from (
      select machine_ip, sampled_at,
             min(sampled_at) over (partition by machine_ip, date_trunc('minute', sampled_at at time zone 'UTC')) as keep_at
      from snapshots
    ) as s
    where sampled_at <> keep_at
  ),
  gone as (
    delete from app.process_top_snapshots as t
    using extra as e
    where t.machine_ip = e.machine_ip
      and t.sampled_at = e.sampled_at
      and t.sampled_at >= v_from and t.sampled_at < v_to
    returning 1
  )
  select count(*) into v_rows from gone;
  return v_rows;
end;
$$;

-- Upsert the rollup of every completed UTC hour in the last p_hours_back hours (default 3, so a missed
-- run is made up). The current hour is never rolled up. Returns rollup rows written.
create function app.rollup_hourly(p_now timestamptz default now(), p_hours_back integer default 3)
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_to   timestamptz := date_trunc('hour', p_now at time zone 'UTC') at time zone 'UTC';
  v_from timestamptz;
  v_rows bigint;
begin
  if p_hours_back is null or p_hours_back < 1 or p_hours_back > 48 then
    raise exception 'p_hours_back must be between 1 and 48, got %', p_hours_back
      using errcode = 'invalid_parameter_value';
  end if;
  v_from := v_to - make_interval(hours => p_hours_back);

  with f as (
    select machine_ip,
           date_trunc('hour', sampled_at at time zone 'UTC') at time zone 'UTC' as bucket,
           count(*) as n,
           avg(cpu_pct) as cpu_avg, min(cpu_pct) as cpu_min, max(cpu_pct) as cpu_max,
           percentile_cont(0.95) within group (order by cpu_pct) as cpu_p95,
           avg(mem_used_pct) as mem_avg, min(mem_used_pct) as mem_min, max(mem_used_pct) as mem_max
    from app.metric_samples_fast
    where sampled_at >= v_from and sampled_at < v_to
    group by 1, 2
  ),
  s as (
    select machine_ip,
           date_trunc('hour', sampled_at at time zone 'UTC') at time zone 'UTC' as bucket,
           count(*) as n,
           avg(gpu_util_pct) as gpu_avg, min(gpu_util_pct) as gpu_min, max(gpu_util_pct) as gpu_max,
           max(disk_used_pct_max) as disk_max,
           avg(disk_read_bps) as disk_read, avg(disk_write_bps) as disk_write,
           avg(net_rx_bps) as net_rx, avg(net_tx_bps) as net_tx
    from app.metric_samples_slow
    where sampled_at >= v_from and sampled_at < v_to
    group by 1, 2
  ),
  written as (
    insert into app.metric_rollups_hourly (
      machine_ip, bucket_start, sample_count,
      cpu_avg, cpu_min, cpu_max, cpu_p95, mem_avg, mem_min, mem_max,
      gpu_avg, gpu_min, gpu_max, disk_used_pct_max,
      disk_read_bps_avg, disk_write_bps_avg, net_rx_bps_avg, net_tx_bps_avg)
    select coalesce(f.machine_ip, s.machine_ip), coalesce(f.bucket, s.bucket),
           (coalesce(f.n, 0) + coalesce(s.n, 0))::integer,
           f.cpu_avg, f.cpu_min, f.cpu_max, f.cpu_p95, f.mem_avg, f.mem_min, f.mem_max,
           s.gpu_avg, s.gpu_min, s.gpu_max, s.disk_max,
           round(s.disk_read)::bigint, round(s.disk_write)::bigint, round(s.net_rx)::bigint, round(s.net_tx)::bigint
    from f
    full join s on s.machine_ip = f.machine_ip and s.bucket = f.bucket
    on conflict (machine_ip, bucket_start) do update set
      sample_count = excluded.sample_count,
      cpu_avg = excluded.cpu_avg, cpu_min = excluded.cpu_min, cpu_max = excluded.cpu_max, cpu_p95 = excluded.cpu_p95,
      mem_avg = excluded.mem_avg, mem_min = excluded.mem_min, mem_max = excluded.mem_max,
      gpu_avg = excluded.gpu_avg, gpu_min = excluded.gpu_min, gpu_max = excluded.gpu_max,
      disk_used_pct_max = excluded.disk_used_pct_max,
      disk_read_bps_avg = excluded.disk_read_bps_avg, disk_write_bps_avg = excluded.disk_write_bps_avg,
      net_rx_bps_avg = excluded.net_rx_bps_avg, net_tx_bps_avg = excluded.net_tx_bps_avg
    returning 1
  )
  select count(*) into v_rows from written;
  return v_rows;
end;
$$;

-- Ingest ledger: kept 48 hours (the agent queue holds at most 24 hours). Returns rows deleted.
create function app.purge_ingest_batches(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_rows bigint;
begin
  with gone as (
    delete from app.ingest_batches where received_at < p_now - interval '48 hours' returning 1
  )
  select count(*) into v_rows from gone;
  return v_rows;
end;
$$;

-- Hourly rollups: kept 12 months (approved 2026-12-02). Returns rows deleted.
create function app.purge_old_rollups(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_rows bigint;
begin
  with gone as (
    delete from app.metric_rollups_hourly where bucket_start < p_now - interval '12 months' returning 1
  )
  select count(*) into v_rows from gone;
  return v_rows;
end;
$$;

-- This job log: kept 30 days. Returns rows deleted.
create function app.purge_maintenance_log(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_rows bigint;
begin
  with gone as (
    delete from app.maintenance_log where started_at < p_now - interval '30 days' returning 1
  )
  select count(*) into v_rows from gone;
  return v_rows;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Runner. Runs one job inside an exception block: on success the result is logged; on failure the
-- job's changes are rolled back, the error is logged, and nothing is raised, so the scheduler keeps
-- running and the next run retries (every job is idempotent). Unknown job names are rejected.
-- ---------------------------------------------------------------------------------------------
create function app.run_maintenance_job(p_job text, p_now timestamptz default now())
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_started timestamptz := clock_timestamp();
  v_rows    bigint;
begin
  if p_job not in ('maintain_partitions', 'drop_expired_partitions', 'thin_top_snapshots', 'rollup_hourly',
                   'purge_ingest_batches', 'purge_old_rollups', 'purge_maintenance_log') then
    raise exception 'unknown maintenance job: %', p_job using errcode = 'invalid_parameter_value';
  end if;

  begin
    execute format('select app.%I($1)', p_job) into v_rows using p_now;
    insert into app.maintenance_log (job, started_at, finished_at, status, rows_affected)
    values (p_job, v_started, clock_timestamp(), 'ok', v_rows);
  exception when others then
    insert into app.maintenance_log (job, started_at, finished_at, status, error)
    values (p_job, v_started, clock_timestamp(), 'failed', left(sqlerrm, 1000));
  end;
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- Privileges: these functions delete data, so only the owner (pg_cron runs as the owner) may run them.
-- ---------------------------------------------------------------------------------------------
revoke all on function
  app.maintain_partitions(timestamptz), app.drop_expired_partitions(timestamptz),
  app.thin_top_snapshots(timestamptz), app.rollup_hourly(timestamptz, integer),
  app.purge_ingest_batches(timestamptz), app.purge_old_rollups(timestamptz),
  app.purge_maintenance_log(timestamptz), app.run_maintenance_job(text, timestamptz)
  from public, anon, authenticated;

-- RLS: rollups are monitoring data (members read); the job log is admin-only.
alter table app.metric_rollups_hourly enable row level security;
alter table app.maintenance_log enable row level security;
revoke all on app.metric_rollups_hourly, app.maintenance_log from public, anon, authenticated;
grant select on app.metric_rollups_hourly, app.maintenance_log to authenticated;
create policy metric_rollups_hourly_member_read on app.metric_rollups_hourly
  for select to authenticated using (app.is_member());
create policy maintenance_log_admin_read on app.maintenance_log
  for select to authenticated using (app.is_admin());

-- ---------------------------------------------------------------------------------------------
-- Schedule (pg_cron, UTC). Re-running this migration's schedule calls simply updates the jobs.
-- ---------------------------------------------------------------------------------------------
select cron.schedule('smd-maintain-partitions',      '5 0 * * *',  $$select app.run_maintenance_job('maintain_partitions')$$);
select cron.schedule('smd-drop-expired-partitions',  '20 0 * * *', $$select app.run_maintenance_job('drop_expired_partitions')$$);
select cron.schedule('smd-thin-top-snapshots',       '25 * * * *', $$select app.run_maintenance_job('thin_top_snapshots')$$);
select cron.schedule('smd-rollup-hourly',            '5 * * * *',  $$select app.run_maintenance_job('rollup_hourly')$$);
select cron.schedule('smd-purge-ingest-batches',     '35 * * * *', $$select app.run_maintenance_job('purge_ingest_batches')$$);
select cron.schedule('smd-purge-old-rollups',        '40 0 * * *', $$select app.run_maintenance_job('purge_old_rollups')$$);
select cron.schedule('smd-purge-maintenance-log',    '45 0 * * *', $$select app.run_maintenance_job('purge_maintenance_log')$$);

-- A fresh database starts with today's and the next days' partitions, so the first insert never fails.
select app.maintain_partitions();

commit;
