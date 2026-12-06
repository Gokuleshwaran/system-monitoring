-- SMD-114 and SMD-116 (E9-2, E9-4): the analytics schema: rule versions, the alert subject key and peak severity,
-- the alert history, recommendation severity, the agent queue columns and the evaluator lease.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
-- `no_plan()` is used on purpose: the test counts itself and `finish()` reports any failure.
begin;

select * from no_plan();

insert into app.machines (ip_address, os_family) values ('10.9.2.1', 'linux'), ('10.9.2.2', 'linux');

-- ---------------------------------------------------------------------------------------------
-- Rules: version trigger and subject kinds
-- ---------------------------------------------------------------------------------------------
create temp table v0 on commit drop as
  select version from app.alert_rules where rule_key = 'cpu_high';

select is((select subject_kind from app.alert_rules where rule_key = 'cpu_high'), 'machine', 'CPU is a machine-wide rule');
select is((select subject_kind from app.alert_rules where rule_key = 'ram_high'), 'machine', 'RAM is a machine-wide rule');
select is((select subject_kind from app.alert_rules where rule_key = 'offline'), 'machine', 'offline is a machine-wide rule');
select is((select subject_kind from app.alert_rules where rule_key = 'disk_high'), 'volume', 'disk is evaluated per volume');
select is((select subject_kind from app.alert_rules where rule_key = 'gpu_high'), 'gpu', 'GPU is evaluated per GPU');
select is((select metric from app.alert_rules where rule_key = 'disk_high'), 'disk_used_pct', 'the disk rule reads the per-volume percentage');
select throws_ok(
  $$update app.alert_rules set subject_kind = 'rack' where rule_key = 'cpu_high'$$,
  '23514', null, 'an unknown subject kind is rejected'
);

update app.alert_rules set warning_threshold = 80 where rule_key = 'cpu_high';
select is(
  (select version from app.alert_rules where rule_key = 'cpu_high'),
  (select version from v0) + 1,
  'a real change of a rule increases its version'
);
update app.alert_rules set warning_threshold = 80 where rule_key = 'cpu_high';
select is(
  (select version from app.alert_rules where rule_key = 'cpu_high'),
  (select version from v0) + 1,
  'an update that changes nothing leaves the version alone'
);
update app.alert_rules set warning_threshold = 82, cooldown_seconds = 600 where rule_key = 'cpu_high';
select is(
  (select version from app.alert_rules where rule_key = 'cpu_high'),
  (select version from v0) + 2,
  'several fields changed together are one version'
);

-- ---------------------------------------------------------------------------------------------
-- Alerts: subject key, version, peak severity, counters
-- ---------------------------------------------------------------------------------------------
insert into app.alerts (machine_ip, rule_key, severity, evidence)
  values ('10.9.2.1', 'cpu_high', 'warning', '{"avg": 90}');
select is((select subject from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'), '', 'a machine-wide alert has the empty subject');
select is((select rule_version from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'), 1, 'an alert carries a rule version (default 1)');
select is((select clear_streak from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high')::int, 0, 'the clear streak starts at 0');
select is((select peak_severity from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'), 'warning', 'the peak of a new warning is warning');
update app.alerts set severity = 'critical' where machine_ip = '10.9.2.1' and rule_key = 'cpu_high';
select is((select peak_severity from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'), 'critical', 'escalating raises the peak');
update app.alerts set severity = 'warning' where machine_ip = '10.9.2.1' and rule_key = 'cpu_high';
select is((select peak_severity from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'), 'critical', 'de-escalating never lowers the peak');
update app.alerts set peak_severity = 'warning' where machine_ip = '10.9.2.1' and rule_key = 'cpu_high';
select is((select peak_severity from app.alerts where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'), 'critical', 'a writer cannot lower the peak');

insert into app.alerts (machine_ip, rule_key, severity, evidence)
  values ('10.9.2.2', 'cpu_high', 'critical', '{"avg": 99}');
select is((select peak_severity from app.alerts where machine_ip = '10.9.2.2' and rule_key = 'cpu_high'), 'critical', 'the peak of a new critical is critical');

select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence) values ('10.9.2.1', 'cpu_high', 'warning', '{"avg": 91}')$$,
  '23505', null, 'a second open alert for the same machine, rule and subject is rejected'
);
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, subject, severity, evidence) values ('10.9.2.1', 'disk_high', 'C:', 'warning', '{"used_pct": 88}')$$,
  'a disk alert for volume C: opens'
);
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, subject, severity, evidence) values ('10.9.2.1', 'disk_high', 'D:', 'critical', '{"used_pct": 97}')$$,
  'a second disk alert for volume D: of the same machine opens (a different subject)'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, subject, severity, evidence) values ('10.9.2.1', 'disk_high', 'C:', 'warning', '{"used_pct": 89}')$$,
  '23505', null, 'a second open alert for the same volume is rejected'
);
update app.alerts set status = 'cleared', cleared_at = now(), cooldown_until = now() + interval '15 minutes'
 where machine_ip = '10.9.2.1' and rule_key = 'disk_high' and subject = 'C:';
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, subject, severity, evidence) values ('10.9.2.1', 'disk_high', 'C:', 'warning', '{"used_pct": 90}')$$,
  'once the alert of a volume is cleared a new one can open for it'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, subject, severity, evidence)
    values ('10.9.2.2', 'disk_high', repeat('x', 129), 'warning', '{"used_pct": 90}')$$,
  '23514', null, 'a subject longer than 128 characters is rejected'
);
select throws_ok(
  $$update app.alerts set clear_streak = -1 where machine_ip = '10.9.2.1' and rule_key = 'cpu_high'$$,
  '23514', null, 'the clear streak cannot be negative'
);
select ok(
  exists (select 1 from pg_indexes
           where schemaname = 'app' and indexname = 'alerts_one_open_per_machine_rule'
             and indexdef like '%UNIQUE%' and indexdef like '%subject%'),
  'the one-open-alert index includes the subject'
);

-- ---------------------------------------------------------------------------------------------
-- alert_events
-- ---------------------------------------------------------------------------------------------
create temp table the_alert on commit drop as
  select id from app.alerts where machine_ip = '10.9.2.2' and rule_key = 'cpu_high';

select lives_ok(
  $$insert into app.alert_events (alert_id, kind, to_severity, evidence)
    select id, 'opened', 'critical', '{"avg": 99}' from the_alert$$,
  'an opened event is recorded'
);
select lives_ok(
  $$insert into app.alert_events (alert_id, kind, from_severity, to_severity)
    select id, 'deescalated', 'critical', 'warning' from the_alert$$,
  'a de-escalation is recorded without evidence'
);
select throws_ok(
  $$insert into app.alert_events (alert_id, kind) select id, 'exploded' from the_alert$$,
  '23514', null, 'an unknown event kind is rejected'
);
select throws_ok(
  $$insert into app.alert_events (alert_id, kind, to_severity) select id, 'opened', 'fatal' from the_alert$$,
  '23514', null, 'an unknown severity is rejected'
);
select throws_ok(
  $$insert into app.alert_events (alert_id, kind, evidence) select id, 'opened', '[1]'::jsonb from the_alert$$,
  '23514', null, 'the evidence of an event must be an object'
);
select throws_ok(
  $$insert into app.alert_events (alert_id, kind) values (999999999, 'opened')$$,
  '23503', null, 'an event needs an existing alert'
);
select is((select count(*)::int from app.alert_events where alert_id = (select id from the_alert)), 2, 'both valid events are stored');
delete from app.alerts where id = (select id from the_alert);
select is((select count(*)::int from app.alert_events where alert_id = (select id from the_alert)), 0, 'the history is deleted with its alert');

-- ---------------------------------------------------------------------------------------------
-- recommendations
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.recommendations (machine_ip, rule_key, title, evidence, severity)
    values ('10.9.2.1', 'cpu_high', 'x', '{"a": 1}', 'info')$$,
  '23514', null, 'an unknown recommendation severity is rejected'
);
insert into app.recommendations (machine_ip, rule_key, title, evidence, severity)
  values ('10.9.2.1', 'cpu_high', 'High CPU', '{"a": 1}', 'warning');
select throws_ok(
  $$update app.recommendations set superseded_by = id where machine_ip = '10.9.2.1' and title = 'High CPU'$$,
  '23514', null, 'a recommendation cannot supersede itself'
);
select lives_ok(
  $$insert into app.recommendations (machine_ip, rule_key, title, evidence) values ('10.9.2.1', 'cpu_high', 'No severity yet', '{"a": 1}')$$,
  'a recommendation without a severity (written before E9) is still valid'
);

-- ---------------------------------------------------------------------------------------------
-- agents: the queue columns
-- ---------------------------------------------------------------------------------------------
insert into app.agents (agent_id, credential_hash) values
  ('00000000-0000-0000-0000-0000000a9a01', repeat('a', 64)),
  ('00000000-0000-0000-0000-0000000a9a02', repeat('b', 64));
update app.agents set status = 'revoked', revoked_at = now() where agent_id = '00000000-0000-0000-0000-0000000a9a02';

select app.record_agent_queue('00000000-0000-0000-0000-0000000a9a01', 7, '2026-12-06T10:00:00Z');
select is((select last_queue_depth from app.agents where agent_id = '00000000-0000-0000-0000-0000000a9a01'), 7, 'the queue depth is recorded');
select is((select last_queue_oldest_at from app.agents where agent_id = '00000000-0000-0000-0000-0000000a9a01'), '2026-12-06T10:00:00Z'::timestamptz, 'and the oldest sample time');
select app.record_agent_queue('00000000-0000-0000-0000-0000000a9a01', -5, null);
select is((select last_queue_depth from app.agents where agent_id = '00000000-0000-0000-0000-0000000a9a01'), 0, 'a negative depth is stored as 0');
select ok((select last_queue_oldest_at is null from app.agents where agent_id = '00000000-0000-0000-0000-0000000a9a01'), 'an empty queue has no oldest sample');
select app.record_agent_queue('00000000-0000-0000-0000-0000000a9a02', 9, null);
select ok((select last_queue_depth is null from app.agents where agent_id = '00000000-0000-0000-0000-0000000a9a02'), 'a revoked agent is not written');
select ok(not has_function_privilege('anon', 'app.record_agent_queue(uuid, integer, timestamptz)', 'execute'), 'anon cannot record a queue');
select ok(has_function_privilege('smd_api', 'app.record_agent_queue(uuid, integer, timestamptz)', 'execute'), 'the API role can');

-- ---------------------------------------------------------------------------------------------
-- The evaluator lease
-- ---------------------------------------------------------------------------------------------
select is((select count(*)::int from app.evaluator_lease), 1, 'there is exactly one lease row');
select is((select holder from app.evaluator_lease), null, 'it starts free');
select is(app.acquire_evaluator_lease('holder-a', 45), true, 'a free lease is acquired');
select is((select holder from app.evaluator_lease), 'holder-a', 'and held by the acquirer');
select is(app.acquire_evaluator_lease('holder-b', 45), false, 'a second holder cannot take a valid lease');
select is(app.acquire_evaluator_lease('holder-a', 45), true, 'the holder renews it');
select is((select holder from app.evaluator_lease), 'holder-a', 'it is still held by the first holder');
select is(app.release_evaluator_lease('holder-b'), false, 'a holder that does not hold it cannot release it');
update app.evaluator_lease set expires_at = now() - interval '1 second';
select is(app.acquire_evaluator_lease('holder-b', 45), true, 'an expired lease is taken over');
select is((select holder from app.evaluator_lease), 'holder-b', 'and now held by the new holder');
select is(app.acquire_evaluator_lease('holder-a', 45), false, 'the old holder cannot take it back while it is valid');
select is(app.release_evaluator_lease('holder-b'), true, 'the holder releases it');
select is((select holder from app.evaluator_lease), null, 'a released lease is free');
select is(app.acquire_evaluator_lease('holder-a', 45), true, 'and can be acquired again');
select throws_ok($$select app.acquire_evaluator_lease('', 45)$$, '22023', null, 'an empty holder is refused');
select throws_ok($$select app.acquire_evaluator_lease(repeat('x', 129), 45)$$, '22023', null, 'a very long holder is refused');
select throws_ok($$select app.acquire_evaluator_lease('h', 4)$$, '22023', null, 'a lease under 5 seconds is refused');
select throws_ok($$select app.acquire_evaluator_lease('h', 301)$$, '22023', null, 'a lease over 300 seconds is refused');
select ok(not has_function_privilege('anon', 'app.acquire_evaluator_lease(text, integer)', 'execute'), 'anon cannot take the lease');
select ok(not has_function_privilege('authenticated', 'app.release_evaluator_lease(text)', 'execute'), 'a signed-in user cannot release it');
select ok(not has_function_privilege('smd_api', 'app.acquire_evaluator_lease(text, integer)', 'execute'), 'the API role cannot take the lease');
select ok((select relrowsecurity from pg_class where oid = 'app.evaluator_lease'::regclass), 'row level security is on for the lease');
select ok((select relrowsecurity from pg_class where oid = 'app.alert_events'::regclass), 'row level security is on for the alert history');

select * from finish();
rollback;
