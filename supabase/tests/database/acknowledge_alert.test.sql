-- SMD-88 (E7-12): the acknowledge function (contract D9). Rolled back.
-- NOT YET RUN: written without a local database; run `pnpm exec supabase test db` before relying on it.
begin;

select plan(16);

insert into auth.users (id) values ('00000000-0000-0000-0000-00000000ac01'), ('00000000-0000-0000-0000-00000000ac02');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-00000000ac01', 'admin'),
  ('00000000-0000-0000-0000-00000000ac02', 'viewer');
insert into app.machines (ip_address, os_family) values ('10.88.0.1', 'linux'), ('10.88.0.2', 'linux');
insert into app.alerts (id, machine_ip, rule_key, severity, evidence) overriding system value values
  (880001, '10.88.0.1', 'cpu_high', 'warning', '{"cpu_pct": 91}'),
  (880002, '10.88.0.1', 'ram_high', 'critical', '{"mem_used_pct": 97}');
-- A cleared alert (the table requires cleared_at with the status).
insert into app.alerts (id, machine_ip, rule_key, severity, status, cleared_at, evidence) overriding system value values
  (880003, '10.88.0.2', 'cpu_high', 'warning', 'cleared', now(), '{"cpu_pct": 50}');

select throws_ok(
  $$select app.acknowledge_alert('10.88.0.1', 880001, '00000000-0000-0000-0000-00000000ac02', 'req-1')$$,
  '42501', null, 'a viewer cannot acknowledge'
);
select is((select status from app.alerts where id = 880001), 'open', 'and the alert is unchanged');

select is(
  app.acknowledge_alert('10.88.0.1', 880001, '00000000-0000-0000-0000-00000000ac01', 'req-2') ->> 'outcome',
  'ok', 'an admin acknowledges an open alert'
);
select is((select status from app.alerts where id = 880001), 'acknowledged', 'the status changes');
select is((select acknowledged_by from app.alerts where id = 880001), '00000000-0000-0000-0000-00000000ac01'::uuid, 'the acting admin is recorded');
select ok((select acknowledged_at is not null from app.alerts where id = 880001), 'with the time');
select is(
  (select count(*)::int from app.audit_log where action = 'alert.acknowledged' and request_id = 'req-2' and machine_ip = '10.88.0.1'),
  1, 'one audit row with the request id and the machine'
);

select is(
  app.acknowledge_alert('10.88.0.1', 880001, '00000000-0000-0000-0000-00000000ac01', 'req-3') ->> 'changed',
  'false', 'acknowledging again changes nothing'
);
select is(
  (select count(*)::int from app.audit_log where action = 'alert.acknowledged' and machine_ip = '10.88.0.1'),
  1, 'and adds no second audit row'
);

select is(
  app.acknowledge_alert('10.88.0.2', 880003, '00000000-0000-0000-0000-00000000ac01', 'req-4') ->> 'outcome',
  'already_cleared', 'a cleared alert cannot be acknowledged'
);
select is((select status from app.alerts where id = 880003), 'cleared', 'and stays cleared');

select is(
  app.acknowledge_alert('10.88.0.1', 999999, '00000000-0000-0000-0000-00000000ac01', 'req-5') ->> 'outcome',
  'not_found', 'an unknown id is not found'
);
select is(
  app.acknowledge_alert('10.88.0.2', 880002, '00000000-0000-0000-0000-00000000ac01', 'req-6') ->> 'outcome',
  'not_found', 'an alert of another machine is not found under this IP'
);
select is((select status from app.alerts where id = 880002), 'open', 'and that alert is untouched');

select ok(has_function_privilege('smd_api', 'app.acknowledge_alert(inet,bigint,uuid,text)', 'execute'), 'smd_api may execute it');
select ok(not has_function_privilege('authenticated', 'app.acknowledge_alert(inet,bigint,uuid,text)', 'execute'), 'signed-in roles may not');

select * from finish();
rollback;
