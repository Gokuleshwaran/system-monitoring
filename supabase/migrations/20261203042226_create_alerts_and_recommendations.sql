-- SMD-17 (E2-8): alert rules, alerts and recommendations.
-- Alerts are acknowledge-only and in-app (decision I). Rule defaults are decision J. A machine has at
-- most one non-cleared alert per rule. Recommendations are read-only advice that always carry the
-- evidence that triggered them; nothing here executes remediation.
begin;

-- ---------------------------------------------------------------------------------------------
-- Rules (decision J defaults, tunable). Thresholds are in the unit of the metric; NULL = not used.
-- ---------------------------------------------------------------------------------------------
create table app.alert_rules (
  rule_key           text primary key,
  metric             text not null,
  warning_threshold  real,
  critical_threshold real,
  window_seconds     integer not null,       -- the condition must hold this long (0 = immediately)
  clear_points       smallint not null default 5,     -- consecutive points below threshold to clear
  cooldown_seconds   integer not null default 900,    -- 15 minutes after a clear
  enabled            boolean not null default true,
  constraint alert_rules_key_not_empty check (char_length(rule_key) between 1 and 64),
  constraint alert_rules_has_a_threshold check (warning_threshold is not null or critical_threshold is not null),
  constraint alert_rules_warning_below_critical
    check (warning_threshold is null or critical_threshold is null or warning_threshold < critical_threshold),
  constraint alert_rules_window_nonneg check (window_seconds >= 0),
  constraint alert_rules_clear_points_positive check (clear_points > 0),
  constraint alert_rules_cooldown_nonneg check (cooldown_seconds >= 0)
);

-- Decision J. CPU and RAM: warning 85, critical 95, sustained 5 minutes. Disk: 85 and 95, no window.
-- GPU: warning 90 sustained 5 minutes (no critical level). Offline: 3 missed 15 s heartbeats = 45 s,
-- treated as critical.
insert into app.alert_rules (rule_key, metric, warning_threshold, critical_threshold, window_seconds) values
  ('cpu_high',  'cpu_pct',           85,   95,   300),
  ('ram_high',  'mem_used_pct',      85,   95,   300),
  ('disk_high', 'disk_used_pct_max', 85,   95,   0),
  ('gpu_high',  'gpu_util_pct',      90,   null, 300),
  ('offline',   'heartbeat_age_s',   null, 45,   0);

-- ---------------------------------------------------------------------------------------------
-- Alerts. status: open -> acknowledged (an acknowledged alert is still open) -> cleared.
-- ---------------------------------------------------------------------------------------------
create table app.alerts (
  id              bigint generated always as identity primary key,
  machine_ip      inet not null references app.machines (ip_address) on delete restrict,
  rule_key        text not null references app.alert_rules (rule_key) on delete restrict,
  severity        text not null,
  status          text not null default 'open',
  opened_at       timestamptz not null default now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid references app.profiles (user_id) on delete restrict,
  cleared_at      timestamptz,
  cooldown_until  timestamptz,           -- set when cleared; enforced by the analysis service
  evidence        jsonb not null,        -- the values that triggered the alert
  constraint alerts_severity_valid check (severity in ('warning', 'critical')),
  constraint alerts_status_valid check (status in ('open', 'acknowledged', 'cleared')),
  constraint alerts_ack_pair check ((acknowledged_at is null) = (acknowledged_by is null)),
  constraint alerts_ack_matches_status
    check ((status = 'open' and acknowledged_at is null) or status <> 'open'),
  constraint alerts_acknowledged_has_ack check (status <> 'acknowledged' or acknowledged_at is not null),
  constraint alerts_cleared_at_matches_status check ((status = 'cleared') = (cleared_at is not null)),
  constraint alerts_ack_after_open check (acknowledged_at is null or acknowledged_at >= opened_at),
  constraint alerts_cleared_after_open check (cleared_at is null or cleared_at >= opened_at),
  constraint alerts_evidence_is_object check (jsonb_typeof(evidence) = 'object' and evidence <> '{}'::jsonb),
  -- Lets recommendations reference an alert together with its machine (see below).
  constraint alerts_id_machine_unique unique (id, machine_ip)
);

-- One non-cleared (open or acknowledged) alert per machine and rule.
create unique index alerts_one_open_per_machine_rule
  on app.alerts (machine_ip, rule_key) where status <> 'cleared';
create index alerts_machine_opened_idx on app.alerts (machine_ip, opened_at desc);
create index alerts_rule_idx on app.alerts (rule_key);

-- ---------------------------------------------------------------------------------------------
-- Recommendations: rule-based advice with the evidence behind it. No remediation is executed.
-- ---------------------------------------------------------------------------------------------
create table app.recommendations (
  id          bigint generated always as identity primary key,
  machine_ip  inet not null references app.machines (ip_address) on delete restrict,
  alert_id    bigint,
  rule_key    text not null references app.alert_rules (rule_key) on delete restrict,
  title       text not null,
  detail      text,
  evidence    jsonb not null,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz,               -- set when the condition clears
  -- When linked to an alert, the alert must belong to the same machine.
  constraint recommendations_alert_fk foreign key (alert_id, machine_ip)
    references app.alerts (id, machine_ip) on delete restrict,
  constraint recommendations_title_length check (char_length(title) between 1 and 200),
  constraint recommendations_evidence_is_object check (jsonb_typeof(evidence) = 'object' and evidence <> '{}'::jsonb),
  constraint recommendations_resolved_after_created check (resolved_at is null or resolved_at >= created_at)
);
create index recommendations_machine_created_idx on app.recommendations (machine_ip, created_at desc);
create index recommendations_alert_idx on app.recommendations (alert_id) where alert_id is not null;

comment on table app.alert_rules is 'Alert thresholds (decision J defaults, tunable). Per-machine overrides are not approved.';
comment on table app.alerts is 'Alerts raised per machine and rule. Acknowledge-only; one non-cleared alert per machine and rule.';
comment on table app.recommendations is 'Read-only, rule-based advice with the triggering evidence. Nothing is remediated automatically.';

-- RLS is a backstop. No client policy exists yet (policies arrive with SMD-19), so anon and
-- authenticated get no access. The server credential bypasses RLS.
alter table app.alert_rules enable row level security;
alter table app.alerts enable row level security;
alter table app.recommendations enable row level security;
revoke all on app.alert_rules, app.alerts, app.recommendations from public, anon, authenticated;

commit;
