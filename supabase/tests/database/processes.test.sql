-- SMD-15 (E2-6): tests for process snapshot storage.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(41);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional). Test dates are far from the seeded partitions.
-- ---------------------------------------------------------------------------------------------
insert into app.machines (ip_address, os_family) values ('10.4.0.1', 'linux'), ('10.4.0.2', 'windows');
select is(app.create_daily_partitions('process_top_snapshots', date '2027-04-01', date '2027-04-02'), 2, 'top snapshot partitions created');
select is(app.create_daily_partitions('process_inventory_history', date '2027-04-01', date '2027-04-02'), 2, 'inventory history partitions created');

-- ---------------------------------------------------------------------------------------------
-- AC1: no column for command line, arguments, environment, paths or users.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from information_schema.columns
    where table_schema = 'app'
      and table_name in ('process_top_snapshots', 'process_inventory_current', 'process_inventory_history')
      and column_name ~* '(command|cmd|arg|env|path|cwd|exe|user|owner|session|token|secret)'),
  0,
  'AC1: no column for command line, arguments, environment, path or user'
);
select is(
  (select array_agg(column_name::text order by ordinal_position) from information_schema.columns
    where table_schema = 'app' and table_name = 'process_top_snapshots'),
  array['machine_ip', 'sampled_at', 'pid', 'name', 'cpu_pct', 'mem_bytes', 'cpu_rank', 'mem_rank'],
  'AC1: the top snapshot table holds only pid, name, CPU, memory and ranks'
);
select is(
  app.process_list_is_valid('[{"pid":1,"name":"init","cpu_pct":0.1,"mem_bytes":1000,"started_at":"2027-04-01T00:00:00Z"}]'::jsonb),
  true,
  'AC1: an inventory item with the allowed keys is valid'
);
select is(app.process_list_is_valid('[{"pid":1,"name":"init","cmdline":"/sbin/init --secret=x"}]'::jsonb), false, 'AC1: a command line key is rejected');
select is(app.process_list_is_valid('[{"pid":1,"name":"init","environ":{"A":"b"}}]'::jsonb), false, 'AC1: an environment key is rejected');
select is(app.process_list_is_valid('[{"pid":1,"name":"init","user":"alice"}]'::jsonb), false, 'AC1: a user key is rejected');
select is(app.process_list_is_valid('[{"name":"init"}]'::jsonb), false, 'an item without a pid is rejected');
select is(app.process_list_is_valid('{"pid":1,"name":"init"}'::jsonb), false, 'a JSON object instead of an array is rejected');
select is(app.process_list_is_valid('[]'::jsonb), true, 'an empty inventory is valid');
select throws_ok(
  $$insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 1, '[{"pid":1,"name":"init","cmdline":"x"}]')$$,
  '23514', null, 'AC1: the table rejects an inventory carrying a command line'
);

-- ---------------------------------------------------------------------------------------------
-- AC2: process_inventory_current holds exactly the newest inventory per machine.
-- ---------------------------------------------------------------------------------------------
insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
values ('10.4.0.1', '2027-04-01T10:00:00Z', 1, '[{"pid":1,"name":"first"}]');
insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
values ('10.4.0.1', '2027-04-01T10:00:30Z', 2, '[{"pid":1,"name":"second"},{"pid":2,"name":"second-b"}]')
on conflict (machine_ip) do update
  set captured_at = excluded.captured_at, process_count = excluded.process_count, processes = excluded.processes;
select is(
  (select processes -> 0 ->> 'name' from app.process_inventory_current where machine_ip = '10.4.0.1'),
  'second',
  'AC2: a newer inventory replaces the current one'
);
insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
values ('10.4.0.1', '2027-04-01T09:59:00Z', 1, '[{"pid":1,"name":"stale-replay"}]')
on conflict (machine_ip) do update
  set captured_at = excluded.captured_at, process_count = excluded.process_count, processes = excluded.processes;
select is(
  (select processes -> 0 ->> 'name' from app.process_inventory_current where machine_ip = '10.4.0.1'),
  'second',
  'AC2: an older or replayed inventory does not overwrite the newest'
);
select is(
  (select count(*)::int from app.process_inventory_current where machine_ip = '10.4.0.1'),
  1,
  'AC2: exactly one current row exists for the machine'
);
select throws_ok(
  $$insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
    values ('10.4.0.2', '2027-04-01T10:00:00Z', 5, '[{"pid":1,"name":"a"}]')$$,
  '23514', null, 'process_count must match the number of listed processes'
);
select throws_ok(
  $$insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
    values ('10.4.0.2', '2027-04-01T10:00:00Z', 5001, '[]')$$,
  '23514', null, 'process_count above 5000 is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- History: daily partitions, one row per capture.
-- ---------------------------------------------------------------------------------------------
insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes)
values ('10.4.0.1', '2027-04-01T10:00:00Z', 1, '[{"pid":1,"name":"first"}]'),
       ('10.4.0.1', '2027-04-02T10:00:00Z', 0, '[]');
select is(
  (select array_agg(tableoid::regclass::text order by captured_at) from app.process_inventory_history where machine_ip = '10.4.0.1'),
  array['app.process_inventory_history_p20270401', 'app.process_inventory_history_p20270402'],
  'history rows land in the partition of their UTC day'
);
select throws_ok(
  $$insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 0, '[]')$$,
  '23505', null, 'a second capture with the same (machine_ip, captured_at) is rejected'
);
select throws_ok(
  $$insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes)
    values ('10.4.0.1', '2030-01-01T00:00:00Z', 0, '[]')$$,
  '23514', null, 'a capture for a day without a partition fails clearly'
);
select is((select inventory_history_hours from app.retention_settings), 24, 'AC3 setup: the inventory history window defaults to 24 hours');
select throws_ok(
  $$update app.retention_settings set inventory_history_hours = 0$$,
  '23514', null, 'the inventory history window must be at least 1 hour'
);
select throws_ok(
  $$insert into app.retention_settings (singleton) values (false)$$,
  '23514', null, 'retention_settings can only hold its single row'
);

-- ---------------------------------------------------------------------------------------------
-- AC4: ranks above the top-N (default 20) are rejected.
-- ---------------------------------------------------------------------------------------------
select is(app.top_n_for('10.4.0.1'), 20, 'AC4: the approved top-N is 20');
select lives_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_pct, mem_bytes, cpu_rank, mem_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 100, 'worker', 55.5, 123456, 1, 20)$$,
  'AC4: a process at rank 1 (CPU) and rank 20 (memory) is accepted'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 101, 'too-low-cpu', 21)$$,
  '23514', null, 'AC4: CPU rank 21 is rejected'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, mem_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 102, 'too-low-mem', 21)$$,
  '23514', null, 'AC4: memory rank 21 is rejected'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 103, 'beyond-ceiling', 51)$$,
  '23514', null, 'AC4: a rank above the absolute ceiling of 50 is rejected'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 104, 'unranked')$$,
  '23514', null, 'a snapshot row must carry at least one rank'
);
select is(
  (select count(*)::int from app.process_top_snapshots where machine_ip = '10.4.0.1'),
  1,
  'AC4: only the accepted row was stored'
);

-- ---------------------------------------------------------------------------------------------
-- Top snapshot structure and constraints.
-- ---------------------------------------------------------------------------------------------
select col_is_pk('app', 'process_top_snapshots', array['machine_ip', 'sampled_at', 'pid'], 'top snapshots are keyed by (machine_ip, sampled_at, pid)');
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 0, 'zero-pid', 1)$$,
  '23514', null, 'a pid must be positive'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 105, repeat('x', 256), 1)$$,
  '23514', null, 'a process name longer than 255 characters is rejected'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.4.0.1', '2027-04-01T10:00:00Z', 100, 'worker', 2)$$,
  '23505', null, 'the same pid twice in one snapshot is rejected'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_pct, cpu_rank)
    values ('10.4.0.1', '2027-04-01T10:00:05Z', 106, 'neg', -1, 1)$$,
  '23514', null, 'negative CPU is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: unregistered IPs are rejected by the foreign keys.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.99.99.99', '2027-04-01T10:00:00Z', 1, 'ghost', 1)$$,
  '23503', null, 'AC5: a top snapshot for an unregistered IP is rejected'
);
select throws_ok(
  $$insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
    values ('10.99.99.99', '2027-04-01T10:00:00Z', 0, '[]')$$,
  '23503', null, 'AC5: a current inventory for an unregistered IP is rejected'
);
select throws_ok(
  $$insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes)
    values ('10.99.99.99', '2027-04-01T10:00:00Z', 0, '[]')$$,
  '23503', null, 'AC5: a history row for an unregistered IP is rejected'
);
select throws_ok(
  $$delete from app.machines where ip_address = '10.4.0.1'$$,
  '23503', null, 'a machine with process data cannot be deleted (RESTRICT)'
);

-- ---------------------------------------------------------------------------------------------
-- Access: RLS on, and no client role can reach the data.
-- ---------------------------------------------------------------------------------------------
select ok(
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('app.process_top_snapshots'::regclass, 'app.process_inventory_current'::regclass,
                  'app.process_inventory_history'::regclass, 'app.retention_settings'::regclass,
                  'app.process_top_snapshots_p20270401'::regclass, 'app.process_inventory_history_p20270401'::regclass)),
  'RLS is enabled on every process table and on partitions created by the helper'
);
select ok(
  not has_table_privilege('anon', 'app.process_top_snapshots', 'select')
    and not has_table_privilege('anon', 'app.process_inventory_current', 'select')
    and not has_table_privilege('anon', 'app.retention_settings', 'select')
    and not has_table_privilege('authenticated', 'app.process_inventory_history_p20270401', 'select'),
  'anon reads nothing, and no client role can read a partition directly (row access is in rls.test.sql)'
);

select * from finish();
rollback;
