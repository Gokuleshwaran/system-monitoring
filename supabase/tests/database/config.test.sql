-- SMD-16 (E2-7): tests for agent configuration and capability storage.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(50);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional).
-- ---------------------------------------------------------------------------------------------
insert into app.machines (ip_address, os_family) values ('10.5.0.1', 'linux'), ('10.5.0.2', 'linux'), ('10.5.0.3', 'windows');
select app.create_daily_partitions('process_top_snapshots', date '2027-05-01', date '2027-05-01');

-- ---------------------------------------------------------------------------------------------
-- AC1: a new machine gets the approved defaults without any config row.
-- ---------------------------------------------------------------------------------------------
select is(
  (select row(cpu_mem_interval_s, slow_interval_s, device_interval_s, batch_interval_s, heartbeat_interval_s,
              top_process_interval_s, inventory_interval_s, top_n, queue_max_bytes, queue_max_age_hours)::text
     from app.agent_config_defaults),
  '(2,5,30,5,15,5,30,20,104857600,24)',
  'AC1: the defaults are CPU/RAM 2 s, slow 5 s, device 30 s, batch 5 s, heartbeat 15 s, top processes 5 s, inventory 30 s, top-N 20, queue 100 MB / 24 h'
);
select is(
  (select row(cpu_mem_interval_s, slow_interval_s, device_interval_s, batch_interval_s, heartbeat_interval_s,
              top_process_interval_s, inventory_interval_s, top_n)::text
     from app.effective_agent_config where machine_ip = '10.5.0.1'),
  '(2,5,30,5,15,5,30,20)',
  'AC1: a machine with no config row is served the defaults'
);
insert into app.agent_config (machine_ip) values ('10.5.0.1');
select is(
  (select row(cpu_mem_interval_s, slow_interval_s, batch_interval_s, heartbeat_interval_s, top_process_interval_s, inventory_interval_s)::text
     from app.effective_agent_config where machine_ip = '10.5.0.1'),
  '(2,5,5,15,5,30)',
  'AC1: a config row created without values also resolves to the defaults'
);
select is(
  (select count(*)::int from app.agent_config where machine_ip = '10.5.0.1'
     and cpu_mem_interval_s is null and slow_interval_s is null and heartbeat_interval_s is null and top_n is null),
  1,
  'AC1: unset values are stored as NULL (meaning "use the default")'
);
select is((select count(*)::int from app.agent_config_defaults), 1, 'the defaults table holds exactly one row');
select throws_ok(
  $$insert into app.agent_config_defaults (singleton) values (false)$$,
  '23514', null, 'the defaults table can only hold its single row'
);
select col_is_pk('app', 'agent_config', 'machine_ip', 'agent_config is keyed by machine_ip, not by agent');
select hasnt_column('app', 'agent_config', 'agent_id', 'agent_config has no agent_id');

-- ---------------------------------------------------------------------------------------------
-- AC2: floors and ceilings (approved 2026-12-03) are enforced on overrides and on defaults.
-- ---------------------------------------------------------------------------------------------
select throws_ok($$update app.agent_config set cpu_mem_interval_s = 0 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: CPU/RAM interval below its floor (1) is rejected');
select throws_ok($$update app.agent_config set cpu_mem_interval_s = 31 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: CPU/RAM interval above its ceiling (30) is rejected');
select throws_ok($$update app.agent_config set slow_interval_s = 1 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: slow interval below its floor (2) is rejected');
select throws_ok($$update app.agent_config set batch_interval_s = 61 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: batch interval above its ceiling (60) is rejected');
select throws_ok($$update app.agent_config set heartbeat_interval_s = 16 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: a heartbeat slower than 15 s is rejected (offline is 45 s)');
select throws_ok($$update app.agent_config set heartbeat_interval_s = 4 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: heartbeat below its floor (5) is rejected');
select throws_ok($$update app.agent_config set device_interval_s = 9 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: device interval below its floor (10) is rejected');
select throws_ok($$update app.agent_config set inventory_interval_s = 301 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: inventory interval above its ceiling (300) is rejected');
select throws_ok($$update app.agent_config set top_process_interval_s = 4 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: top-process interval below its floor (5) is rejected');
select throws_ok($$update app.agent_config set top_n = 4 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: top-N below its floor (5) is rejected');
select throws_ok($$update app.agent_config set top_n = 51 where machine_ip = '10.5.0.1'$$, '23514', null, 'AC2: top-N above its ceiling (50) is rejected');
select throws_ok($$update app.agent_config set queue_max_bytes = 0 where machine_ip = '10.5.0.1'$$, '23514', null, 'a queue limit must be positive');
select throws_ok($$update app.agent_config set network_interface_override = '' where machine_ip = '10.5.0.1'$$, '23514', null, 'an interface override cannot be empty');
select throws_ok($$update app.agent_config_defaults set heartbeat_interval_s = 20$$, '23514', null, 'AC2: the defaults obey the same limits');
select lives_ok(
  $$update app.agent_config set cpu_mem_interval_s = 1, slow_interval_s = 60, device_interval_s = 300,
       heartbeat_interval_s = 5, top_n = 50 where machine_ip = '10.5.0.1'$$,
  'AC2: values exactly on a floor or ceiling are accepted'
);
select lives_ok(
  $$update app.agent_config set cpu_mem_interval_s = null, slow_interval_s = null, device_interval_s = null,
       heartbeat_interval_s = null, top_n = null where machine_ip = '10.5.0.1'$$,
  'an override can be cleared back to the default'
);

-- ---------------------------------------------------------------------------------------------
-- AC3: GPU capability is explicit; non-NVIDIA is unsupported, never zero.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$insert into app.machine_capabilities (machine_ip) values ('10.5.0.1')$$,
  'a capabilities row can be created with no information'
);
select is(
  (select gpu_status from app.machine_capabilities where machine_ip = '10.5.0.1'),
  'unsupported',
  'AC3: a machine that reports nothing is recorded as unsupported, not supported'
);
select lives_ok(
  $$insert into app.machine_capabilities (machine_ip, gpu_status, gpu_vendor, gpu_count)
    values ('10.5.0.2', 'unsupported', 'AMD', 1)$$,
  'AC3: a non-NVIDIA GPU is recorded as unsupported (vendor kept as metadata)'
);
select throws_ok(
  $$insert into app.machine_capabilities (machine_ip, gpu_status, gpu_vendor, gpu_count)
    values ('10.5.0.3', 'supported', 'AMD', 1)$$,
  '23514', null, 'AC3: a non-NVIDIA GPU cannot be marked supported'
);
select throws_ok(
  $$insert into app.machine_capabilities (machine_ip, gpu_status, gpu_vendor, gpu_count)
    values ('10.5.0.3', 'supported', 'NVIDIA', 0)$$,
  '23514', null, 'AC3: "supported" with zero GPUs is rejected'
);
select throws_ok(
  $$insert into app.machine_capabilities (machine_ip, gpu_status) values ('10.5.0.3', 'supported')$$,
  '23514', null, 'AC3: "supported" without a vendor is rejected'
);
select lives_ok(
  $$insert into app.machine_capabilities (machine_ip, gpu_status, gpu_vendor, gpu_count, gpu_driver_version)
    values ('10.5.0.3', 'supported', 'NVIDIA', 2, '555.42')$$,
  'AC3: an NVIDIA GPU can be supported'
);
select lives_ok(
  $$update app.machine_capabilities set gpu_status = 'permission_denied', gpu_vendor = 'NVIDIA', gpu_count = 2
     where machine_ip = '10.5.0.3'$$,
  'AC3: permission_denied is a distinct state from unsupported'
);
select throws_ok(
  $$update app.machine_capabilities set gpu_status = 'broken' where machine_ip = '10.5.0.3'$$,
  '23514', null, 'an unknown GPU status is rejected'
);
select throws_ok(
  $$update app.machine_capabilities set gpu_count = -1 where machine_ip = '10.5.0.3'$$,
  '23514', null, 'a negative GPU count is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- AC4: a real config change bumps the version (and updated_at) so the agent can detect it.
-- ---------------------------------------------------------------------------------------------
select is((select config_version from app.agent_config where machine_ip = '10.5.0.1'), 3, 'setup: the two successful changes above (boundary values, then clearing them) bumped the version to 3; rejected updates did not');
create temporary table before_change on commit drop as
  select config_version, updated_at from app.agent_config where machine_ip = '10.5.0.1';
select lives_ok(
  $$update app.agent_config set cpu_mem_interval_s = 3 where machine_ip = '10.5.0.1'$$,
  'AC4: an interval can be changed'
);
select is(
  (select config_version from app.agent_config where machine_ip = '10.5.0.1'),
  (select config_version + 1 from before_change),
  'AC4: the config version increased by one'
);
select ok(
  (select c.updated_at > b.updated_at from app.agent_config c, before_change b where c.machine_ip = '10.5.0.1'),
  'AC4: updated_at moved forward'
);
update app.agent_config set cpu_mem_interval_s = 3 where machine_ip = '10.5.0.1';
select is(
  (select config_version from app.agent_config where machine_ip = '10.5.0.1'),
  (select config_version + 1 from before_change),
  'an update that changes nothing does not bump the version'
);
select is(
  (select effective_version from app.effective_agent_config where machine_ip = '10.5.0.1'),
  (select config_version + 1 from before_change),
  'the effective version follows the override version'
);
select lives_ok($$update app.agent_config_defaults set batch_interval_s = 10$$, 'the defaults can be changed');
select is(
  (select effective_version from app.effective_agent_config where machine_ip = '10.5.0.1'),
  (select config_version + 2 from before_change),
  'AC4: changing the defaults also changes every machine''s effective version'
);

-- ---------------------------------------------------------------------------------------------
-- The process rank limit (SMD-15) follows the per-machine top-N.
-- ---------------------------------------------------------------------------------------------
select is(app.top_n_for('10.5.0.2'), 20, 'top-N is the default 20 for a machine with no override');
update app.agent_config set top_n = 7 where machine_ip = '10.5.0.1';
select is(app.top_n_for('10.5.0.1'), 7, 'top-N follows the machine override');
select lives_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.5.0.1', '2027-05-01T10:00:00Z', 1, 'ok', 7)$$,
  'a rank within the machine top-N is accepted'
);
select throws_ok(
  $$insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank)
    values ('10.5.0.1', '2027-05-01T10:00:00Z', 2, 'too-low', 8)$$,
  '23514', null, 'a rank beyond the machine top-N (7) is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- Foreign keys and access.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.agent_config (machine_ip) values ('10.99.99.99')$$,
  '23503', null, 'config for an unregistered IP is rejected'
);
select throws_ok(
  $$insert into app.machine_capabilities (machine_ip) values ('10.99.99.99')$$,
  '23503', null, 'capabilities for an unregistered IP are rejected'
);
select ok(
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('app.agent_config_defaults'::regclass, 'app.agent_config'::regclass, 'app.machine_capabilities'::regclass)),
  'row level security is enabled on the three configuration tables'
);
select ok(
  not has_table_privilege('anon', 'app.agent_config', 'select')
    and not has_table_privilege('authenticated', 'app.agent_config', 'select')
    and not has_table_privilege('authenticated', 'app.agent_config_defaults', 'select')
    and not has_table_privilege('authenticated', 'app.machine_capabilities', 'select')
    and not has_table_privilege('authenticated', 'app.effective_agent_config', 'select'),
  'anon and authenticated cannot read configuration, capabilities or the effective view'
);

select * from finish();
rollback;
