-- SMD-114 (E9-2): app.update_alert_rule (S5): admin only, validated, versioned and audited.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select * from no_plan();

insert into auth.users (id) values
  ('00000000-0000-0000-0000-0000000ab001'),
  ('00000000-0000-0000-0000-0000000ab002');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-0000000ab001', 'admin'),
  ('00000000-0000-0000-0000-0000000ab002', 'viewer');

create temp table before_gpu on commit drop as
  select version, warning_threshold from app.alert_rules where rule_key = 'gpu_high';

-- Who may call it.
select throws_ok(
  $$select app.update_alert_rule('gpu_high', '{"warning_threshold": 91}', '00000000-0000-0000-0000-0000000ab002', null)$$,
  '42501', null, 'a viewer cannot tune a rule'
);
select throws_ok(
  $$select app.update_alert_rule('gpu_high', '{"warning_threshold": 91}', '00000000-0000-0000-0000-0000000ab099', null)$$,
  '42501', null, 'an unknown user cannot tune a rule'
);
select ok(not has_function_privilege('anon', 'app.update_alert_rule(text, jsonb, uuid, text)', 'execute'), 'anon cannot execute it');
select ok(not has_function_privilege('authenticated', 'app.update_alert_rule(text, jsonb, uuid, text)', 'execute'), 'a signed-in user cannot execute it directly');
select ok(has_function_privilege('smd_api', 'app.update_alert_rule(text, jsonb, uuid, text)', 'execute'), 'the API role can');

-- Not found.
select is(
  app.update_alert_rule('no_such_rule', '{"enabled": false}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'outcome',
  'not_found', 'an unknown rule is not found'
);

-- A real change: versioned, attributed and audited.
select is(
  app.update_alert_rule('gpu_high', '{"warning_threshold": 91}', '00000000-0000-0000-0000-0000000ab001', 'req-rule-1') ->> 'outcome',
  'ok', 'an admin tunes a rule'
);
select is(
  (select warning_threshold from app.alert_rules where rule_key = 'gpu_high'), 91::real,
  'the new threshold is stored'
);
select is(
  (select version from app.alert_rules where rule_key = 'gpu_high'),
  (select version from before_gpu) + 1,
  'the version increased by one'
);
select is(
  (select updated_by from app.alert_rules where rule_key = 'gpu_high'),
  '00000000-0000-0000-0000-0000000ab001'::uuid,
  'the admin is recorded'
);
select is(
  (select details ->> 'to_version' from app.audit_log where action = 'alert_rule.updated' and request_id = 'req-rule-1'),
  ((select version from before_gpu) + 1)::text,
  'the audit event names the new version'
);
select is(
  (select details -> 'fields' from app.audit_log where action = 'alert_rule.updated' and request_id = 'req-rule-1'),
  '["warning_threshold"]'::jsonb,
  'and only the field that changed'
);
select is(
  (select actor_user_id from app.audit_log where action = 'alert_rule.updated' and request_id = 'req-rule-1'),
  '00000000-0000-0000-0000-0000000ab001'::uuid,
  'and the acting admin'
);

-- The same request again changes nothing and is not audited again.
select is(
  app.update_alert_rule('gpu_high', '{"warning_threshold": 91}', '00000000-0000-0000-0000-0000000ab001', 'req-rule-2') ->> 'changed',
  'false', 'an identical request reports no change'
);
select is(
  (select version from app.alert_rules where rule_key = 'gpu_high'),
  (select version from before_gpu) + 1,
  'and does not bump the version'
);
select is(
  (select count(*)::int from app.audit_log where action = 'alert_rule.updated' and request_id = 'req-rule-2'),
  0, 'and is not audited'
);

-- Several fields, a threshold cleared to null, a rule disabled.
select is(
  app.update_alert_rule('cpu_high', '{"critical_threshold": null, "window_seconds": 600, "clear_points": 8, "cooldown_seconds": 1200}',
                        '00000000-0000-0000-0000-0000000ab001', 'req-rule-3') ->> 'outcome',
  'ok', 'several fields change at once and a threshold can be cleared'
);
select is(
  (select jsonb_array_length(details -> 'fields') from app.audit_log where request_id = 'req-rule-3' and action = 'alert_rule.updated'),
  4, 'all four changed fields are named'
);
select is(
  app.update_alert_rule('ram_high', '{"enabled": false}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'changed',
  'true', 'a rule can be disabled'
);

-- Validation: every refusal changes nothing.
create temp table before_disk on commit drop as
  select version from app.alert_rules where rule_key = 'disk_high';

select is(app.update_alert_rule('disk_high', '{"warning_threshold": 96}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'warning_threshold', 'warning at or above critical is refused');
select is(app.update_alert_rule('disk_high', '{"critical_threshold": 101}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'critical_threshold', 'a percentage above 100 is refused');
select is(app.update_alert_rule('disk_high', '{"warning_threshold": 0}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'warning_threshold', 'a percentage below 1 is refused');
select is(app.update_alert_rule('offline', '{"critical_threshold": 10}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'critical_threshold', 'an offline threshold under 15 seconds is refused');
select is(app.update_alert_rule('disk_high', '{"window_seconds": 20}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'window_seconds', 'a window that is not a multiple of 15 seconds is refused');
select is(app.update_alert_rule('disk_high', '{"window_seconds": 3615}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'window_seconds', 'a window over an hour is refused');
select is(app.update_alert_rule('disk_high', '{"window_seconds": -15}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'window_seconds', 'a negative window is refused');
select is(app.update_alert_rule('disk_high', '{"clear_points": 0}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'clear_points', 'zero clear points is refused');
select is(app.update_alert_rule('disk_high', '{"clear_points": 21}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'clear_points', 'more than 20 clear points is refused');
select is(app.update_alert_rule('disk_high', '{"cooldown_seconds": -1}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'cooldown_seconds', 'a negative cooldown is refused');
select is(app.update_alert_rule('disk_high', '{"cooldown_seconds": 86401}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'cooldown_seconds', 'a cooldown over a day is refused');
select is(app.update_alert_rule('disk_high', '{"warning_threshold": null, "critical_threshold": null}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'outcome', 'invalid', 'a rule with no threshold is refused');
select is(app.update_alert_rule('disk_high', '{"metric": "cpu_pct"}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'metric', 'the metric cannot change');
select is(app.update_alert_rule('disk_high', '{"rule_key": "other"}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'rule_key', 'the key cannot change');
select is(app.update_alert_rule('disk_high', '{"clear_points": 1.5}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'outcome', 'invalid', 'a fraction for a whole number is refused');
select is(app.update_alert_rule('disk_high', '{"enabled": "yes"}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'enabled', 'a wrong type is refused');
select is(app.update_alert_rule('disk_high', '{"warning_threshold": "high"}', '00000000-0000-0000-0000-0000000ab001', null) ->> 'field', 'warning_threshold', 'a text threshold is refused');
select is(app.update_alert_rule('disk_high', '[1]'::jsonb, '00000000-0000-0000-0000-0000000ab001', null) ->> 'outcome', 'invalid', 'a patch that is not an object is refused');
select is(
  (select version from app.alert_rules where rule_key = 'disk_high'),
  (select version from before_disk),
  'after all those refusals the rule is exactly as it was'
);
select is(
  (select count(*)::int from app.audit_log where action = 'alert_rule.updated' and details ->> 'rule' = 'disk_high'),
  0, 'and nothing was audited for it'
);

-- The function also works for an admin in a second call after refusals.
select lives_ok($$select app.update_alert_rule('gpu_high', '{"warning_threshold": 92}', '00000000-0000-0000-0000-0000000ab001', null)$$, 'the function runs for an admin');

select * from finish();
rollback;
