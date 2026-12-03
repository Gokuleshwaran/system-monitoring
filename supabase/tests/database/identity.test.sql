-- SMD-21 (E2-12), AC5: the IP-change scenario, end to end.
-- An agent moves from IP A to IP B. By decision (CLAUDE.md section 4) a NEW machine record is created for B,
-- the old record and all of its history stay exactly as they were (no migration, no merge, no key rewrite),
-- and the old IP stays queryable. Run with `pnpm exec supabase test db`; rolled back at the end.
begin;

select plan(24);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional): machine A with a full set of data, one agent enrolled on A, two users.
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values ('00000000-0000-0000-0000-00000000ca01'), ('00000000-0000-0000-0000-00000000ca02');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-00000000ca01', 'admin'),
  ('00000000-0000-0000-0000-00000000ca02', 'viewer');
insert into app.machines (ip_address, hostname, os_family, last_heartbeat_at)
  values ('10.11.0.1', 'host-a', 'linux', now() - interval '2 days');
insert into app.agents (agent_id, credential_hash) values
  ('00000000-0000-0000-0000-00000000cb01', 'dummy-hash-x'),
  ('00000000-0000-0000-0000-00000000cb02', 'dummy-hash-y');
select app.create_daily_partitions(t, date '2027-12-01', date '2027-12-02')
  from unnest(array['metric_samples_fast', 'metric_samples_slow', 'process_top_snapshots']) as t;

insert into app.agent_ip_history (agent_id, machine_ip, reason) values ('00000000-0000-0000-0000-00000000cb01', '10.11.0.1', 'enrollment');
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct, mem_used_pct) values
  ('10.11.0.1', '2027-12-01T10:00:00Z', 10, 30), ('10.11.0.1', '2027-12-01T10:00:02Z', 20, 31), ('10.11.0.1', '2027-12-01T10:00:04Z', 30, 32);
insert into app.metric_samples_slow (machine_ip, sampled_at, net_rx_bps) values
  ('10.11.0.1', '2027-12-01T10:00:00Z', 100), ('10.11.0.1', '2027-12-01T10:00:05Z', 200);
insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_rank) values ('10.11.0.1', '2027-12-01T10:00:00Z', 1, 'init', 1);
insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes) values ('10.11.0.1', '2027-12-01T10:00:00Z', 1, '[{"pid":1,"name":"init"}]');
insert into app.alerts (id, machine_ip, rule_key, severity, evidence)
  overriding system value values (901101, '10.11.0.1', 'cpu_high', 'warning', '{"cpu_pct_avg_5m": 90}');

-- A fingerprint of everything that belongs to A before the move.
create temporary table fingerprint_a on commit drop as
select
  (select md5(m::text) from app.machines as m where ip_address = '10.11.0.1') as machine_row,
  (select md5(string_agg(f::text, '|' order by sampled_at)) from app.metric_samples_fast as f where machine_ip = '10.11.0.1') as fast_rows,
  (select md5(string_agg(s::text, '|' order by sampled_at)) from app.metric_samples_slow as s where machine_ip = '10.11.0.1') as slow_rows,
  (select md5(string_agg(t::text, '|' order by sampled_at, pid)) from app.process_top_snapshots as t where machine_ip = '10.11.0.1') as top_rows,
  (select md5(i::text) from app.process_inventory_current as i where machine_ip = '10.11.0.1') as inventory_row,
  (select md5(a::text) from app.alerts as a where id = 901101) as alert_row;

select is((select count(*)::int from app.agent_ip_history where machine_ip = '10.11.0.1' and ended_at is null), 1, 'before the move: the agent is the active agent on A');

-- ---------------------------------------------------------------------------------------------
-- The move: agent X now reports IP B. A new machine record is created; the A association is closed.
-- ---------------------------------------------------------------------------------------------
insert into app.machines (ip_address, hostname, os_family, last_heartbeat_at) values ('10.11.0.2', 'host-a', 'linux', now());
update app.agent_ip_history set ended_at = now()
 where agent_id = '00000000-0000-0000-0000-00000000cb01' and machine_ip = '10.11.0.1' and ended_at is null;
insert into app.agent_ip_history (agent_id, machine_ip, reason) values ('00000000-0000-0000-0000-00000000cb01', '10.11.0.2', 'ip_change');
select app.write_audit_event('agent', 'agent.reassociated',
  p_actor_agent_id => '00000000-0000-0000-0000-00000000cb01', p_machine_ip => '10.11.0.2', p_request_id => 'move-1',
  p_details => '{"old_ip": "10.11.0.1", "new_ip": "10.11.0.2"}');
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.11.0.2', '2027-12-01T11:00:00Z', 5);

-- ---------------------------------------------------------------------------------------------
-- The old IP's data is unchanged and still queryable.
-- ---------------------------------------------------------------------------------------------
select is((select machine_row from fingerprint_a), (select md5(m::text) from app.machines as m where ip_address = '10.11.0.1'), 'AC5: the old machine row is byte-for-byte unchanged');
select is((select fast_rows from fingerprint_a), (select md5(string_agg(f::text, '|' order by sampled_at)) from app.metric_samples_fast as f where machine_ip = '10.11.0.1'), 'AC5: the old IP''s fast metrics are unchanged');
select is((select slow_rows from fingerprint_a), (select md5(string_agg(s::text, '|' order by sampled_at)) from app.metric_samples_slow as s where machine_ip = '10.11.0.1'), 'AC5: the old IP''s slow metrics are unchanged');
select is((select top_rows from fingerprint_a), (select md5(string_agg(t::text, '|' order by sampled_at, pid)) from app.process_top_snapshots as t where machine_ip = '10.11.0.1'), 'AC5: the old IP''s process snapshots are unchanged');
select is((select inventory_row from fingerprint_a), (select md5(i::text) from app.process_inventory_current as i where machine_ip = '10.11.0.1'), 'AC5: the old IP''s inventory is unchanged');
select is((select alert_row from fingerprint_a), (select md5(a::text) from app.alerts as a where id = 901101), 'AC5: the old IP''s open alert is untouched by the move');
select is((select count(*)::int from app.metric_samples_fast where machine_ip = '10.11.0.1'), 3, 'AC5: all three old samples are still queryable by the old IP');
select is(
  (select avg(cpu_pct)::numeric from app.metric_samples_fast
    where machine_ip = '10.11.0.1' and sampled_at >= '2027-12-01T10:00:00Z' and sampled_at < '2027-12-01T11:00:00Z'),
  20.0,
  'AC5: a range query on the old IP still returns its history'
);

-- ---------------------------------------------------------------------------------------------
-- The new IP is a new machine with its own history; nothing was migrated or merged.
-- ---------------------------------------------------------------------------------------------
select is((select count(*)::int from app.metric_samples_fast where machine_ip = '10.11.0.2'), 1, 'the new IP has only its own sample (no history was copied from the old IP)');
select is((select count(*)::int from app.metric_samples_slow where machine_ip = '10.11.0.2'), 0, 'the new IP has none of the old IP''s slow metrics');
select is((select count(*)::int from app.machines where ip_address in ('10.11.0.1', '10.11.0.2')), 2, 'both machine records exist');
select is(
  (select array_agg(host(machine_ip) order by assigned_at, id) from app.agent_ip_history where agent_id = '00000000-0000-0000-0000-00000000cb01'),
  array['10.11.0.1', '10.11.0.2'],
  'the agent''s history shows both associations, in order'
);
select is(
  (select count(*)::int from app.agent_ip_history where agent_id = '00000000-0000-0000-0000-00000000cb01' and ended_at is not null and machine_ip = '10.11.0.1'),
  1,
  'the old association is closed, not deleted'
);
select is(
  (select count(*)::int from app.agent_ip_history where agent_id = '00000000-0000-0000-0000-00000000cb01' and ended_at is null),
  1,
  'the agent has exactly one active association (the new IP)'
);
select is(
  (select count(*)::int from app.audit_log where action = 'agent.reassociated' and request_id = 'move-1' and machine_ip = '10.11.0.2'),
  1,
  'the re-association is audited'
);

-- ---------------------------------------------------------------------------------------------
-- The key is never rewritten, and the old IP can be claimed by someone else only through the rules.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$update app.machines set ip_address = '10.11.0.9' where ip_address = '10.11.0.1'$$,
  '23503', null, 'the old machine''s primary key cannot be silently changed while history references it'
);
select is((select count(*)::int from app.machines where ip_address = '10.11.0.1'), 1, 'the old machine record is still keyed by its original IP');
select lives_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason) values ('00000000-0000-0000-0000-00000000cb02', '10.11.0.1', 'enrollment')$$,
  'once released, the old IP can be claimed by a different agent (one active agent per IP)'
);
select throws_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason) values ('00000000-0000-0000-0000-00000000cb01', '10.11.0.1', 'manual')$$,
  '23505', null, 'a second agent cannot claim an IP that has an active agent'
);
select lives_ok(
  $$insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct) values ('10.11.0.1', '2027-12-01T09:59:58Z', 1)$$,
  'a late replayed sample for the old IP is still accepted (out-of-order data)'
);

-- ---------------------------------------------------------------------------------------------
-- Status is derived: the old record is stale, the new one is online. A viewer can still read the old IP.
-- ---------------------------------------------------------------------------------------------
select is((select status from app.machine_status where ip_address = '10.11.0.1'), 'stale', 'the old record is marked stale (no heartbeat for 2 days), not deleted');
select is((select status from app.machine_status where ip_address = '10.11.0.2'), 'online', 'the new record is online');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000ca02","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ca02', true);
set local role authenticated;
select is(
  (select count(*)::int from app.metric_samples_fast where machine_ip = '10.11.0.1' and sampled_at >= '2027-12-01T10:00:00Z'),
  3,
  'AC5: a viewer can still query the old IP''s metrics after the move'
);
reset role;

select * from finish();
rollback;
