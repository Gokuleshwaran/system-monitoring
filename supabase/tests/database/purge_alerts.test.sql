-- SMD-172 (E2-13): tests for purging closed alerts and their recommendations.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
-- Every job call takes a fake "now": 2027-12-15 12:00 UTC, so with the default 45 days the cutoff is
-- 2027-10-31 12:00 UTC.
begin;

select plan(47);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional).
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values ('00000000-0000-0000-0000-00000000da01'), ('00000000-0000-0000-0000-00000000da02');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-00000000da01', 'admin'),
  ('00000000-0000-0000-0000-00000000da02', 'viewer');
insert into app.machines (ip_address, os_family) values ('10.12.0.1', 'linux'), ('10.12.0.2', 'linux');

insert into app.alerts (id, machine_ip, rule_key, severity, status, opened_at, acknowledged_at, acknowledged_by, cleared_at, evidence)
overriding system value values
  -- cleared and old: purged
  (901201, '10.12.0.1', 'cpu_high',  'warning',  'cleared', '2027-10-01T00:00:00Z', null, null, '2027-10-30T00:00:00Z', '{"v": 1}'),
  -- cleared one second before the cutoff: purged
  (901202, '10.12.0.1', 'ram_high',  'warning',  'cleared', '2027-10-01T00:00:00Z', null, null, '2027-10-31T11:59:59Z', '{"v": 2}'),
  -- cleared exactly at the cutoff: kept (the rule is "older than")
  (901203, '10.12.0.1', 'disk_high', 'warning',  'cleared', '2027-10-01T00:00:00Z', null, null, '2027-10-31T12:00:00Z', '{"v": 3}'),
  -- cleared recently: kept
  (901204, '10.12.0.2', 'cpu_high',  'warning',  'cleared', '2027-10-01T00:00:00Z', null, null, '2027-11-01T00:00:00Z', '{"v": 4}'),
  -- open for years: kept
  (901205, '10.12.0.2', 'ram_high',  'critical', 'open',    '2020-01-01T00:00:00Z', null, null, null, '{"v": 5}'),
  -- acknowledged for years: kept (still open)
  (901206, '10.12.0.2', 'disk_high', 'critical', 'acknowledged', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z',
      '00000000-0000-0000-0000-00000000da01', null, '{"v": 6}'),
  -- cleared years ago: purged
  (901207, '10.12.0.2', 'gpu_high',  'warning',  'cleared', '2020-01-01T00:00:00Z', null, null, '2020-01-02T00:00:00Z', '{"v": 7}');

insert into app.recommendations (id, machine_ip, alert_id, rule_key, title, evidence, created_at)
overriding system value values
  (902201, '10.12.0.1', 901201, 'cpu_high',  'for purged alert 1',   '{"v": 1}', '2027-10-02T00:00:00Z'),
  (902202, '10.12.0.1', 901202, 'ram_high',  'for purged alert 2',   '{"v": 2}', '2027-10-02T00:00:00Z'),
  (902203, '10.12.0.1', 901203, 'disk_high', 'for boundary alert',   '{"v": 3}', '2027-10-02T00:00:00Z'),
  (902204, '10.12.0.2', 901204, 'cpu_high',  'for recent alert',     '{"v": 4}', '2027-10-02T00:00:00Z'),
  (902205, '10.12.0.2', 901205, 'ram_high',  'for open alert',       '{"v": 5}', '2020-01-02T00:00:00Z'),
  (902206, '10.12.0.2', 901206, 'disk_high', 'for acknowledged alert', '{"v": 6}', '2020-01-02T00:00:00Z'),
  (902207, '10.12.0.2', 901207, 'gpu_high',  'for old purged alert', '{"v": 7}', '2020-01-02T00:00:00Z');
-- A recommendation with no alert link is out of scope for this job.
insert into app.recommendations (id, machine_ip, rule_key, title, evidence, created_at)
overriding system value values (902208, '10.12.0.1', 'cpu_high', 'unlinked and old', '{"v": 8}', '2020-01-01T00:00:00Z');

select app.write_audit_event('system', 'purge.fixture', p_request_id => 'purge-fixture-1');

create temporary table before_purge on commit drop as
select (select count(*) from app.machines) as machines,
       (select count(*) from app.agents) as agents,
       (select count(*) from app.alert_rules) as rules,
       (select count(*) from app.audit_log) as audit,
       (select count(*) from app.profiles) as profiles,
       (select count(*) from app.metric_samples_fast) as fast_samples;

-- ---------------------------------------------------------------------------------------------
-- Setting: default 45 days, range 7 to 365.
-- ---------------------------------------------------------------------------------------------
select is((select closed_alert_days from app.retention_settings), 45, 'AC5: the closed-alert retention defaults to 45 days');
select col_type_is('app', 'retention_settings', 'closed_alert_days', 'integer', 'closed_alert_days is an integer number of days');
select throws_ok($$update app.retention_settings set closed_alert_days = 6$$, '23514', null, 'AC5: 6 days is below the allowed range (7 to 365)');
select throws_ok($$update app.retention_settings set closed_alert_days = 366$$, '23514', null, 'AC5: 366 days is above the allowed range');
select throws_ok($$update app.retention_settings set closed_alert_days = 0$$, '23514', null, 'AC5: 0 days is rejected');
select throws_ok($$update app.retention_settings set closed_alert_days = null$$, '23502', null, 'AC5: the setting cannot be cleared');
select lives_ok($$update app.retention_settings set closed_alert_days = 7$$, 'AC5: 7 days (the lower bound) is accepted');
select lives_ok($$update app.retention_settings set closed_alert_days = 365$$, 'AC5: 365 days (the upper bound) is accepted');
update app.retention_settings set closed_alert_days = 45;

-- ---------------------------------------------------------------------------------------------
-- AC1, AC2, AC3: what is purged and what is kept (default 45 days).
-- ---------------------------------------------------------------------------------------------
select ok(app.purge_closed_alerts('2027-12-15T12:00:00Z') >= 3, 'AC1: the job reports what it deleted (at least this test''s three cleared alerts; the seed''s old cleared alert goes too)');
select is(
  (select array_agg(id order by id) from app.alerts where id between 901201 and 901207),
  array[901203::bigint, 901204, 901205, 901206],
  'the alerts that remain are the boundary one, the recent one, the open one and the acknowledged one'
);
select is(
  (select count(*)::int from app.alerts where id in (901201, 901202, 901207)),
  0,
  'AC1: cleared alerts older than 45 days are deleted (including one cleared 1 second before the cutoff)'
);
select is(
  (select count(*)::int from app.recommendations where id in (902201, 902202, 902207)),
  0,
  'AC1: every recommendation linked to a purged alert is deleted with it'
);
select is(
  (select count(*)::int from app.alerts where id = 901203),
  1,
  'AC2: an alert cleared exactly at the cutoff is kept (the rule is "older than")'
);
select is(
  (select count(*)::int from app.alerts where id = 901204),
  1,
  'AC2: an alert cleared inside the window is kept'
);
select is(
  (select array_agg(id order by id) from app.recommendations where id in (902203, 902204)),
  array[902203::bigint, 902204],
  'AC2: the recommendations of kept cleared alerts remain'
);
select is(
  (select count(*)::int from app.alerts where id in (901205, 901206)),
  2,
  'AC3: an open alert and an acknowledged alert from 2020 are never deleted'
);
select is(
  (select count(*)::int from app.recommendations where id in (902205, 902206)),
  2,
  'AC3: their recommendations remain too'
);
select is(
  (select count(*)::int from app.recommendations where id = 902208),
  1,
  'a recommendation that is not linked to an alert is out of scope and is left alone'
);

-- ---------------------------------------------------------------------------------------------
-- AC6: nothing else is touched.
-- ---------------------------------------------------------------------------------------------
select is(
  (select row(machines, agents, rules, audit, profiles, fast_samples)::text from before_purge),
  (select row((select count(*) from app.machines), (select count(*) from app.agents), (select count(*) from app.alert_rules),
              (select count(*) from app.audit_log), (select count(*) from app.profiles), (select count(*) from app.metric_samples_fast))::text),
  'AC6: machines, agents, alert rules, the audit log, profiles and metrics are unchanged'
);
select is((select count(*)::int from app.audit_log where request_id = 'purge-fixture-1'), 1, 'AC6: the audit log still holds its old entry');

-- ---------------------------------------------------------------------------------------------
-- AC4: idempotent, and a failure leaves nothing half-deleted and is retried.
-- ---------------------------------------------------------------------------------------------
select is(app.purge_closed_alerts('2027-12-15T12:00:00Z'), 0::bigint, 'AC4: running the job again deletes nothing (idempotent)');

insert into app.alerts (id, machine_ip, rule_key, severity, status, opened_at, cleared_at, evidence)
overriding system value values (901208, '10.12.0.1', 'offline', 'critical', 'cleared', '2020-02-01T00:00:00Z', '2020-02-02T00:00:00Z', '{"v": 8}');
insert into app.recommendations (id, machine_ip, alert_id, rule_key, title, evidence)
overriding system value values (902209, '10.12.0.1', 901208, 'offline', 'for the alert that will fail to purge', '{"v": 8}');

create function public.test_boom() returns trigger language plpgsql as $$
begin
  raise exception 'simulated failure while deleting an alert';
end;
$$;
create trigger test_boom before delete on app.alerts for each row execute function public.test_boom();

select lives_ok(
  $$select app.run_maintenance_job('purge_closed_alerts', '2027-12-15T12:00:00Z')$$,
  'AC4: a failing purge does not raise (the scheduler keeps running)'
);
select is(
  (select count(*)::int from app.maintenance_log where job = 'purge_closed_alerts' and status = 'failed' and error like '%simulated failure%'),
  1,
  'AC4: the failure is logged with its error'
);
select is(
  (select row((select count(*) from app.alerts where id = 901208), (select count(*) from app.recommendations where id = 902209))::text),
  '(1,1)',
  'AC4: no partial deletion: the recommendation, deleted first, came back with the rolled-back run'
);
drop trigger test_boom on app.alerts;
select lives_ok(
  $$select app.run_maintenance_job('purge_closed_alerts', '2027-12-15T12:00:00Z')$$,
  'AC4: the next scheduled run works once the problem is gone'
);
select is(
  (select row(status, rows_affected)::text from app.maintenance_log where job = 'purge_closed_alerts' and status = 'ok' order by id desc limit 1),
  '(ok,1)',
  'AC4: the retry is logged as ok and deleted the one alert'
);
select is(
  (select row((select count(*) from app.alerts where id = 901208), (select count(*) from app.recommendations where id = 902209))::text),
  '(0,0)',
  'AC4: the retry removed the alert and its recommendation'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: the setting drives the cutoff.
-- ---------------------------------------------------------------------------------------------
insert into app.alerts (id, machine_ip, rule_key, severity, status, opened_at, cleared_at, evidence)
overriding system value values
  (901209, '10.12.0.1', 'cpu_high', 'warning', 'cleared', '2027-08-01T00:00:00Z', '2027-09-15T12:00:00Z', '{"v": 9}'),   -- 91 days before now
  (901210, '10.12.0.1', 'ram_high', 'warning', 'cleared', '2027-06-01T00:00:00Z', '2027-07-15T12:00:00Z', '{"v": 10}');  -- 153 days before now
update app.retention_settings set closed_alert_days = 120;
select is(app.purge_closed_alerts('2027-12-15T12:00:00Z'), 1::bigint, 'AC5: with 120 days only the alert cleared 153 days ago is purged');
select is((select count(*)::int from app.alerts where id = 901209), 1, 'AC5: the alert cleared 91 days ago is kept with a 120 day setting');
select is((select count(*)::int from app.alerts where id = 901204), 1, 'AC5: and so are the others inside the longer window');
update app.retention_settings set closed_alert_days = 30;
select is(app.purge_closed_alerts('2027-12-15T12:00:00Z'), 3::bigint, 'AC5: with 30 days the alerts cleared 91 days ago, 44 days ago (the boundary and recent ones) are purged');
select is((select count(*)::int from app.alerts where id in (901203, 901204, 901209)), 0, 'AC5: all three cleared alerts older than 30 days are gone');
select is((select count(*)::int from app.alerts where id in (901205, 901206)), 2, 'AC5: open and acknowledged alerts are still never purged, however short the window');
update app.retention_settings set closed_alert_days = 45;

-- The default clock: a cleared alert from 2020 goes with no p_now argument.
insert into app.alerts (id, machine_ip, rule_key, severity, status, opened_at, cleared_at, evidence)
overriding system value values (901211, '10.12.0.2', 'cpu_high', 'warning', 'cleared', '2020-03-01T00:00:00Z', '2020-03-02T00:00:00Z', '{"v": 11}');
select ok(app.purge_closed_alerts() >= 1, 'the job works with the default clock (now())');
select is((select count(*)::int from app.alerts where id = 901211), 0, 'a cleared alert from 2020 is purged by the default clock');

-- ---------------------------------------------------------------------------------------------
-- AC7: scheduling and privileges.
-- ---------------------------------------------------------------------------------------------
select is(
  (select schedule from cron.job where jobname = 'smd-purge-closed-alerts'),
  '50 0 * * *',
  'AC7: the purge is scheduled daily at 00:50 UTC'
);
select is(
  (select command from cron.job where jobname = 'smd-purge-closed-alerts'),
  $$select app.run_maintenance_job('purge_closed_alerts')$$,
  'AC7: the schedule goes through the logging runner'
);
select is((select count(*)::int from cron.job where jobname like 'smd-%'), 8, 'AC7: eight maintenance jobs are scheduled in total');
select ok(
  not has_function_privilege('anon', 'app.purge_closed_alerts(timestamptz)', 'execute')
    and not has_function_privilege('authenticated', 'app.purge_closed_alerts(timestamptz)', 'execute'),
  'AC7: no client role can run the purge'
);
select throws_ok($$select app.run_maintenance_job('purge_closed_alerts; drop table app.alerts')$$, '22023', null, 'the runner still rejects anything that is not an allowed job name');

-- A signed-in admin can change the setting; a viewer cannot (RLS from SMD-19).
select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000da02","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000da02', true);
set local role authenticated;
select lives_ok($$update app.retention_settings set closed_alert_days = 100$$, 'a viewer''s update runs but matches no row (RLS)');
select throws_ok($$select app.purge_closed_alerts()$$, '42501', null, 'a viewer cannot run the purge');
reset role;
select is((select closed_alert_days from app.retention_settings), 45, 'the viewer''s attempt changed nothing');

select set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000da01","role":"authenticated"}', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000da01', true);
set local role authenticated;
select lives_ok($$update app.retention_settings set closed_alert_days = 60$$, 'an admin can change the retention length');
select throws_ok($$update app.retention_settings set closed_alert_days = 3$$, '23514', null, 'an admin cannot set it outside 7 to 365');
select throws_ok($$select app.purge_closed_alerts()$$, '42501', null, 'even an admin cannot run the purge through a client role');
reset role;
select is((select closed_alert_days from app.retention_settings), 60, 'the admin''s change took effect');

select * from finish();
rollback;
