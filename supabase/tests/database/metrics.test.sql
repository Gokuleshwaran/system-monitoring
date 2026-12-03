-- SMD-14 (E2-5): tests for batch tracking and partitioned sample storage.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(45);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional). Test dates are far from the seeded partitions.
-- ---------------------------------------------------------------------------------------------
insert into app.machines (ip_address, os_family) values ('10.3.0.1', 'linux'), ('10.3.0.2', 'linux');
insert into app.agents (agent_id, credential_hash) values ('00000000-0000-0000-0000-00000000c001', 'dummy-hash');

select is(
  app.create_daily_partitions('metric_samples_fast', date '2027-03-01', date '2027-03-03'),
  3,
  'create_daily_partitions creates one partition per day in the range'
);
select is(
  app.create_daily_partitions('metric_samples_fast', date '2027-03-01', date '2027-03-03'),
  0,
  'create_daily_partitions is idempotent (a second call creates nothing)'
);
select is(app.create_daily_partitions('metric_samples_slow', date '2027-03-01', date '2027-03-03'), 3, 'slow partitions created');
select is(app.create_daily_partitions('metric_device_samples', date '2027-03-01', date '2027-03-03'), 3, 'device partitions created');

-- ---------------------------------------------------------------------------------------------
-- Structure: the three sample tables are range-partitioned by sampled_at; no machine_id anywhere.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_partitioned_table
    where partrelid in ('app.metric_samples_fast'::regclass, 'app.metric_samples_slow'::regclass,
                        'app.metric_device_samples'::regclass)
      and partstrat = 'r'),
  3,
  'all three sample tables are range partitioned'
);
select ok(
  to_regclass('app.metric_samples_fast_p20270301') is not null,
  'partitions follow the metric_samples_fast_pYYYYMMDD naming'
);
select is(
  (select count(*)::int from information_schema.columns
    where table_schema = 'app'
      and table_name ~ '^(metric_|ingest_batches)'
      and column_name in ('machine_id', 'agent_id') and table_name <> 'ingest_batches'),
  0,
  'no machine_id or agent_id column on any metric table'
);
select col_type_is('app', 'metric_samples_fast', 'sampled_at', 'timestamp with time zone', 'sampled_at is timestamptz (UTC)');
select col_type_is('app', 'ingest_batches', 'received_at', 'timestamp with time zone', 'received_at is timestamptz (UTC)');
select col_is_pk('app', 'metric_samples_fast', array['machine_ip', 'sampled_at'], 'fast samples are keyed by (machine_ip, sampled_at)');
select col_is_pk('app', 'metric_samples_slow', array['machine_ip', 'sampled_at'], 'slow samples are keyed by (machine_ip, sampled_at)');
select col_is_pk('app', 'metric_device_samples', array['machine_ip', 'sampled_at', 'kind', 'device'], 'device samples are keyed by (machine_ip, sampled_at, kind, device)');

-- ---------------------------------------------------------------------------------------------
-- AC1: a replayed batch_id is rejected and the row count is unchanged.
-- ---------------------------------------------------------------------------------------------
insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
values ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-00000000c001', '10.3.0.1', 10, 1);
select throws_ok(
  $$insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
    values ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-00000000c001', '10.3.0.1', 10, 1)$$,
  '23505', null, 'AC1: inserting the same batch_id again is a unique violation'
);
select is(
  (select count(*)::int from app.ingest_batches where batch_id = '00000000-0000-0000-0000-00000000d001'),
  1,
  'AC1: the batch row count is unchanged after the duplicate'
);
select lives_ok(
  $$insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
    values ('00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-00000000c001', '10.3.0.1', 10, 1)
    on conflict (batch_id) do nothing$$,
  'AC1: a replay with ON CONFLICT DO NOTHING is harmless'
);
select throws_ok(
  $$insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
    values ('00000000-0000-0000-0000-00000000d002', '00000000-0000-0000-0000-00000000c001', '10.3.0.1', -1, 0)$$,
  '23514', null, 'a negative sample_count is rejected'
);
select throws_ok(
  $$insert into app.ingest_batches (batch_id, agent_id, machine_ip, first_sample_at, last_sample_at, sample_count, process_snapshot_count)
    values ('00000000-0000-0000-0000-00000000d003', '00000000-0000-0000-0000-00000000c001', '10.3.0.1',
            '2027-03-01T10:00:00Z', '2027-03-01T09:00:00Z', 1, 0)$$,
  '23514', null, 'first_sample_at cannot be after last_sample_at'
);
select throws_ok(
  $$insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
    values ('00000000-0000-0000-0000-00000000d004', '00000000-0000-0000-0000-00000000c001', '10.99.99.99', 1, 0)$$,
  '23503', null, 'a batch for an unregistered IP is rejected by the foreign key'
);

-- ---------------------------------------------------------------------------------------------
-- AC2: duplicate (machine_ip, sampled_at) is rejected; replays can use ON CONFLICT DO NOTHING.
-- ---------------------------------------------------------------------------------------------
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct, mem_used_pct)
values ('10.3.0.1', '2027-03-01T10:00:00Z', 12.5, 40);
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
    values ('10.3.0.1', '2027-03-01T10:00:00Z', 99)$$,
  '23505', null, 'AC2: a second sample with the same (ip, sampled_at) is rejected'
);
select lives_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
    values ('10.3.0.1', '2027-03-01T10:00:00Z', 99) on conflict (machine_ip, sampled_at) do nothing$$,
  'AC2: a replayed sample with ON CONFLICT DO NOTHING is accepted without error'
);
select is(
  (select cpu_pct from app.metric_samples_fast where machine_ip = '10.3.0.1' and sampled_at = '2027-03-01T10:00:00Z'),
  12.5::real,
  'AC2: the original value is kept (the replay did not overwrite it)'
);
select lives_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
    values ('10.3.0.2', '2027-03-01T10:00:00Z', 5)$$,
  'the same sample time for a different machine is fine'
);

-- ---------------------------------------------------------------------------------------------
-- AC3: a GPU-less machine stores NULL GPU values, never 0.
-- ---------------------------------------------------------------------------------------------
insert into app.metric_samples_slow (machine_ip, sampled_at, disk_used_pct_max, net_rx_bps)
values ('10.3.0.1', '2027-03-01T10:00:05Z', 61.5, 1200);
select ok(
  (select gpu_util_pct is null and gpu_mem_used_bytes is null and gpu_temp_c is null and gpu_power_w is null
     from app.metric_samples_slow where machine_ip = '10.3.0.1' and sampled_at = '2027-03-01T10:00:05Z'),
  'AC3: GPU columns are stored as NULL when not reported'
);
select is(
  (select count(*)::int from app.metric_samples_slow
    where machine_ip = '10.3.0.1' and gpu_util_pct = 0),
  0,
  'AC3: no zero GPU value was invented'
);
select lives_ok(
  $$insert into app.metric_samples_slow (machine_ip, sampled_at, gpu_util_pct, gpu_mem_used_bytes, gpu_temp_c, gpu_power_w)
    values ('10.3.0.2', '2027-03-01T10:00:05Z', 0, 0, 40, 25)$$,
  'a real GPU reading of 0 % is distinct from NULL and is accepted'
);

-- ---------------------------------------------------------------------------------------------
-- AC4: out-of-range values are rejected by check constraints.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.3.0.1', '2027-03-01T11:00:00Z', 120)$$,
  '23514', null, 'AC4: CPU 120 % is rejected'
);
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, mem_used_pct) values ('10.3.0.1', '2027-03-01T11:00:02Z', 120)$$,
  '23514', null, 'AC4: RAM used above 100 % of RAM total is rejected'
);
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, mem_used_bytes) values ('10.3.0.1', '2027-03-01T11:00:04Z', -1)$$,
  '23514', null, 'negative byte counts are rejected'
);
select throws_ok(
  $$insert into app.metric_samples_slow (machine_ip, sampled_at, gpu_temp_c) values ('10.3.0.1', '2027-03-01T11:00:05Z', 400)$$,
  '23514', null, 'an impossible GPU temperature is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: rows route to the partition of their sample day, and a missing partition fails clearly.
-- ---------------------------------------------------------------------------------------------
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
values ('10.3.0.1', '2027-03-02T00:00:00Z', 1), ('10.3.0.1', '2027-03-02T23:59:58Z', 2), ('10.3.0.1', '2027-03-03T00:00:00Z', 3);
select is(
  (select array_agg(tableoid::regclass::text order by sampled_at)
     from app.metric_samples_fast
    where machine_ip = '10.3.0.1' and sampled_at >= '2027-03-02T00:00:00Z'),
  array['app.metric_samples_fast_p20270302', 'app.metric_samples_fast_p20270302', 'app.metric_samples_fast_p20270303'],
  'AC5: rows land in the partition of their UTC day (the day boundary is midnight UTC)'
);
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.3.0.1', '2030-01-01T00:00:00Z', 1)$$,
  '23514', null, 'AC5: a sample for a day without a partition fails clearly'
);

-- ---------------------------------------------------------------------------------------------
-- AC6: a sample for an IP that is not a machine is rejected by the foreign key.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.99.99.99', '2027-03-01T10:00:00Z', 1)$$,
  '23503', null, 'AC6: a fast sample for an unregistered IP is rejected'
);
select throws_ok(
  $$insert into app.metric_samples_slow (machine_ip, sampled_at, net_rx_bps) values ('10.99.99.99', '2027-03-01T10:00:00Z', 1)$$,
  '23503', null, 'AC6: a slow sample for an unregistered IP is rejected'
);
select throws_ok(
  $$delete from app.machines where ip_address = '10.3.0.1'$$,
  '23503', null, 'a machine that has samples cannot be deleted (RESTRICT)'
);

-- ---------------------------------------------------------------------------------------------
-- AC7: an out-of-order batch (older sample times than the latest) is accepted.
-- ---------------------------------------------------------------------------------------------
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.3.0.2', '2027-03-01T12:00:00Z', 50);
select lives_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
    values ('10.3.0.2', '2027-03-01T11:00:00Z', 30), ('10.3.0.2', '2027-03-01T11:00:02Z', 31)$$,
  'AC7: older samples arriving after newer ones are accepted'
);
select is(
  (select count(*)::int from app.metric_samples_fast where machine_ip = '10.3.0.2' and sampled_at >= '2027-03-01T11:00:00Z'),
  3,
  'AC7: all three samples are stored'
);

-- ---------------------------------------------------------------------------------------------
-- Per-device samples: kind-specific columns.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$insert into app.metric_device_samples (machine_ip, sampled_at, kind, device, used_bytes, total_bytes, read_bps, write_bps)
    values ('10.3.0.1', '2027-03-01T10:00:00Z', 'disk', '/', 100, 1000, 5, 6)$$,
  'a disk row with disk columns is accepted'
);
select throws_ok(
  $$insert into app.metric_device_samples (machine_ip, sampled_at, kind, device, rx_bps)
    values ('10.3.0.1', '2027-03-01T10:00:00Z', 'disk', 'C:', 5)$$,
  '23514', null, 'a NIC column on a disk row is rejected (not applicable)'
);
select throws_ok(
  $$insert into app.metric_device_samples (machine_ip, sampled_at, kind, device, used_bytes, total_bytes)
    values ('10.3.0.1', '2027-03-01T10:00:00Z', 'disk', 'D:', 2000, 1000)$$,
  '23514', null, 'disk used bytes above total bytes are rejected'
);
select throws_ok(
  $$insert into app.metric_device_samples (machine_ip, sampled_at, kind, device) values ('10.3.0.1', '2027-03-01T10:00:00Z', 'cpu', '0')$$,
  '23514', null, 'an unknown device kind is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- The partition helper only touches known partitioned tables and valid ranges.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$select app.create_daily_partitions('machines', date '2027-03-01', date '2027-03-02')$$,
  '22023', null, 'create_daily_partitions refuses a table that is not a known partitioned table'
);
select throws_ok(
  $$select app.create_daily_partitions('metric_samples_fast', date '2027-03-05', date '2027-03-01')$$,
  '22023', null, 'create_daily_partitions refuses an inverted range'
);

-- ---------------------------------------------------------------------------------------------
-- Access: RLS on parents and partitions, and no client role can reach the data.
-- ---------------------------------------------------------------------------------------------
select ok(
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('app.ingest_batches'::regclass, 'app.metric_samples_fast'::regclass,
                  'app.metric_samples_slow'::regclass, 'app.metric_device_samples'::regclass,
                  'app.metric_samples_fast_p20270301'::regclass)),
  'RLS is enabled on every parent table and on partitions created by the helper'
);
select ok(
  not has_table_privilege('anon', 'app.metric_samples_fast', 'select')
    and not has_table_privilege('authenticated', 'app.metric_samples_fast', 'select')
    and not has_table_privilege('authenticated', 'app.metric_samples_fast_p20270301', 'select')
    and not has_table_privilege('authenticated', 'app.ingest_batches', 'select'),
  'anon and authenticated cannot read samples, partitions or batches'
);
select ok(
  not has_function_privilege('authenticated', 'app.create_daily_partitions(text,date,date)', 'execute')
    and not has_function_privilege('anon', 'app.create_daily_partitions(text,date,date)', 'execute'),
  'client roles cannot run the partition helper'
);

select * from finish();
rollback;
