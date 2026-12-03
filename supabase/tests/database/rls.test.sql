-- SMD-19 (E2-10): tests for roles and Row Level Security.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
-- The session starts as the table owner; `set local role` switches to a client role and
-- `reset role` switches back. Rows are filtered by test IPs (10.8.0.x) so seed data never interferes.
begin;

select plan(101);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional), created as the owner.
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values
  ('00000000-0000-0000-0000-00000000aa01'),   -- admin
  ('00000000-0000-0000-0000-00000000aa02'),   -- viewer
  ('00000000-0000-0000-0000-00000000aa03'),   -- disabled admin
  ('00000000-0000-0000-0000-00000000aa04'),   -- signed in, no profile
  ('00000000-0000-0000-0000-00000000aa05');   -- profile created later by an admin
insert into app.profiles (user_id, role, disabled_at) values
  ('00000000-0000-0000-0000-00000000aa01', 'admin',  null),
  ('00000000-0000-0000-0000-00000000aa02', 'viewer', null),
  ('00000000-0000-0000-0000-00000000aa03', 'admin',  now());
insert into app.machines (ip_address, os_family) values ('10.8.0.1', 'linux'), ('10.8.0.2', 'windows');
select app.create_daily_partitions(t, date '2027-06-01', date '2027-06-01')
  from unnest(array['metric_samples_fast', 'metric_samples_slow', 'metric_device_samples',
                    'process_top_snapshots', 'process_inventory_history']) as t;
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.8.0.1', '2027-06-01T10:00:00Z', 10);
insert into app.metric_samples_slow (machine_ip, sampled_at, net_rx_bps) values ('10.8.0.1', '2027-06-01T10:00:00Z', 5);
insert into app.metric_device_samples (machine_ip, sampled_at, kind, device, used_bytes, total_bytes)
  values ('10.8.0.1', '2027-06-01T10:00:00Z', 'disk', '/', 1, 2);
insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank) values ('10.8.0.1', '2027-06-01T10:00:00Z', 1, 'init', 1);
insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes) values ('10.8.0.1', '2027-06-01T10:00:00Z', 0, '[]');
insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes) values ('10.8.0.1', '2027-06-01T10:00:00Z', 0, '[]');
insert into app.machine_capabilities (machine_ip) values ('10.8.0.1');
insert into app.agent_config (machine_ip) values ('10.8.0.1');
insert into app.agents (agent_id, credential_hash) values ('00000000-0000-0000-0000-00000000ab01', 'dummy-credential-hash');
insert into app.agent_ip_history (agent_id, machine_ip, reason) values ('00000000-0000-0000-0000-00000000ab01', '10.8.0.1', 'enrollment');
insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
  values ('00000000-0000-0000-0000-00000000ac01', '00000000-0000-0000-0000-00000000ab01', '10.8.0.1', 1, 0);
insert into app.enrollment_tokens (id, token_hash, created_by, expires_at)
  values ('00000000-0000-0000-0000-00000000ad01', 'dummy-token-hash', '00000000-0000-0000-0000-00000000aa01', now() + interval '1 day');
insert into app.alerts (id, machine_ip, rule_key, severity, evidence)
  overriding system value values (900801, '10.8.0.1', 'cpu_high', 'warning', '{"cpu_pct_avg_5m": 90}');
insert into app.recommendations (machine_ip, alert_id, rule_key, title, evidence)
  values ('10.8.0.1', 900801, 'cpu_high', 'Investigate CPU', '{"cpu_pct_avg_5m": 90}');
select app.write_audit_event('system', 'rls.fixture', p_request_id => 'rls-fixture-1');

-- ---------------------------------------------------------------------------------------------
-- AC5: catalog checks. Every table has RLS and at least one policy; partitions have RLS too.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p') and not c.relispartition
      and (not c.relrowsecurity or not exists (select 1 from pg_policy p where p.polrelid = c.oid))),
  0,
  'AC5: no table in schema app is left without RLS or without a policy'
);
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p') and c.relispartition and not c.relrowsecurity),
  0,
  'AC5: every partition also has RLS enabled (partitions are only reachable through their parent)'
);
select cmp_ok(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p') and not c.relispartition),
  '>=', 20, 'the catalog check covers all the application tables'
);

-- AC4 (catalog): anon can reach nothing; client roles never get DELETE or TRUNCATE.
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p', 'v')
      and (has_table_privilege('anon', c.oid, 'select') or has_table_privilege('anon', c.oid, 'insert')
        or has_table_privilege('anon', c.oid, 'update') or has_table_privilege('anon', c.oid, 'delete'))),
  0,
  'AC4: anon holds no privilege on any table or view in schema app'
);
select ok(not has_schema_privilege('anon', 'app', 'usage'), 'AC4: anon has no usage on schema app');
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p')
      and (has_table_privilege('authenticated', c.oid, 'delete') or has_table_privilege('authenticated', c.oid, 'truncate'))),
  0,
  'signed-in users never get DELETE or TRUNCATE on any table'
);
select ok(
  not has_column_privilege('authenticated', 'app.agents', 'credential_hash', 'select')
    and not has_column_privilege('authenticated', 'app.agents', 'credential_hash', 'update')
    and not has_column_privilege('authenticated', 'app.enrollment_tokens', 'token_hash', 'select')
    and not has_column_privilege('authenticated', 'app.enrollment_tokens', 'token_hash', 'update'),
  'AC3: credential_hash and token_hash cannot be read or changed by any signed-in user'
);
select ok(not has_table_privilege('authenticated', 'app.valid_enrollment_tokens', 'select'), 'the token view (which exposes token_hash) is server-only');

-- ---------------------------------------------------------------------------------------------
-- AC1 and AC2: a viewer.
-- ---------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000aa02","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000aa02', true);
set local role authenticated;

select is(app.current_app_role(), 'viewer', 'the viewer is recognised as a viewer');
select is(app.is_member(), true, 'a viewer is a member');
select is(app.is_admin(), false, 'a viewer is not an admin');

select is((select count(*)::int from app.machines where host(ip_address) like '10.8.0.%'), 2, 'AC1: a viewer can read machines');
select is((select count(*)::int from app.machine_status where host(ip_address) like '10.8.0.%'), 2, 'AC1: a viewer can read machine status');
select is((select count(*)::int from app.metric_samples_fast where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read fast metrics');
select is((select count(*)::int from app.metric_samples_slow where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read slow metrics');
select is((select count(*)::int from app.metric_device_samples where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read per-device metrics');
select is((select count(*)::int from app.process_top_snapshots where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read top processes');
select is((select count(*)::int from app.process_inventory_current where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read the current inventory');
select is((select count(*)::int from app.process_inventory_history where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read inventory history');
select is((select count(*)::int from app.alerts where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read alerts');
select is((select count(*)::int from app.recommendations where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read recommendations');
select is((select count(*)::int from app.alert_rules), 5, 'AC1: a viewer can read the alert rules');
select is((select count(*)::int from app.machine_capabilities where host(machine_ip) like '10.8.0.%'), 1, 'AC1: a viewer can read capabilities');

-- Admin-only data is invisible to a viewer (zero rows, or no privilege at all).
select is((select count(*)::int from app.agents), 0, 'AC3: a viewer sees no agents');
select is((select count(*)::int from app.enrollment_tokens), 0, 'AC3: a viewer sees no enrollment tokens');
select is((select count(*)::int from app.agent_ip_history), 0, 'a viewer sees no IP history');
select is((select count(*)::int from app.ingest_batches), 0, 'a viewer sees no ingest ledger');
select is((select count(*)::int from app.audit_log), 0, 'a viewer sees no audit log');
select is((select count(*)::int from app.agent_config), 0, 'a viewer sees no agent configuration');
select is((select count(*)::int from app.agent_config_defaults), 0, 'a viewer sees no default configuration');
select is((select count(*)::int from app.profiles), 1, 'a viewer sees only their own profile');
select throws_ok($$select credential_hash from app.agents$$, '42501', null, 'AC3: a viewer cannot read credential_hash');
select throws_ok($$select token_hash from app.enrollment_tokens$$, '42501', null, 'AC3: a viewer cannot read token_hash');

-- AC2: a viewer cannot insert, update or delete.
select throws_ok($$insert into app.machines (ip_address, os_family) values ('10.8.0.9', 'linux')$$, '42501', null, 'AC2: a viewer cannot insert a machine');
select throws_ok($$update app.machines set hostname = 'x' where ip_address = '10.8.0.1'$$, '42501', null, 'AC2: a viewer cannot update a machine');
select throws_ok($$delete from app.machines where ip_address = '10.8.0.1'$$, '42501', null, 'AC2: a viewer cannot delete a machine');
select throws_ok($$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.8.0.1', '2027-06-01T11:00:00Z', 1)$$, '42501', null, 'AC2: a viewer cannot insert metrics');
select throws_ok($$delete from app.alerts where id = 900801$$, '42501', null, 'AC2: a viewer cannot delete alerts');
select throws_ok($$insert into app.audit_log (actor_type, action) values ('system', 'x.y')$$, '42501', null, 'AC2: a viewer cannot write the audit log');
select throws_ok($$insert into app.alert_rules (rule_key, metric, warning_threshold, window_seconds) values ('x', 'cpu_pct', 1, 0)$$, '42501', null, 'AC2: a viewer cannot add an alert rule');
select throws_ok($$insert into app.enrollment_tokens (token_hash, created_by, expires_at) values ('h', '00000000-0000-0000-0000-00000000aa02', now() + interval '1 day')$$, '42501', null, 'AC2: a viewer cannot issue an enrollment token');
select throws_ok($$insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-00000000aa05', 'admin')$$, '42501', null, 'AC2: a viewer cannot create a profile (no self-promotion)');
select lives_ok($$update app.alerts set status = 'acknowledged', acknowledged_at = now(), acknowledged_by = '00000000-0000-0000-0000-00000000aa02' where id = 900801$$, 'AC2: a viewer cannot acknowledge an alert (no row is updated): the statement runs but matches no row');
select lives_ok($$update app.alert_rules set warning_threshold = 1 where rule_key = 'cpu_high'$$, 'AC2: a viewer cannot change an alert rule: the statement runs but matches no row');
select lives_ok($$update app.profiles set role = 'admin' where user_id = '00000000-0000-0000-0000-00000000aa02'$$, 'AC2: a viewer cannot promote themselves: the statement runs but matches no row');
select lives_ok($$update app.agents set status = 'revoked', revoked_at = now()$$, 'AC2: a viewer cannot revoke an agent: the statement runs but matches no row');
select lives_ok($$update app.agent_config_defaults set top_n = 10$$, 'AC2: a viewer cannot change the default configuration: the statement runs but matches no row');
select is((select status from app.alerts where id = 900801), 'open', 'AC2: the alert is unchanged after the viewer''s attempts');

reset role;

-- AC2: verify as the owner that none of the viewer's attempts changed anything.
select is((select warning_threshold from app.alert_rules where rule_key = 'cpu_high'), 85::real, 'AC2: the alert rule is unchanged');
select is((select role from app.profiles where user_id = '00000000-0000-0000-0000-00000000aa02'), 'viewer', 'AC2: the viewer is still a viewer');
select is((select status from app.agents where agent_id = '00000000-0000-0000-0000-00000000ab01'), 'active', 'AC2: the agent is still active');
select is((select top_n from app.agent_config_defaults), 20::smallint, 'AC2: the default configuration is unchanged');
select is((select count(*)::int from app.profiles where user_id = '00000000-0000-0000-0000-00000000aa05'), 0, 'AC2: no profile was created');

-- ---------------------------------------------------------------------------------------------
-- AC3: an admin.
-- ---------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000aa01","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000aa01', true);
set local role authenticated;

select is(app.current_app_role(), 'admin', 'the admin is recognised as an admin');
select is(app.is_admin(), true, 'an admin is an admin');
select is((select count(*)::int from app.machines where host(ip_address) like '10.8.0.%'), 2, 'an admin can read machines');
select is((select count(*)::int from app.agents where agent_id = '00000000-0000-0000-0000-00000000ab01'), 1, 'AC3: an admin can read agents');
select is((select count(*)::int from app.enrollment_tokens where id = '00000000-0000-0000-0000-00000000ad01'), 1, 'AC3: an admin can read enrollment tokens (without the hash)');
select is((select count(*)::int from app.agent_ip_history where host(machine_ip) = '10.8.0.1'), 1, 'an admin can read IP history');
select is((select count(*)::int from app.ingest_batches where host(machine_ip) = '10.8.0.1'), 1, 'an admin can read the ingest ledger');
select is((select count(*)::int from app.audit_log where request_id = 'rls-fixture-1'), 1, 'an admin can read the audit log');
select is((select count(*)::int from app.agent_config where host(machine_ip) = '10.8.0.1'), 1, 'an admin can read agent configuration');
select ok((select count(*)::int from app.profiles) >= 3, 'an admin can read every profile');
select throws_ok($$select credential_hash from app.agents$$, '42501', null, 'AC3: even an admin cannot read credential_hash');
select throws_ok($$select token_hash from app.enrollment_tokens$$, '42501', null, 'AC3: even an admin cannot read token_hash');
select throws_ok($$select * from app.agents$$, '42501', null, 'select * on agents is refused because it includes credential_hash');

-- Admin writes: tokens, rules, configuration, alerts, agents, profiles.
select lives_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at, label)
    values ('admin-issued-hash', '00000000-0000-0000-0000-00000000aa01', now() + interval '1 day', 'build server')$$,
  'AC3: an admin can issue an enrollment token'
);
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at)
    values ('forged-hash', '00000000-0000-0000-0000-00000000aa02', now() + interval '1 day')$$,
  '42501', null, 'a token cannot be issued in someone else''s name'
);
select lives_ok($$update app.enrollment_tokens set label = 'renamed' where id = '00000000-0000-0000-0000-00000000ad01'$$, 'AC3: an admin can relabel a token');
select throws_ok($$update app.enrollment_tokens set token_hash = 'x' where id = '00000000-0000-0000-0000-00000000ad01'$$, '42501', null, 'an admin cannot overwrite token_hash');
select lives_ok($$update app.alert_rules set warning_threshold = 80 where rule_key = 'cpu_high'$$, 'AC3: an admin can tune an alert rule');
select is((select warning_threshold from app.alert_rules where rule_key = 'cpu_high'), 80::real, 'AC3: the rule change took effect');
select lives_ok(
  $$insert into app.alert_rules (rule_key, metric, warning_threshold, window_seconds) values ('swap_high', 'swap_used_bytes', 50, 60)$$,
  'AC3: an admin can add an alert rule'
);
select lives_ok($$update app.agent_config set top_n = 12 where host(machine_ip) = '10.8.0.1'$$, 'AC3: an admin can change agent configuration');
select lives_ok($$update app.agent_config_defaults set batch_interval_s = 6$$, 'an admin can change the default configuration');
select lives_ok($$update app.retention_settings set inventory_history_hours = 48$$, 'an admin can change the retention window');
select lives_ok(
  $$update app.alerts set status = 'acknowledged', acknowledged_at = now(), acknowledged_by = '00000000-0000-0000-0000-00000000aa01'
     where id = 900801$$,
  'AC3: an admin can acknowledge an alert'
);
select is((select status from app.alerts where id = 900801), 'acknowledged', 'the alert is acknowledged and not cleared');
select throws_ok(
  $$update app.alerts set status = 'acknowledged', acknowledged_at = now(), acknowledged_by = '00000000-0000-0000-0000-00000000aa02'
     where id = 900801$$,
  '42501', null, 'an admin cannot acknowledge in someone else''s name'
);
select throws_ok($$update app.alerts set status = 'cleared', cleared_at = now() where id = 900801$$, '42501', null, 'an admin cannot clear an alert (clearing is the server''s job)');
select throws_ok($$update app.alerts set severity = 'critical' where id = 900801$$, '42501', null, 'an admin can change nothing on an alert except its acknowledgement');
select lives_ok(
  $$update app.agents set status = 'revoked', revoked_at = now(), revoked_by = '00000000-0000-0000-0000-00000000aa01'
     where agent_id = '00000000-0000-0000-0000-00000000ab01'$$,
  'AC3: an admin can revoke an agent'
);
select isnt(
  (select ended_at from app.agent_ip_history where agent_id = '00000000-0000-0000-0000-00000000ab01'),
  null, 'revoking an agent as an admin still closes its IP association'
);
select lives_ok(
  $$insert into app.profiles (user_id, role, display_name) values ('00000000-0000-0000-0000-00000000aa05', 'viewer', 'New Viewer')$$,
  'AC3: an admin can create a profile'
);
select lives_ok($$update app.profiles set role = 'admin' where user_id = '00000000-0000-0000-0000-00000000aa05'$$, 'AC3: an admin can change a role');

-- Admins still cannot do what only the server may do.
select throws_ok($$delete from app.alerts where id = 900801$$, '42501', null, 'an admin cannot delete alerts');
select throws_ok($$delete from app.agents where agent_id = '00000000-0000-0000-0000-00000000ab01'$$, '42501', null, 'an admin cannot delete agents');
select throws_ok($$insert into app.machines (ip_address, os_family) values ('10.8.0.9', 'linux')$$, '42501', null, 'an admin cannot register machines through a client role (ingestion is server-side)');
select throws_ok($$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.8.0.1', '2027-06-01T11:00:00Z', 1)$$, '42501', null, 'an admin cannot write metrics through a client role');
select throws_ok($$insert into app.audit_log (actor_type, action) values ('system', 'x.y')$$, '42501', null, 'an admin cannot write the audit log directly');
select throws_ok($$update app.audit_log set action = 'x.y'$$, '42501', null, 'an admin cannot change the audit log');

reset role;

-- ---------------------------------------------------------------------------------------------
-- A disabled admin and a signed-in user without a profile get nothing.
-- ---------------------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000aa03","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000aa03', true);
set local role authenticated;
select is(app.current_app_role(), null, 'a disabled profile has no role');
select is((select count(*)::int from app.machines where host(ip_address) like '10.8.0.%'), 0, 'a disabled admin sees no machines');
select is((select count(*)::int from app.agents), 0, 'a disabled admin sees no agents');
reset role;

select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000aa04","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000aa04', true);
set local role authenticated;
select is(app.is_member(), false, 'a signed-in user without a profile is not a member');
select is((select count(*)::int from app.machines where host(ip_address) like '10.8.0.%'), 0, 'a user without a profile sees no machines');
reset role;

-- ---------------------------------------------------------------------------------------------
-- AC4: an unauthenticated (anon) request gets nothing.
-- ---------------------------------------------------------------------------------------------
set local role anon;
select throws_ok($$select count(*) from app.machines$$, '42501', null, 'AC4: anon cannot select machines');
select throws_ok($$select count(*) from app.alerts$$, '42501', null, 'AC4: anon cannot select alerts');
select throws_ok($$select count(*) from app.metric_samples_fast$$, '42501', null, 'AC4: anon cannot select metrics');
select throws_ok($$select count(*) from app.profiles$$, '42501', null, 'AC4: anon cannot select profiles');
select throws_ok($$select app.is_admin()$$, '42501', null, 'anon cannot call the role helpers');
reset role;

select * from finish();
rollback;
