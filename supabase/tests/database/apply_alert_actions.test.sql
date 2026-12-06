-- SMD-117, SMD-121 and SMD-122 (E9-5, E9-9, E9-10): app.apply_alert_actions, the evaluator's only write.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back; now() is constant
-- inside it, so time-dependent steps move rows back with an explicit update.
begin;

select * from no_plan();

insert into app.machines (ip_address, os_family) values ('10.9.3.1', 'linux'), ('10.9.3.2', 'linux');
insert into auth.users (id) values ('00000000-0000-0000-0000-0000000ac001');
insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-0000000ac001', 'admin');

-- A one-action helper that returns the outcome text.
create function pg_temp.act(j jsonb) returns text language sql as
  $$ select app.apply_alert_actions('holder-a', jsonb_build_array(j)) -> 0 ->> 'outcome' $$;

-- The same for an action built with format() (text).
create function pg_temp.act(t text) returns text language sql as $$ select pg_temp.act(t::jsonb) $$;

-- ---------------------------------------------------------------------------------------------
-- Who may call it
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$select app.apply_alert_actions('holder-a', '[]'::jsonb)$$,
  '42501', null, 'without the lease nothing is applied'
);
select ok(app.acquire_evaluator_lease('holder-a', 45), 'holder-a takes the lease');
select throws_ok(
  $$select app.apply_alert_actions('holder-b', '[]'::jsonb)$$,
  '42501', null, 'another holder is refused while the lease is held'
);
select throws_ok($$select app.apply_alert_actions('holder-a', '{"a": 1}'::jsonb)$$, '22023', null, 'the actions must be an array');
select throws_ok(
  $$select app.apply_alert_actions('holder-a', (select jsonb_agg('{}'::jsonb) from generate_series(1, 501)))$$,
  '22023', null, 'more than 500 actions in one call are refused'
);
select is(app.apply_alert_actions('holder-a', '[]'::jsonb), '[]'::jsonb, 'an empty list is fine');
select ok(has_function_privilege('smd_worker', 'app.apply_alert_actions(text, jsonb)', 'execute'), 'the worker role can execute it');
select ok(not has_function_privilege('smd_api', 'app.apply_alert_actions(text, jsonb)', 'execute'), 'the API role cannot');
select ok(not has_function_privilege('anon', 'app.apply_alert_actions(text, jsonb)', 'execute'), 'anon cannot');
select ok(not has_function_privilege('authenticated', 'app.apply_alert_actions(text, jsonb)', 'execute'), 'a signed-in user cannot');
select ok(not has_function_privilege('smd_worker', 'app.alert_log(bigint, text, text, text, jsonb, text)', 'execute'), 'the history helper is private');
select ok(not has_function_privilege('smd_worker', 'app.alert_clear(bigint, integer, jsonb)', 'execute'), 'the clear helper is private');

-- ---------------------------------------------------------------------------------------------
-- Open
-- ---------------------------------------------------------------------------------------------
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"cpu_high","severity":"warning","rule_version":2,"evidence":{"avg":91}}'),
  'ok', 'a warning opens'
);
select is((select severity from app.alerts where machine_ip = '10.9.3.1' and rule_key = 'cpu_high'), 'warning', 'with that severity');
select is((select subject from app.alerts where machine_ip = '10.9.3.1' and rule_key = 'cpu_high'), '', 'the subject defaults to machine-wide');
select is((select rule_version from app.alerts where machine_ip = '10.9.3.1' and rule_key = 'cpu_high'), 2, 'the rule version is copied');
select is((select peak_severity from app.alerts where machine_ip = '10.9.3.1' and rule_key = 'cpu_high'), 'warning', 'the peak is the opening severity');
select is(
  (select count(*)::int from app.alert_events e join app.alerts a on a.id = e.alert_id
    where a.machine_ip = '10.9.3.1' and a.rule_key = 'cpu_high' and e.kind = 'opened' and e.to_severity = 'warning'),
  1, 'one opened event is recorded'
);
select is(
  (select count(*)::int from app.audit_log where action = 'alert.opened' and machine_ip = '10.9.3.1' and actor_type = 'system'),
  1, 'and one audit row by the system actor'
);
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"cpu_high","severity":"critical","evidence":{"avg":99}}'),
  'conflict', 'a second open alert for the same key is a conflict, never a duplicate'
);
select is((select count(*)::int from app.alerts where machine_ip = '10.9.3.1' and rule_key = 'cpu_high'), 1, 'still one alert');
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"disk_high","subject":"C:","severity":"critical","evidence":{"used_pct":96}}'),
  'ok', 'a disk alert opens for volume C:'
);
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"disk_high","subject":"D:","severity":"warning","evidence":{"used_pct":88}}'),
  'ok', 'and a second one for volume D: (two volumes, two alerts)'
);
select is(pg_temp.act('{"kind":"open","machine_ip":"10.9.3.2","rule_key":"cpu_high","severity":"warning","evidence":{}}'), 'invalid', 'empty evidence is invalid');
select is(pg_temp.act('{"kind":"open","machine_ip":"10.9.3.2","rule_key":"cpu_high","severity":"warning"}'), 'invalid', 'missing evidence is invalid');
select is(pg_temp.act('{"kind":"open","machine_ip":"not-an-ip","rule_key":"cpu_high","severity":"warning","evidence":{"a":1}}'), 'invalid', 'a bad address is invalid');
select is(pg_temp.act('{"kind":"open","machine_ip":"10.9.3.2","rule_key":"cpu_high","severity":"fatal","evidence":{"a":1}}'), 'invalid', 'a bad severity is invalid');
select is(pg_temp.act('{"kind":"open","machine_ip":"10.9.9.9","rule_key":"cpu_high","severity":"warning","evidence":{"a":1}}'), 'invalid', 'an unknown machine is invalid');
select is(pg_temp.act('{"kind":"explode","evidence":{"a":1}}'), 'invalid', 'an unknown kind is invalid');

-- ---------------------------------------------------------------------------------------------
-- Escalate and de-escalate, compare-and-set
-- ---------------------------------------------------------------------------------------------
create temp table ids on commit drop as
  select id, rule_key, subject from app.alerts where machine_ip = '10.9.3.1';
grant all on ids to public;

select is(
  pg_temp.act(format('{"kind":"escalate","alert_id":%s,"expected_severity":"critical","to_severity":"critical","evidence":{"avg":97}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'stale', 'a plan made against another severity is stale and changes nothing'
);
select is((select severity from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'warning', 'severity unchanged by the stale plan');

-- An admin acknowledges first.
select is(
  app.acknowledge_alert('10.9.3.1', (select id from ids where rule_key = 'cpu_high'), '00000000-0000-0000-0000-0000000ac001', 'req-ack-1') ->> 'outcome',
  'ok', 'an admin acknowledges the CPU alert'
);
select is(
  (select count(*)::int from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high') and kind = 'acknowledged'),
  1, 'the acknowledgement is in the history'
);
select is(
  (select evidence ->> 'acknowledged_by' from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high') and kind = 'acknowledged'),
  '00000000-0000-0000-0000-0000000ac001', 'with who acknowledged'
);

select is(
  pg_temp.act(format('{"kind":"escalate","alert_id":%s,"expected_severity":"warning","to_severity":"critical","evidence":{"avg":97}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'ok', 'a sustained critical escalates the acknowledged alert'
);
select is((select severity from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'critical', 'severity is critical');
select is((select peak_severity from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'critical', 'and so is the peak');
select is((select status from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'open', 'the acknowledgement was cleared: status is open again');
select ok(
  (select acknowledged_at is null and acknowledged_by is null from app.alerts where id = (select id from ids where rule_key = 'cpu_high')),
  'nobody is recorded as having acknowledged it'
);
select is(
  (select array_agg(kind order by id) from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high')),
  array['opened', 'acknowledged', 'ack_reset', 'escalated'],
  'the history reads opened, acknowledged, ack_reset, escalated'
);
select is(
  (select evidence ->> 'previous_acknowledged_by' from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high') and kind = 'ack_reset'),
  '00000000-0000-0000-0000-0000000ac001', 'the reset names who had acknowledged'
);
select is((select count(*)::int from app.audit_log where action = 'alert.ack_reset' and machine_ip = '10.9.3.1'), 1, 'the reset is audited');
select is((select count(*)::int from app.audit_log where action = 'alert.escalated' and machine_ip = '10.9.3.1'), 1, 'and so is the escalation');
select is((select evidence ->> 'avg' from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), '97', 'the evidence is the latest');

select is(
  pg_temp.act(format('{"kind":"escalate","alert_id":%s,"expected_severity":"critical","to_severity":"warning","evidence":{"a":1}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'invalid', 'escalating downwards is invalid'
);
select is(
  pg_temp.act(format('{"kind":"deescalate","alert_id":%s,"expected_severity":"critical","to_severity":"warning","evidence":{"avg":90}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'ok', 'a de-escalation to warning works'
);
select is((select severity from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'warning', 'severity is warning again');
select is((select peak_severity from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'critical', 'the peak stays critical');
select is((select count(*)::int from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high') and kind = 'deescalated'), 1, 'the de-escalation is in the history');

-- A de-escalation or a clear leaves an acknowledgement alone.
select app.acknowledge_alert('10.9.3.1', (select id from ids where rule_key = 'cpu_high'), '00000000-0000-0000-0000-0000000ac001', 'req-ack-2');
select is(
  pg_temp.act(format('{"kind":"escalate","alert_id":%s,"expected_severity":"warning","to_severity":"critical","evidence":{"avg":98}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'ok', 'a second escalation (acknowledged again) works'
);
select is(
  (select count(*)::int from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high') and kind = 'ack_reset'),
  2, 'and resets the acknowledgement a second time'
);

-- ---------------------------------------------------------------------------------------------
-- Clear and cooldown
-- ---------------------------------------------------------------------------------------------
select is(
  pg_temp.act(format('{"kind":"clear","alert_id":%s,"expected_severity":"warning","cooldown_seconds":900,"evidence":{"avg":50}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'stale', 'a clear planned against the wrong severity is stale'
);
select is(
  pg_temp.act(format('{"kind":"clear","alert_id":%s,"expected_severity":"critical","cooldown_seconds":900,"evidence":{"avg":50}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'ok', 'a clear works'
);
select is((select status from app.alerts where id = (select id from ids where rule_key = 'cpu_high')), 'cleared', 'the alert is cleared');
select ok(
  (select cooldown_until > now() + interval '14 minutes' and cooldown_until <= now() + interval '15 minutes'
     from app.alerts where id = (select id from ids where rule_key = 'cpu_high')),
  'the cooldown runs 15 minutes'
);
select is((select count(*)::int from app.audit_log where action = 'alert.cleared' and machine_ip = '10.9.3.1'), 1, 'the clear is audited');
select is(
  pg_temp.act(format('{"kind":"clear","alert_id":%s,"expected_severity":"critical","cooldown_seconds":900,"evidence":{"avg":50}}',
                     (select id from ids where rule_key = 'cpu_high'))),
  'stale', 'clearing again is stale (the second cycle changes nothing)'
);

select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"cpu_high","severity":"warning","evidence":{"avg":91}}'),
  'cooldown', 'a warning inside the cooldown of a critical-peak alert does not open'
);
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"cpu_high","severity":"critical","evidence":{"avg":99}}'),
  'cooldown', 'neither does a critical (not more severe than the peak)'
);
select is(
  pg_temp.act(format('{"kind":"suppress","cleared_alert_id":%s,"severity":"warning","evidence":{"avg":91}}', (select id from ids where rule_key = 'cpu_high'))),
  'ok', 'the suppressed re-breach is noted'
);
select is(
  pg_temp.act(format('{"kind":"suppress","cleared_alert_id":%s,"severity":"warning","evidence":{"avg":91}}', (select id from ids where rule_key = 'cpu_high'))),
  'noop', 'and only once per cooldown'
);
select is(
  (select count(*)::int from app.alert_events where alert_id = (select id from ids where rule_key = 'cpu_high') and kind = 'suppressed_rebreach'),
  1, 'one suppressed_rebreach event'
);

-- After the cooldown, a persisting problem opens a new alert.
update app.alerts set cooldown_until = now() - interval '1 second' where id = (select id from ids where rule_key = 'cpu_high');
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"cpu_high","severity":"warning","evidence":{"avg":91}}'),
  'ok', 'once the cooldown ended a new alert opens'
);
select is(
  pg_temp.act(format('{"kind":"suppress","cleared_alert_id":%s,"severity":"warning","evidence":{"avg":91}}', (select id from ids where rule_key = 'cpu_high'))),
  'noop', 'nothing is suppressed after the cooldown'
);

-- A warning-peak alert: a critical re-breach inside the cooldown bypasses it.
select is(pg_temp.act(format('{"kind":"clear","alert_id":%s,"expected_severity":"warning","cooldown_seconds":900,"evidence":{"avg":50}}',
                          (select id from app.alerts where machine_ip = '10.9.3.1' and rule_key = 'disk_high' and subject = 'D:'))), 'ok', 'the D: warning-peak alert clears');
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"disk_high","subject":"D:","severity":"critical","evidence":{"used_pct":97}}'),
  'ok', 'a critical re-breach is more severe than a warning-peak alert and opens inside its cooldown'
);
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.1","rule_key":"disk_high","subject":"C:","severity":"critical","evidence":{"used_pct":97}}'),
  'conflict', 'the C: alert is still open, so a new open is a conflict'
);

-- ---------------------------------------------------------------------------------------------
-- Offline: clears after two healthy cycles, once per cycle
-- ---------------------------------------------------------------------------------------------
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.3.2","rule_key":"offline","severity":"critical","evidence":{"heartbeat_age_seconds":120}}'),
  'ok', 'an offline alert opens'
);
create temp table off_id on commit drop as select id from app.alerts where machine_ip = '10.9.3.2' and rule_key = 'offline';
grant all on off_id to public;

select is(
  pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"heartbeat_age_seconds":3}}', (select id from off_id))),
  'ok', 'the first healthy cycle counts'
);
select is((select clear_streak from app.alerts where id = (select id from off_id))::int, 1, 'the streak is 1');
select is((select status from app.alerts where id = (select id from off_id)), 'open', 'and the alert is still open');
select is(
  pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"heartbeat_age_seconds":3}}', (select id from off_id))),
  'noop', 'a repeated cycle inside the same 15 seconds counts once'
);
select is((select clear_streak from app.alerts where id = (select id from off_id))::int, 1, 'the streak is still 1');

update app.alerts set last_evaluated_at = now() - interval '20 seconds' where id = (select id from off_id);
select is(
  pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":false,"clear_points":2,"cooldown_seconds":900,"evidence":{"heartbeat_age_seconds":80}}', (select id from off_id))),
  'ok', 'a quiet cycle in between'
);
select is((select clear_streak from app.alerts where id = (select id from off_id))::int, 0, 'resets the streak');

update app.alerts set last_evaluated_at = now() - interval '20 seconds' where id = (select id from off_id);
select is(pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"heartbeat_age_seconds":3}}', (select id from off_id))), 'ok', 'a healthy cycle after a reset starts a new streak');
update app.alerts set last_evaluated_at = now() - interval '20 seconds' where id = (select id from off_id);
select is(
  pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"heartbeat_age_seconds":3}}', (select id from off_id))),
  'ok', 'the second consecutive healthy cycle'
);
select is((select status from app.alerts where id = (select id from off_id)), 'cleared', 'clears the offline alert');
select ok((select cooldown_until is not null from app.alerts where id = (select id from off_id)), 'with a cooldown');
select is(
  pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"heartbeat_age_seconds":3}}', (select id from off_id))),
  'stale', 'a tick for a cleared alert is stale'
);
select is(
  pg_temp.act('{"kind":"offline_tick","alert_id":999999999,"healthy":true,"evidence":{"a":1}}'),
  'stale', 'a tick for an unknown alert is stale'
);

-- ---------------------------------------------------------------------------------------------
-- Several actions in one call: results in order, one bad action does not stop the others
-- ---------------------------------------------------------------------------------------------
select is(
  app.apply_alert_actions('holder-a', '[
    {"kind":"open","machine_ip":"10.9.3.2","rule_key":"ram_high","severity":"warning","evidence":{"avg":90}},
    {"kind":"explode","evidence":{"a":1}},
    {"kind":"open","machine_ip":"10.9.3.2","rule_key":"gpu_high","subject":"0","severity":"warning","evidence":{"avg":95}}
  ]'::jsonb),
  '[{"i":1,"outcome":"ok"},{"i":2,"outcome":"invalid"},{"i":3,"outcome":"ok"}]'::jsonb,
  'results come back in order and an invalid action does not block its neighbours'
);

-- The lease expiring stops writes.
update app.evaluator_lease set expires_at = now() - interval '1 second' where singleton;
select throws_ok(
  $$select app.apply_alert_actions('holder-a', '[]'::jsonb)$$,
  '42501', null, 'an expired lease cannot write'
);

select * from finish();
rollback;
