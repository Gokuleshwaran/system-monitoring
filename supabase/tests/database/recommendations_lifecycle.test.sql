-- SMD-123 and SMD-124 (E9-11, E9-12): recommendations written with the alert change, one per alert and severity,
-- superseded on a new severity, resolved on a clear and kept. Rolled back.
begin;

select * from no_plan();

insert into app.machines (ip_address, os_family) values ('10.9.4.1', 'linux');
select ok(app.acquire_evaluator_lease('holder-r', 45), 'the evaluator takes the lease');

create function pg_temp.act(j jsonb) returns text language sql as
  $$ select app.apply_alert_actions('holder-r', jsonb_build_array(j)) -> 0 ->> 'outcome' $$;
create function pg_temp.act(t text) returns text language sql as $$ select pg_temp.act(t::jsonb) $$;

-- Open with a recommendation.
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.4.1","rule_key":"cpu_high","severity":"warning","evidence":{"avg":91},
                "recommendation":{"title":"High CPU use on 10.9.4.1","detail":"Top processes: build","evidence":{"process_data":"available"}}}'),
  'ok', 'an alert opens with its recommendation'
);
create temp table a1 on commit drop as select id from app.alerts where machine_ip = '10.9.4.1' and rule_key = 'cpu_high';
grant all on a1 to public;

select is((select count(*)::int from app.recommendations where alert_id = (select id from a1)), 1, 'one recommendation is stored');
select is((select severity from app.recommendations where alert_id = (select id from a1)), 'warning', 'with the severity of the alert');
select is((select title from app.recommendations where alert_id = (select id from a1)), 'High CPU use on 10.9.4.1', 'the rendered title is stored');
select is((select host(machine_ip) from app.recommendations where alert_id = (select id from a1)), '10.9.4.1', 'for the alert''s machine');
select ok((select superseded_by is null and resolved_at is null from app.recommendations where alert_id = (select id from a1)), 'current and unresolved');

-- Not regenerated: the unique index and the conflict rule keep one per alert and severity.
select throws_ok(
  format($$insert into app.recommendations (machine_ip, alert_id, rule_key, severity, title, evidence)
           values ('10.9.4.1', %s, 'cpu_high', 'warning', 'dup', '{"a":1}')$$, (select id from a1)),
  '23505', null, 'a second warning recommendation for the same alert is refused by the index'
);

-- Escalation: a new critical entry supersedes the warning one.
select is(
  pg_temp.act(format('{"kind":"escalate","alert_id":%s,"expected_severity":"warning","to_severity":"critical","machine_ip":"10.9.4.1","rule_key":"cpu_high","subject":"",
                      "evidence":{"avg":98},"recommendation":{"title":"High CPU use (critical)","detail":"d","evidence":{"x":1}}}', (select id from a1))),
  'ok', 'an escalation carries a new recommendation'
);
select is((select count(*)::int from app.recommendations where alert_id = (select id from a1)), 2, 'both recommendations are kept');
select is(
  (select superseded_by from app.recommendations where alert_id = (select id from a1) and severity = 'warning'),
  (select id from app.recommendations where alert_id = (select id from a1) and severity = 'critical'),
  'the warning one points to the critical one'
);
select ok(
  (select superseded_by is null from app.recommendations where alert_id = (select id from a1) and severity = 'critical'),
  'the critical one is current'
);

-- Re-escalating to critical later does not duplicate it.
select is(
  pg_temp.act(format('{"kind":"deescalate","alert_id":%s,"expected_severity":"critical","to_severity":"warning","machine_ip":"10.9.4.1","rule_key":"cpu_high","subject":"","evidence":{"avg":90}}', (select id from a1))),
  'ok', 'a de-escalation (no recommendation attached)'
);
select is((select count(*)::int from app.recommendations where alert_id = (select id from a1)), 2, 'does not add a recommendation');
select is(
  pg_temp.act(format('{"kind":"escalate","alert_id":%s,"expected_severity":"warning","to_severity":"critical","machine_ip":"10.9.4.1","rule_key":"cpu_high","subject":"",
                      "evidence":{"avg":99},"recommendation":{"title":"again","detail":"d","evidence":{"x":1}}}', (select id from a1))),
  'ok', 'a second escalation to critical'
);
select is((select count(*)::int from app.recommendations where alert_id = (select id from a1)), 2, 'does not duplicate the critical recommendation');
select is((select title from app.recommendations where alert_id = (select id from a1) and severity = 'critical'), 'High CPU use (critical)', 'the first one stays as it was');

-- A bad recommendation never blocks the alert.
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.4.1","rule_key":"ram_high","severity":"warning","evidence":{"avg":90},
                "recommendation":{"title":"","detail":"d","evidence":{"x":1}}}'),
  'ok', 'an alert with an invalid recommendation (empty title) still opens'
);
select is((select count(*)::int from app.recommendations where rule_key = 'ram_high'), 0, 'and stores no recommendation');
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.4.1","rule_key":"disk_high","subject":"C:","severity":"warning","evidence":{"used":88},
                "recommendation":"not an object"}'),
  'ok', 'a recommendation that is not an object is ignored'
);
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.4.1","rule_key":"gpu_high","subject":"0","severity":"warning","evidence":{"avg":95}}'),
  'ok', 'an alert without a recommendation still opens'
);
select is((select count(*)::int from app.recommendations where rule_key in ('disk_high', 'gpu_high')), 0, 'and none is invented');

-- Clear: recommendations are resolved and kept.
select is(
  pg_temp.act(format('{"kind":"clear","alert_id":%s,"expected_severity":"critical","cooldown_seconds":900,"evidence":{"avg":50}}', (select id from a1))),
  'ok', 'the alert clears'
);
select is(
  (select count(*)::int from app.recommendations where alert_id = (select id from a1) and resolved_at is not null),
  2, 'both recommendations are resolved'
);
select is((select count(*)::int from app.recommendations where alert_id = (select id from a1)), 2, 'and kept');

-- Offline clear through the streak resolves too.
select is(
  pg_temp.act('{"kind":"open","machine_ip":"10.9.4.1","rule_key":"offline","severity":"critical","evidence":{"heartbeat_age_seconds":90},
                "recommendation":{"title":"No heartbeat","detail":"d","evidence":{"x":1}}}'),
  'ok', 'an offline alert opens with its recommendation'
);
create temp table off1 on commit drop as select id from app.alerts where machine_ip = '10.9.4.1' and rule_key = 'offline';
grant all on off1 to public;
select is(pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"a":1}}', (select id from off1))), 'ok', 'first healthy cycle');
update app.alerts set last_evaluated_at = now() - interval '20 seconds' where id = (select id from off1);
select is(pg_temp.act(format('{"kind":"offline_tick","alert_id":%s,"healthy":true,"clear_points":2,"cooldown_seconds":900,"evidence":{"a":1}}', (select id from off1))), 'ok', 'second healthy cycle clears it');
select ok((select resolved_at is not null from app.recommendations where alert_id = (select id from off1)), 'and resolves its recommendation');

-- The existing read paths see the history (D10 and D11 read the table).
select is((select count(*)::int from app.recommendations where machine_ip = '10.9.4.1' and alert_id is not null), 3, 'three recommendations in the machine history');

select * from finish();
rollback;
