-- SMD-17 (E2-8): tests for alert rules, alerts and recommendations.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(38);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional).
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000e1');
insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-0000000000e1', 'admin');
insert into app.machines (ip_address, os_family) values ('10.6.0.1', 'linux'), ('10.6.0.2', 'linux');

-- ---------------------------------------------------------------------------------------------
-- AC6: the seeded rules match decision J.
-- ---------------------------------------------------------------------------------------------
select is(
  (select row(warning_threshold, critical_threshold, window_seconds)::text from app.alert_rules where rule_key = 'cpu_high'),
  '(85,95,300)', 'AC6: CPU is 85 / 95 sustained for 5 minutes'
);
select is(
  (select row(warning_threshold, critical_threshold, window_seconds)::text from app.alert_rules where rule_key = 'ram_high'),
  '(85,95,300)', 'AC6: RAM is 85 / 95 sustained for 5 minutes'
);
select is(
  (select row(warning_threshold, critical_threshold, window_seconds)::text from app.alert_rules where rule_key = 'disk_high'),
  '(85,95,0)', 'AC6: disk is 85 / 95 with no window'
);
select is(
  (select row(warning_threshold, critical_threshold, window_seconds)::text from app.alert_rules where rule_key = 'gpu_high'),
  '(90,,300)', 'AC6: GPU is a 90 warning sustained for 5 minutes, with no critical level'
);
select is(
  (select row(critical_threshold, window_seconds)::text from app.alert_rules where rule_key = 'offline'),
  '(45,0)', 'AC6: offline fires at 45 seconds (three missed 15 s heartbeats)'
);
select is(
  (select row(clear_points, cooldown_seconds)::text from app.alert_rules where rule_key = 'cpu_high'),
  '(5,900)', 'AC6: hysteresis is 5 points and the cooldown is 15 minutes'
);
select is((select count(*)::int from app.alert_rules), 5, 'exactly the five default rules exist');
select throws_ok(
  $$insert into app.alert_rules (rule_key, metric, warning_threshold, critical_threshold, window_seconds)
    values ('bad_order', 'cpu_pct', 95, 85, 0)$$,
  '23514', null, 'a warning threshold must be below the critical threshold'
);
select throws_ok(
  $$insert into app.alert_rules (rule_key, metric, window_seconds) values ('no_threshold', 'cpu_pct', 0)$$,
  '23514', null, 'a rule needs at least one threshold'
);

-- ---------------------------------------------------------------------------------------------
-- AC1: one open alert per (machine, rule).
-- ---------------------------------------------------------------------------------------------
insert into app.alerts (id, machine_ip, rule_key, severity, evidence)
overriding system value
values (900001, '10.6.0.1', 'cpu_high', 'warning', '{"cpu_pct_avg_5m": 88.2}');
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.1', 'cpu_high', 'critical', '{"cpu_pct_avg_5m": 97}')$$,
  '23505', null, 'AC1: a second open alert for the same machine and rule is rejected'
);
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.1', 'ram_high', 'warning', '{"mem_used_pct_avg_5m": 86}')$$,
  'a different rule on the same machine is fine'
);
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'cpu_high', 'warning', '{"cpu_pct_avg_5m": 86}')$$,
  'the same rule on a different machine is fine'
);

-- ---------------------------------------------------------------------------------------------
-- AC4: acknowledging records user and time and the alert stays open (still blocks duplicates).
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$update app.alerts set status = 'acknowledged' where id = 900001$$,
  '23514', null, 'acknowledging requires the acknowledging user and time'
);
select throws_ok(
  $$update app.alerts set acknowledged_at = now() where id = 900001$$,
  '23514', null, 'an acknowledgement time without a user is rejected'
);
select lives_ok(
  $$update app.alerts
       set status = 'acknowledged', acknowledged_at = now(), acknowledged_by = '00000000-0000-0000-0000-0000000000e1'
     where id = 900001$$,
  'AC4: an alert can be acknowledged'
);
select is(
  (select row(status, acknowledged_by is not null, acknowledged_at is not null, cleared_at is null)::text
     from app.alerts where id = 900001),
  '(acknowledged,t,t,t)',
  'AC4: user and time are recorded and the alert is not cleared'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.1', 'cpu_high', 'warning', '{"cpu_pct_avg_5m": 90}')$$,
  '23505', null, 'AC4: an acknowledged alert still counts as open (a duplicate is rejected)'
);
select throws_ok(
  $$update app.alerts set status = 'open' where id = 900001$$,
  '23514', null, 'an acknowledged alert cannot be moved back to open without clearing its acknowledgement'
);

-- ---------------------------------------------------------------------------------------------
-- AC2: after a clear, a new open alert for the same pair succeeds.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$update app.alerts set status = 'cleared' where id = 900001$$,
  '23514', null, 'clearing requires cleared_at'
);
select lives_ok(
  $$update app.alerts set status = 'cleared', cleared_at = now(), cooldown_until = now() + interval '15 minutes'
     where id = 900001$$,
  'an alert can be cleared'
);
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.1', 'cpu_high', 'critical', '{"cpu_pct_avg_5m": 96}')$$,
  'AC2: a new open alert for the same machine and rule succeeds after the old one is cleared'
);
select is(
  (select count(*)::int from app.alerts where machine_ip = '10.6.0.1' and rule_key = 'cpu_high'),
  2,
  'AC2: the cleared alert is kept as history next to the new one'
);
select is(
  (select acknowledged_by from app.alerts where id = 900001),
  '00000000-0000-0000-0000-0000000000e1'::uuid,
  'the cleared alert keeps who acknowledged it'
);

-- ---------------------------------------------------------------------------------------------
-- AC3: only warning and critical severities.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'disk_high', 'info', '{"x": 1}')$$,
  '23514', null, 'AC3: severity "info" is rejected'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'disk_high', 'fatal', '{"x": 1}')$$,
  '23514', null, 'AC3: severity "fatal" is rejected'
);
select lives_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'disk_high', 'critical', '{"disk_used_pct_max": 96}')$$,
  'AC3: severity "critical" is accepted'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'gpu_high', 'warning', '{}')$$,
  '23514', null, 'an alert must carry its evidence (an empty object is rejected)'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'gpu_high', 'warning', '[1,2]')$$,
  '23514', null, 'alert evidence must be a JSON object'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: a recommendation references its triggering alert and contains the evidence.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$insert into app.recommendations (machine_ip, alert_id, rule_key, title, detail, evidence)
    values ('10.6.0.1', 900001, 'cpu_high', 'Investigate sustained CPU use',
            'CPU stayed above 85 % for 5 minutes. Check the top processes.', '{"cpu_pct_avg_5m": 88.2, "threshold": 85}')$$,
  'AC5: a recommendation can reference its alert and carry the evidence'
);
select throws_ok(
  $$insert into app.recommendations (machine_ip, alert_id, rule_key, title, evidence)
    values ('10.6.0.1', 900001, 'cpu_high', 'No evidence', '{}')$$,
  '23514', null, 'AC5: a recommendation without evidence is rejected'
);
select throws_ok(
  $$insert into app.recommendations (machine_ip, alert_id, rule_key, title, evidence)
    values ('10.6.0.1', 999999, 'cpu_high', 'Ghost alert', '{"x": 1}')$$,
  '23503', null, 'AC5: a recommendation for an alert that does not exist is rejected'
);
select throws_ok(
  $$insert into app.recommendations (machine_ip, alert_id, rule_key, title, evidence)
    values ('10.6.0.2', 900001, 'cpu_high', 'Wrong machine', '{"x": 1}')$$,
  '23503', null, 'AC5: a recommendation cannot link an alert that belongs to another machine'
);
select lives_ok(
  $$insert into app.recommendations (machine_ip, rule_key, title, evidence)
    values ('10.6.0.2', 'disk_high', 'Free disk space', '{"disk_used_pct_max": 96}')$$,
  'a recommendation without an alert link is allowed (the link is optional)'
);
select throws_ok(
  $$delete from app.alerts where id = 900001$$,
  '23503', null, 'an alert that has recommendations cannot be deleted (RESTRICT)'
);

-- ---------------------------------------------------------------------------------------------
-- Foreign keys and access.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.99.99.99', 'cpu_high', 'warning', '{"x": 1}')$$,
  '23503', null, 'an alert for an unregistered IP is rejected'
);
select throws_ok(
  $$insert into app.alerts (machine_ip, rule_key, severity, evidence)
    values ('10.6.0.2', 'no_such_rule', 'warning', '{"x": 1}')$$,
  '23503', null, 'an alert for an unknown rule is rejected'
);
select ok(
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('app.alert_rules'::regclass, 'app.alerts'::regclass, 'app.recommendations'::regclass)),
  'row level security is enabled on the three alert tables'
);
select ok(
  not has_table_privilege('anon', 'app.alerts', 'select')
    and not has_table_privilege('authenticated', 'app.alerts', 'select')
    and not has_table_privilege('authenticated', 'app.alert_rules', 'select')
    and not has_table_privilege('authenticated', 'app.recommendations', 'select'),
  'anon and authenticated cannot read alerts, rules or recommendations'
);

select * from finish();
rollback;
