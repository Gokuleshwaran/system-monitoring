-- SMD-20 (E2-11): tests for retention, partition maintenance and hourly rollups.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back
-- (DDL included, so partitions dropped here come back afterwards). Every job takes a fake "now".
begin;

select plan(86);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional).
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values ('00000000-0000-0000-0000-00000000ba01'), ('00000000-0000-0000-0000-00000000ba02');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-00000000ba01', 'admin'),
  ('00000000-0000-0000-0000-00000000ba02', 'viewer');
insert into app.machines (ip_address, os_family) values ('10.9.0.1', 'linux'), ('10.9.0.2', 'linux'), ('10.9.0.3', 'linux');
insert into app.agents (agent_id, credential_hash) values ('00000000-0000-0000-0000-00000000bb01', 'dummy-hash');

-- ---------------------------------------------------------------------------------------------
-- AC1: partitions older than 30 days are dropped and newer ones remain.
-- ---------------------------------------------------------------------------------------------
select app.create_daily_partitions('metric_samples_fast',  date '2027-06-10', date '2027-06-17');
select app.create_daily_partitions('metric_samples_slow',  date '2027-06-10', date '2027-06-17');
select app.create_daily_partitions('metric_device_samples', date '2027-06-10', date '2027-06-17');
select app.create_daily_partitions('process_top_snapshots', date '2027-06-10', date '2027-06-17');
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values
  ('10.9.0.1', '2027-06-14T10:00:00Z', 1), ('10.9.0.1', '2027-06-15T10:00:00Z', 2);
select ok(to_regclass('app.metric_samples_fast_p20270614') is not null, 'setup: the old partition exists before the job');

-- "now" = 2027-07-15 12:00 UTC, so the cutoff is 2027-06-15 12:00 UTC.
select ok(app.drop_expired_partitions('2027-07-15T12:00:00Z') >= 20, 'AC1: the job reports the partitions it dropped');
select ok(to_regclass('app.metric_samples_fast_p20270610') is null, 'AC1: the 2027-06-10 fast partition is dropped');
select ok(to_regclass('app.metric_samples_fast_p20270614') is null, 'AC1: the 2027-06-14 fast partition (upper bound 06-15 00:00) is dropped');
select ok(to_regclass('app.metric_samples_fast_p20270615') is not null, 'AC1: the 2027-06-15 fast partition (upper bound after the cutoff) remains');
select ok(to_regclass('app.metric_samples_fast_p20270617') is not null, 'AC1: a newer fast partition remains');
select ok(to_regclass('app.metric_samples_slow_p20270614') is null and to_regclass('app.metric_samples_slow_p20270615') is not null, 'AC1: the slow metrics follow the same rule');
select ok(to_regclass('app.metric_device_samples_p20270614') is null and to_regclass('app.metric_device_samples_p20270615') is not null, 'AC1: per-device metrics follow the same rule');
select ok(to_regclass('app.process_top_snapshots_p20270614') is null and to_regclass('app.process_top_snapshots_p20270615') is not null, 'AC1: top-process snapshots are kept 30 days, then dropped');
select is(
  (select count(*)::int from app.metric_samples_fast where machine_ip = '10.9.0.1'),
  1,
  'AC1: the row in a newer partition survived and the old one went with its partition'
);
select is(app.drop_expired_partitions('2027-07-15T12:00:00Z'), 0::bigint, 'AC1: running the job again drops nothing (idempotent)');

-- ---------------------------------------------------------------------------------------------
-- SMD-15 AC3: inventory history keeps only the configured window (default 24 h).
-- ---------------------------------------------------------------------------------------------
select app.create_daily_partitions('process_inventory_history', date '2027-07-13', date '2027-07-15');
insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes) values
  ('10.9.0.1', '2027-07-13T10:00:00Z', 0, '[]'),   -- 50 h old: its partition is dropped
  ('10.9.0.1', '2027-07-14T06:00:00Z', 0, '[]'),   -- 30 h old: older than the window, partition stays
  ('10.9.0.1', '2027-07-15T11:00:00Z', 0, '[]');   -- 1 h old: newer than the window
select is((select inventory_history_hours from app.retention_settings), 24, 'the inventory window defaults to 24 hours');
select ok(app.drop_expired_partitions('2027-07-15T12:00:00Z') >= 1, 'inventory job runs');
select is(
  (select array_agg(captured_at order by captured_at) from app.process_inventory_history where machine_ip = '10.9.0.1'),
  array['2027-07-15T11:00:00Z'::timestamptz],
  'SMD-15 AC3: rows older than 24 hours are removed and the newer row remains'
);
select ok(to_regclass('app.process_inventory_history_p20270713') is null, 'the inventory partition older than the window is dropped');
select ok(to_regclass('app.process_inventory_history_p20270714') is not null, 'the inventory partition that still holds a day inside the window remains');
update app.retention_settings set inventory_history_hours = 48;
insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes) values ('10.9.0.1', '2027-07-14T06:00:00Z', 0, '[]');
select app.drop_expired_partitions('2027-07-15T12:00:00Z');
select is(
  (select count(*)::int from app.process_inventory_history where machine_ip = '10.9.0.1'),
  2,
  'SMD-15 AC3: with a 48 hour window the 30 hour old row is kept (the window is configurable)'
);
update app.retention_settings set inventory_history_hours = 24;

-- ---------------------------------------------------------------------------------------------
-- AC2: tomorrow's partition is created before the first insert of that day.
-- ---------------------------------------------------------------------------------------------
select ok(to_regclass('app.metric_samples_fast_p20270716') is null, 'AC2 setup: tomorrow''s partition does not exist yet');
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.9.0.1', '2027-07-16T00:00:01Z', 1)$$,
  '23514', null, 'AC2 setup: an insert for that day fails without a partition'
);
select is(app.maintain_partitions('2027-07-15T12:00:00Z'), 19::bigint, 'AC2: the job creates today and the next three days for all five tables (one already existed)');
select ok(to_regclass('app.metric_samples_fast_p20270716') is not null, 'AC2: tomorrow''s fast partition exists');
select ok(
  to_regclass('app.metric_samples_slow_p20270716') is not null and to_regclass('app.metric_device_samples_p20270716') is not null
    and to_regclass('app.process_top_snapshots_p20270716') is not null and to_regclass('app.process_inventory_history_p20270716') is not null,
  'AC2: tomorrow''s partitions exist for every partitioned table'
);
select ok(to_regclass('app.metric_samples_fast_p20270718') is not null, 'AC2: partitions are created three days ahead');
select lives_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.9.0.1', '2027-07-16T00:00:01Z', 1)$$,
  'AC2: the first insert of the new day succeeds'
);
select is(app.maintain_partitions('2027-07-15T12:00:00Z'), 0::bigint, 'AC2: running the job again creates nothing (idempotent)');

-- ---------------------------------------------------------------------------------------------
-- AC3: hourly rollups match the raw values.
-- ---------------------------------------------------------------------------------------------
select app.create_daily_partitions('metric_samples_fast', date '2027-07-14', date '2027-07-14');
select app.create_daily_partitions('metric_samples_slow', date '2027-07-14', date '2027-07-14');
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct, mem_used_pct) values
  ('10.9.0.1', '2027-07-14T10:10:00Z', 10, 30),
  ('10.9.0.1', '2027-07-14T10:20:00Z', 20, 50),
  ('10.9.0.1', '2027-07-14T10:50:00Z', 90, null);
insert into app.metric_samples_slow (machine_ip, sampled_at, gpu_util_pct, disk_used_pct_max, disk_read_bps, disk_write_bps, net_rx_bps, net_tx_bps) values
  ('10.9.0.1', '2027-07-14T10:15:00Z', 50, 70, 100, 10, 100, 1000),
  ('10.9.0.1', '2027-07-14T10:45:00Z', 60, 75, 300, 30, 300, 3000);
-- A machine with CPU data only (no GPU, no slow metrics).
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.9.0.2', '2027-07-14T10:30:00Z', 40);
-- A sample in the current (incomplete) hour.
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.9.0.1', '2027-07-14T11:10:00Z', 99);

select is(app.rollup_hourly('2027-07-14T11:30:00Z'), 2::bigint, 'AC3: one rollup row per machine and completed hour (two machines)');
select is(
  (select row(sample_count, cpu_avg, cpu_min, cpu_max)::text from app.metric_rollups_hourly
    where machine_ip = '10.9.0.1' and bucket_start = '2027-07-14T10:00:00Z'),
  '(5,40,10,90)',
  'AC3: sample count, CPU avg, min and max match the raw values'
);
select is(
  (select round(cpu_p95::numeric, 1) from app.metric_rollups_hourly where machine_ip = '10.9.0.1' and bucket_start = '2027-07-14T10:00:00Z'),
  83.0,
  'AC3: the CPU 95th percentile matches the raw values (interpolated between 20 and 90)'
);
select is(
  (select row(mem_avg, mem_min, mem_max)::text from app.metric_rollups_hourly where machine_ip = '10.9.0.1' and bucket_start = '2027-07-14T10:00:00Z'),
  '(40,30,50)',
  'AC3: RAM avg, min and max ignore the sample where RAM was unavailable (NULL)'
);
select is(
  (select row(gpu_avg, gpu_min, gpu_max, disk_used_pct_max)::text from app.metric_rollups_hourly where machine_ip = '10.9.0.1' and bucket_start = '2027-07-14T10:00:00Z'),
  '(55,50,60,75)',
  'AC3: GPU avg, min and max and the fullest disk match the raw values'
);
select is(
  (select row(disk_read_bps_avg, disk_write_bps_avg, net_rx_bps_avg, net_tx_bps_avg)::text from app.metric_rollups_hourly where machine_ip = '10.9.0.1' and bucket_start = '2027-07-14T10:00:00Z'),
  '(200,20,200,2000)',
  'AC3: disk and network averages match the raw values'
);
select is(
  (select row(gpu_avg is null, gpu_min is null, gpu_max is null, disk_used_pct_max is null, net_rx_bps_avg is null)::text
     from app.metric_rollups_hourly where machine_ip = '10.9.0.2' and bucket_start = '2027-07-14T10:00:00Z'),
  '(t,t,t,t,t)',
  'AC3: metrics a machine never reported stay NULL (nothing is fabricated)'
);
select is(
  (select count(*)::int from app.metric_rollups_hourly where bucket_start = '2027-07-14T11:00:00Z'),
  0,
  'AC3: the current, incomplete hour is not rolled up'
);
select is(app.rollup_hourly('2027-07-14T11:30:00Z'), 2::bigint, 'AC3: running the rollup again writes the same rows (an upsert)');
select is(
  (select count(*)::int from app.metric_rollups_hourly where machine_ip = '10.9.0.1'),
  1,
  'AC3: still exactly one rollup row for the machine and hour'
);
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct, mem_used_pct) values ('10.9.0.1', '2027-07-14T10:55:00Z', 0, 40);
select app.rollup_hourly('2027-07-14T11:30:00Z');
select is(
  (select row(sample_count, cpu_avg, cpu_min, cpu_max)::text from app.metric_rollups_hourly
    where machine_ip = '10.9.0.1' and bucket_start = '2027-07-14T10:00:00Z'),
  '(6,30,0,90)',
  'AC3: a late sample is picked up by the next run (the row is updated, not duplicated)'
);
select throws_ok($$select app.rollup_hourly('2027-07-14T11:30:00Z', 0)$$, '22023', null, 'the look-back window must be at least 1 hour');
select throws_ok($$select app.rollup_hourly('2027-07-14T11:30:00Z', 49)$$, '22023', null, 'the look-back window is limited to 48 hours');

-- ---------------------------------------------------------------------------------------------
-- AC4: a gap in the data produces no fabricated rows.
-- ---------------------------------------------------------------------------------------------
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values
  ('10.9.0.3', '2027-07-14T08:30:00Z', 10), ('10.9.0.3', '2027-07-14T10:30:00Z', 30);
select app.rollup_hourly('2027-07-14T11:30:00Z');
select is(
  (select array_agg(bucket_start order by bucket_start) from app.metric_rollups_hourly where machine_ip = '10.9.0.3'),
  array['2027-07-14T08:00:00Z'::timestamptz, '2027-07-14T10:00:00Z'::timestamptz],
  'AC4: only the hours that have data get a rollup row'
);
select is(
  (select count(*)::int from app.metric_rollups_hourly where machine_ip = '10.9.0.3' and bucket_start = '2027-07-14T09:00:00Z'),
  0,
  'AC4: the gap hour (09:00) has no row'
);
select is(
  (select count(*)::int from app.metric_rollups_hourly where machine_ip = '10.9.0.2' and bucket_start <> '2027-07-14T10:00:00Z'),
  0,
  'AC4: a machine with data in one hour only has one rollup row'
);
select throws_ok(
  $$insert into app.metric_rollups_hourly (machine_ip, bucket_start, sample_count) values ('10.9.0.1', '2027-07-14T10:30:00Z', 1)$$,
  '23514', null, 'a rollup bucket must start on the hour'
);
select throws_ok(
  $$insert into app.metric_rollups_hourly (machine_ip, bucket_start, sample_count) values ('10.9.0.1', '2027-07-14T09:00:00Z', 0)$$,
  '23514', null, 'a rollup must be built from at least one sample'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: a failing job is logged and retried on the next run, without losing data or half-applying.
-- ---------------------------------------------------------------------------------------------
create temporary table before_failure on commit drop as
  select (select count(*) from app.metric_samples_fast)::bigint as fast_rows,
         (select count(*) from app.metric_rollups_hourly)::bigint as rollup_rows;
alter table app.process_inventory_history rename to process_inventory_history_hidden;

select lives_ok(
  $$select app.run_maintenance_job('maintain_partitions', '2027-08-15T12:00:00Z')$$,
  'AC5: a failing job does not raise (the scheduler keeps running)'
);
select is(
  (select count(*)::int from app.maintenance_log where job = 'maintain_partitions' and status = 'failed' and error like '%process_inventory_history%'),
  1,
  'AC5: the failure is logged with its error'
);
select ok(
  (select finished_at is not null and rows_affected is null from app.maintenance_log where job = 'maintain_partitions' and status = 'failed'),
  'AC5: the failed run has a finish time and no row count'
);
select ok(
  to_regclass('app.metric_samples_fast_p20270816') is null and to_regclass('app.process_top_snapshots_p20270816') is null,
  'AC5: the failed run left no half-created partitions (it was rolled back)'
);
select is(
  (select row(fast_rows, rollup_rows)::text from before_failure),
  (select row((select count(*) from app.metric_samples_fast), (select count(*) from app.metric_rollups_hourly))::text),
  'AC5: no data was lost by the failed run'
);

alter table app.process_inventory_history_hidden rename to process_inventory_history;
select lives_ok(
  $$select app.run_maintenance_job('maintain_partitions', '2027-08-15T12:00:00Z')$$,
  'AC5: the next scheduled run works once the problem is gone'
);
select is(
  (select count(*)::int from app.maintenance_log where job = 'maintain_partitions' and status = 'ok'),
  1,
  'AC5: the retry is logged as ok'
);
select ok(
  to_regclass('app.metric_samples_fast_p20270816') is not null and to_regclass('app.process_inventory_history_p20270818') is not null,
  'AC5: the retry did the work the failed run could not'
);
select throws_ok($$select app.run_maintenance_job('drop_everything')$$, '22023', null, 'an unknown job name is rejected');
select throws_ok($$select app.run_maintenance_job('rollup_hourly; drop table app.machines')$$, '22023', null, 'a job name cannot smuggle in SQL');
select lives_ok($$select app.run_maintenance_job('purge_maintenance_log', '2027-08-15T12:00:00Z')$$, 'the runner logs ordinary jobs too');
select is(
  (select status from app.maintenance_log where job = 'purge_maintenance_log' order by id desc limit 1),
  'ok', 'a successful ordinary job is logged as ok'
);

-- ---------------------------------------------------------------------------------------------
-- Top-process thinning: 5 s resolution for 24 h, then one snapshot per minute.
-- ---------------------------------------------------------------------------------------------
select app.create_daily_partitions('process_top_snapshots', date '2027-09-13', date '2027-09-15');
insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
select '10.9.0.1', ts::timestamptz, p, 'proc' || p, p
from unnest(array['2027-09-14T00:00:00Z', '2027-09-14T00:00:05Z', '2027-09-14T00:00:10Z',
                  '2027-09-14T00:01:00Z', '2027-09-14T00:01:05Z',
                  '2027-09-15T11:00:00Z', '2027-09-15T11:00:05Z',
                  '2027-09-13T11:00:00Z', '2027-09-13T11:00:05Z']) as ts,
     generate_series(1, 2) as p;
select is(app.thin_top_snapshots('2027-09-15T12:00:00Z'), 6::bigint, 'thinning: three extra snapshots in the 24-48 h window (6 rows) are removed');
select is(
  (select array_agg(distinct sampled_at order by sampled_at) from app.process_top_snapshots
    where machine_ip = '10.9.0.1' and sampled_at >= '2027-09-14T00:00:00Z' and sampled_at < '2027-09-15T00:00:00Z'),
  array['2027-09-14T00:00:00Z'::timestamptz, '2027-09-14T00:01:00Z'::timestamptz],
  'thinning: one snapshot per minute (the first) is kept after 24 hours'
);
select is(
  (select count(*)::int from app.process_top_snapshots where machine_ip = '10.9.0.1' and sampled_at >= '2027-09-15T00:00:00Z'),
  4,
  'thinning: snapshots from the last 24 hours keep 5 s resolution'
);
select is(
  (select count(*)::int from app.process_top_snapshots where machine_ip = '10.9.0.1' and sampled_at < '2027-09-14T00:00:00Z'),
  4,
  'thinning: the window is bounded (older snapshots are left to the 30-day partition drop)'
);
select is(app.thin_top_snapshots('2027-09-15T12:00:00Z'), 0::bigint, 'thinning: running it again removes nothing (idempotent)');

-- ---------------------------------------------------------------------------------------------
-- Other retention: ingest ledger 48 h, rollups 12 months, job log 30 days.
-- ---------------------------------------------------------------------------------------------
insert into app.ingest_batches (batch_id, agent_id, machine_ip, received_at, sample_count, process_snapshot_count) values
  ('00000000-0000-0000-0000-00000000bc01', '00000000-0000-0000-0000-00000000bb01', '10.9.0.1', '2027-10-13T11:00:00Z', 1, 0),
  ('00000000-0000-0000-0000-00000000bc02', '00000000-0000-0000-0000-00000000bb01', '10.9.0.1', '2027-10-14T13:00:00Z', 1, 0);
select ok(app.purge_ingest_batches('2027-10-15T12:00:00Z') >= 1, 'ingest ledger: the purge reports what it removed (the seed batch is old too)');
select is(
  (select count(*)::int from app.ingest_batches where batch_id = '00000000-0000-0000-0000-00000000bc01'),
  0,
  'ingest ledger: the 49 hour old batch is purged'
);
select is(
  (select array_agg(batch_id::text) from app.ingest_batches where batch_id::text like '00000000-0000-0000-0000-00000000bc0%'),
  array['00000000-0000-0000-0000-00000000bc02'],
  'ingest ledger: the 23 hour old batch is kept'
);
insert into app.metric_rollups_hourly (machine_ip, bucket_start, sample_count) values
  ('10.9.0.1', '2026-10-01T00:00:00Z', 1), ('10.9.0.1', '2026-11-01T00:00:00Z', 1);
select is(app.purge_old_rollups('2027-10-15T12:00:00Z'), 1::bigint, 'rollups: the row older than 12 months is purged');
select is(
  (select count(*)::int from app.metric_rollups_hourly where machine_ip = '10.9.0.1' and bucket_start = '2026-11-01T00:00:00Z'),
  1, 'rollups: a row inside the 12 months is kept'
);
insert into app.maintenance_log (job, started_at, status, rows_affected) values
  ('old.job', '2027-09-01T00:00:00Z', 'ok', 0), ('recent.job', '2027-10-10T00:00:00Z', 'ok', 0);
select ok(app.purge_maintenance_log('2027-10-15T12:00:00Z') >= 1, 'job log: the purge reports what it removed (earlier log rows of this test are old too)');
select is((select count(*)::int from app.maintenance_log where job = 'old.job'), 0, 'job log: the entry older than 30 days is purged');
select is((select count(*)::int from app.maintenance_log where job = 'recent.job'), 1, 'job log: a recent entry is kept');

-- ---------------------------------------------------------------------------------------------
-- AC6: retention never deletes machines, alerts, recommendations, agents or the audit log.
-- ---------------------------------------------------------------------------------------------
insert into app.alerts (id, machine_ip, rule_key, severity, status, opened_at, cleared_at, evidence)
  overriding system value
  values (900901, '10.9.0.1', 'cpu_high', 'warning', 'cleared', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z', '{"cpu_pct_avg_5m": 90}');
insert into app.recommendations (machine_ip, alert_id, rule_key, title, evidence, created_at)
  values ('10.9.0.1', 900901, 'cpu_high', 'Old advice', '{"cpu_pct_avg_5m": 90}', '2020-01-01T00:00:00Z');
insert into app.audit_log (occurred_at, actor_type, action, machine_ip) values ('2020-01-01T00:00:00Z', 'system', 'old.event', '10.9.0.1');
create temporary table before_retention on commit drop as
  select (select count(*) from app.machines) as machines,
         (select count(*) from app.alerts) as alerts,
         (select count(*) from app.recommendations) as recommendations,
         (select count(*) from app.audit_log) as audit,
         (select count(*) from app.agents) as agents,
         (select count(*) from app.profiles) as profiles;

select lives_ok(
  $$select app.run_maintenance_job(j, '2030-01-01T00:00:00Z')
      from unnest(array['maintain_partitions', 'drop_expired_partitions', 'thin_top_snapshots', 'rollup_hourly',
                        'purge_ingest_batches', 'purge_old_rollups', 'purge_maintenance_log']) as j$$,
  'AC6: every retention job runs with a clock far in the future'
);
select is(
  (select count(*)::int from app.maintenance_log where status = 'failed' and started_at > now() - interval '1 minute' and job <> 'maintain_partitions'),
  0,
  'AC6: none of the jobs failed'
);
select is(
  (select row(machines, alerts, recommendations, audit, agents, profiles)::text from before_retention),
  (select row((select count(*) from app.machines), (select count(*) from app.alerts), (select count(*) from app.recommendations),
              (select count(*) from app.audit_log), (select count(*) from app.agents), (select count(*) from app.profiles))::text),
  'AC6: machines, alerts, recommendations, the audit log, agents and profiles are untouched'
);
select is((select count(*)::int from app.alerts where id = 900901), 1, 'AC6: a 7-year-old cleared alert is still there');
select is((select count(*)::int from app.audit_log where action = 'old.event'), 1, 'AC6: a 7-year-old audit event is still there');
select is(
  (select count(*)::int from app.metric_samples_fast where machine_ip = '10.9.0.1'),
  0, 'the raw samples, by contrast, were dropped by retention'
);

-- ---------------------------------------------------------------------------------------------
-- Scheduling (pg_cron) and privileges.
-- ---------------------------------------------------------------------------------------------
select is((select count(*)::int from cron.job where jobname like 'smd-%'), 8, 'eight maintenance jobs are scheduled with pg_cron (SMD-20 added seven, SMD-172 the eighth)');
select is(
  (select count(*)::int from cron.job where jobname like 'smd-%' and command like 'select app.run_maintenance_job(%)'),
  8, 'every scheduled job goes through the logging runner'
);
select ok((select current_setting('cron.timezone') in ('GMT', 'UTC')), 'the schedule runs in UTC');
select is(
  (select schedule from cron.job where jobname = 'smd-rollup-hourly'), '5 * * * *', 'the rollup runs at five past every hour'
);
select is(
  (select schedule from cron.job where jobname = 'smd-maintain-partitions'), '5 0 * * *', 'partitions are created daily just after midnight UTC'
);
select ok(
  not exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'app'
       and p.proname in ('maintain_partitions', 'drop_expired_partitions', 'thin_top_snapshots', 'rollup_hourly',
                         'purge_ingest_batches', 'purge_old_rollups', 'purge_maintenance_log', 'purge_closed_alerts', 'run_maintenance_job')
       and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))),
  'no client role can run a maintenance job'
);

-- Access by role: rollups are monitoring data, the job log is admin-only.
insert into app.metric_rollups_hourly (machine_ip, bucket_start, sample_count) values ('10.9.0.1', '2030-01-01T00:00:00Z', 1);
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000ba02","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ba02', true);
set local role authenticated;
select ok((select count(*)::int from app.metric_rollups_hourly) >= 1, 'a viewer can read hourly rollups');
select is((select count(*)::int from app.maintenance_log), 0, 'a viewer cannot read the job log');
select throws_ok($$delete from app.metric_rollups_hourly$$, '42501', null, 'a viewer cannot delete rollups');
reset role;
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000ba01","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ba01', true);
set local role authenticated;
select ok((select count(*)::int from app.maintenance_log) >= 1, 'an admin can read the job log');
select throws_ok($$select app.run_maintenance_job('rollup_hourly')$$, '42501', null, 'even an admin cannot run a maintenance job through a client role');
reset role;
select ok((select relrowsecurity from pg_class where oid = 'app.metric_rollups_hourly'::regclass)
          and (select relrowsecurity from pg_class where oid = 'app.maintenance_log'::regclass), 'RLS is enabled on the rollup table and the job log');

select * from finish();
rollback;
