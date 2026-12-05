-- SMD-84 (E7-8): heartbeat and configuration functions. Rolled back.
begin;

select plan(39);

insert into auth.users (id) values ('00000000-0000-0000-0000-00000000ca01'), ('00000000-0000-0000-0000-00000000ca02');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-00000000ca01', 'admin'),
  ('00000000-0000-0000-0000-00000000ca02', 'viewer');
insert into app.machines (ip_address, os_family) values ('10.71.0.1', 'linux'), ('10.71.0.2', 'linux'), ('10.71.0.3', 'linux');
insert into app.agents (agent_id, credential_hash, bound_cidr, status, revoked_at) values
  ('00000000-0000-0000-0000-00000000cb01', repeat('1', 64), '10.71.0.0/24', 'active', null),
  ('00000000-0000-0000-0000-00000000cb02', repeat('2', 64), null, 'active', null),
  ('00000000-0000-0000-0000-00000000cb03', repeat('3', 64), '10.71.0.0/24', 'revoked', now());
insert into app.agent_ip_history (agent_id, machine_ip, reason) values
  ('00000000-0000-0000-0000-00000000cb01', '10.71.0.1', 'enrollment'),
  ('00000000-0000-0000-0000-00000000cb02', '10.71.0.2', 'enrollment');

-- Heartbeat (A2) -------------------------------------------------------------------------------------------------
create temp table hb1 on commit drop as
  select app.record_heartbeat(
    '00000000-0000-0000-0000-00000000cb01', '10.71.0.1', '1.2.3',
    '{"gpu_status":"supported","gpu_vendor":"NVIDIA","gpu_count":2,"gpu_driver_version":"550.1","has_load_average":true}',
    '{"hostname":"web-01","os_version":"Ubuntu 24.04","cpu_logical_cores":8,"ram_total_bytes":17179869184,"is_vm":true}'
  ) as j;
select is((select j ->> 'outcome' from hb1), 'ok', 'a heartbeat of an agent that holds the IP is accepted');
select is((select j ->> 'required_action' from hb1), 'none', 'no action is required');
select ok((select (j -> 'config') ? 'intervals_s' and (j ->> 'config_version')::int >= 1 from hb1), 'it returns the configuration and its version');
select is((select j #>> '{config,intervals_s,heartbeat}' from hb1), '15', 'with the default intervals');
select ok((select last_seen_at > now() - interval '1 minute' and agent_version = '1.2.3' from app.agents where agent_id = '00000000-0000-0000-0000-00000000cb01'), 'last seen and version are updated');
select ok((select last_heartbeat_at > now() - interval '1 minute' from app.machines where ip_address = '10.71.0.1'), 'the machine heartbeat time is updated');
select is((select hostname from app.machines where ip_address = '10.71.0.1'), 'web-01', 'host details the agent sent are stored');
select is((select cpu_logical_cores::int from app.machines where ip_address = '10.71.0.1'), 8, 'including numbers');
select is((select gpu_count::int from app.machine_capabilities where machine_ip = '10.71.0.1'), 2, 'capabilities are stored');
select is((select (select count(*)::int from app.audit_log where machine_ip = '10.71.0.1' and action like 'heartbeat%')), 0, 'a heartbeat is not audited');

-- A second heartbeat without host details keeps what is stored, and unchanged capabilities are not rewritten.
update app.machine_capabilities set detected_at = '2026-01-01T00:00:00Z' where machine_ip = '10.71.0.1';
select app.record_heartbeat(
  '00000000-0000-0000-0000-00000000cb01', '10.71.0.1', '1.2.4',
  '{"gpu_status":"supported","gpu_vendor":"NVIDIA","gpu_count":2,"gpu_driver_version":"550.1","has_load_average":true}',
  null);
select is((select hostname from app.machines where ip_address = '10.71.0.1'), 'web-01', 'a heartbeat without host details keeps them');
select is((select detected_at from app.machine_capabilities where machine_ip = '10.71.0.1'), '2026-01-01T00:00:00Z'::timestamptz, 'unchanged capabilities are not rewritten');
select app.record_heartbeat(
  '00000000-0000-0000-0000-00000000cb01', '10.71.0.1', '1.2.4',
  '{"gpu_status":"unsupported","gpu_vendor":null,"gpu_count":null,"gpu_driver_version":null,"has_load_average":true}',
  null);
select is((select gpu_status from app.machine_capabilities where machine_ip = '10.71.0.1'), 'unsupported', 'changed capabilities are stored');
select ok((select detected_at > now() - interval '1 minute' from app.machine_capabilities where machine_ip = '10.71.0.1'), 'and the detection time moves');

select is(app.record_heartbeat('00000000-0000-0000-0000-00000000cb03', '10.71.0.3', '1', '{"gpu_status":"unsupported","gpu_vendor":null,"gpu_count":null,"gpu_driver_version":null,"has_load_average":false}', null) ->> 'outcome', 'revoked', 'a revoked agent is refused');
select is((select count(*)::int from app.machine_capabilities where machine_ip = '10.71.0.3'), 0, 'and writes nothing');
select is(app.record_heartbeat('00000000-0000-0000-0000-00000000cb01', '10.71.0.3', '1', '{"gpu_status":"unsupported","gpu_vendor":null,"gpu_count":null,"gpu_driver_version":null,"has_load_average":false}', null) ->> 'outcome', 'not_associated', 'an agent cannot report for an IP it does not hold');
select is((select last_heartbeat_at from app.machines where ip_address = '10.71.0.3'), null, 'and that machine gets no heartbeat');
select is(app.record_heartbeat('00000000-0000-0000-0000-00000000cb02', '10.71.0.2', '1', '{"gpu_status":"unsupported","gpu_vendor":null,"gpu_count":null,"gpu_driver_version":null,"has_load_average":false}', null) ->> 'required_action', 're_enroll', 'an agent without bound_cidr must enroll again');

-- Machine configuration (S2) -------------------------------------------------------------------------------------
create temp table v0 on commit drop as select effective_version as v from app.effective_agent_config where machine_ip = '10.71.0.1';
select throws_ok($$select app.update_machine_config('10.71.0.1', '00000000-0000-0000-0000-00000000ca02', '{}', null)$$, '42501', null, 'a viewer cannot change a configuration');
select is(app.update_machine_config('10.71.0.9', '00000000-0000-0000-0000-00000000ca01', '{"top_n":10}', null) ->> 'outcome', 'machine_not_found', 'an unknown machine is reported');
select is(app.update_machine_config('10.71.0.1', '00000000-0000-0000-0000-00000000ca01', '{}', null) ->> 'outcome', 'unchanged', 'an empty override set on a machine without one changes nothing');
select is(app.update_machine_config('10.71.0.1', '00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":4},"top_n":10}', 'req-cfg') ->> 'outcome', 'updated', 'an admin sets overrides');
select is((select effective_version from app.effective_agent_config where machine_ip = '10.71.0.1'), (select v + 1 from v0), 'the FIRST override row raises the effective version');
select is((select cpu_mem_interval_s from app.effective_agent_config where machine_ip = '10.71.0.1'), 4, 'the override is effective');
select is((select slow_interval_s from app.effective_agent_config where machine_ip = '10.71.0.1'), 5, 'and every other value is still the default');
select is((select count(*)::int from app.audit_log where action = 'config.machine_updated' and request_id = 'req-cfg' and machine_ip = '10.71.0.1'), 1, 'the change is audited');
select is(app.update_machine_config('10.71.0.1', '00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":4},"top_n":10}', 'req-cfg2') ->> 'outcome', 'unchanged', 'the same overrides again change nothing');
select is((select effective_version from app.effective_agent_config where machine_ip = '10.71.0.1'), (select v + 1 from v0), 'the version stays');
select is((select count(*)::int from app.audit_log where request_id = 'req-cfg2'), 0, 'and nothing is audited');
select app.update_machine_config('10.71.0.1', '00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":3},"top_n":10}', null);
select is((select effective_version from app.effective_agent_config where machine_ip = '10.71.0.1'), (select v + 2 from v0), 'a later change raises it again');
select throws_ok($$select app.update_machine_config('10.71.0.1', '00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":99}}', null)$$, '23514', null, 'a value outside its ceiling is refused by the database too');
select is((select cpu_mem_interval_s from app.agent_config where machine_ip = '10.71.0.1'), 3, 'and the stored override is unchanged');

-- Default configuration (S4) -------------------------------------------------------------------------------------
create temp table dv0 on commit drop as select config_version as v from app.agent_config_defaults;
select throws_ok($$select app.update_default_config('00000000-0000-0000-0000-00000000ca02', '{}', null)$$, '42501', null, 'a viewer cannot change the defaults');
select throws_ok(
  $$select app.update_default_config('00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":2,"slow":5,"device":30,"batch":5,"heartbeat":15,"top_process":5,"inventory":30},"top_n":20,"queue":{"max_bytes":104857600,"max_age_hours":24},"network_interface_override":"eth0"}', null)$$,
  '22023', null, 'the defaults cannot carry a network interface override');
select is(
  app.update_default_config('00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":2,"slow":5,"device":30,"batch":5,"heartbeat":15,"top_process":5,"inventory":30},"top_n":20,"queue":{"max_bytes":104857600,"max_age_hours":24},"network_interface_override":null}', null) ->> 'outcome',
  'unchanged', 'saving the defaults as they are changes nothing');
select is(
  app.update_default_config('00000000-0000-0000-0000-00000000ca01', '{"intervals_s":{"cpu_mem":2,"slow":5,"device":30,"batch":5,"heartbeat":10,"top_process":5,"inventory":30},"top_n":25,"queue":{"max_bytes":104857600,"max_age_hours":24},"network_interface_override":null}', 'req-def') ->> 'outcome',
  'updated', 'an admin changes the defaults');
select is((select config_version from app.agent_config_defaults), (select v + 1 from dv0), 'the defaults version is raised');
select is((select count(*)::int from app.audit_log where action = 'config.defaults_updated' and request_id = 'req-def'), 1, 'and the change is audited');

select * from finish();
rollback;
