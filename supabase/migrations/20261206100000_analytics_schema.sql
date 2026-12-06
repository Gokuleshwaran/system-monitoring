-- SMD-114 (E9-2) and SMD-116 (E9-4): the schema of the analytics engine, as approved in docs/analytics/design.md
-- (decisions in .claude/OPEN_DECISIONS.md section V). A new migration: the alert tables of E2-8 are already applied
-- and are never edited.
--
--   alert_rules   version (bumped by a trigger on every real change), subject_kind, updated_at, updated_by
--   alerts        subject (`''` machine-wide, the volume name, the GPU index) and the unique key
--                 (machine_ip, rule_key, subject); rule_version; peak_severity (kept by a trigger, used by the
--                 cooldown bypass); clear_streak and last_evaluated_at (only the offline rule uses them)
--   alert_events  the append-only history of an alert (opened, escalated, ...), deleted with its alert
--   recommendations  severity and superseded_by
--   agents        last_queue_depth and last_queue_oldest_at, written by app.record_agent_queue (heartbeat)
--   evaluator_lease  one row and two functions: at most one evaluator works at a time (a table row, not an
--                 advisory lock, because the pooler runs in transaction mode)
--   update_alert_rule  S5: the admin tunes a rule; validated, versioned, audited
begin;

-- ---------------------------------------------------------------------------------------------
-- alert_rules
-- ---------------------------------------------------------------------------------------------
alter table app.alert_rules
  add column version      integer     not null default 1,
  add column subject_kind text        not null default 'machine',
  add column updated_at   timestamptz not null default now(),
  add column updated_by   uuid references app.profiles (user_id) on delete restrict,
  add constraint alert_rules_version_positive check (version >= 1),
  add constraint alert_rules_subject_kind_valid check (subject_kind in ('machine', 'volume', 'gpu'));

-- The disk and GPU rules are evaluated per device from the 30-second detail samples, not from the totals.
update app.alert_rules set subject_kind = 'volume', metric = 'disk_used_pct' where rule_key = 'disk_high';
update app.alert_rules set subject_kind = 'gpu' where rule_key = 'gpu_high';

-- A real change of a rule increases its version and its update time; an update that changes nothing leaves both
-- alone (the same pattern as agent_config_touch). `updated_by` is set by the caller.
create function app.alert_rules_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (to_jsonb(new) - 'version' - 'updated_at' - 'updated_by')
     is distinct from (to_jsonb(old) - 'version' - 'updated_at' - 'updated_by') then
    new.version := old.version + 1;
    new.updated_at := clock_timestamp();
  else
    new.version := old.version;
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

create trigger alert_rules_touch
  before update on app.alert_rules
  for each row execute function app.alert_rules_touch();

revoke all on function app.alert_rules_touch() from public, anon, authenticated;

-- Every foreign key column is indexed (a RESTRICT delete must not scan the child table).
create index alert_rules_updated_by_idx on app.alert_rules (updated_by) where updated_by is not null;

comment on column app.alert_rules.version is 'Increases on every real change; copied onto an alert when it opens.';
comment on column app.alert_rules.subject_kind is 'What one alert is about: machine (CPU, RAM, offline), volume (disk) or gpu.';

-- ---------------------------------------------------------------------------------------------
-- alerts: the subject key, the rule version, the peak severity and the offline counter
-- ---------------------------------------------------------------------------------------------
alter table app.alerts
  add column subject           text        not null default '',
  add column rule_version      integer     not null default 1,
  add column peak_severity     text,
  add column clear_streak      smallint    not null default 0,
  add column last_evaluated_at timestamptz,
  add constraint alerts_subject_length check (char_length(subject) <= 128),
  add constraint alerts_rule_version_positive check (rule_version >= 1),
  add constraint alerts_peak_severity_valid check (peak_severity in ('warning', 'critical')),
  add constraint alerts_clear_streak_nonneg check (clear_streak >= 0);

update app.alerts set peak_severity = severity;
alter table app.alerts alter column peak_severity set not null;

-- The highest severity the alert ever reached. A trigger keeps it, so no writer can forget it or lower it; the
-- cooldown lets a re-breach bypass only when it is more severe than this.
create function app.alerts_track_peak()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.peak_severity := case
      when new.severity = 'critical' or new.peak_severity = 'critical' then 'critical'
      else 'warning'
    end;
  else
    new.peak_severity := case
      when new.severity = 'critical' or old.peak_severity = 'critical' or new.peak_severity = 'critical' then 'critical'
      else 'warning'
    end;
  end if;
  return new;
end;
$$;

create trigger alerts_track_peak
  before insert or update on app.alerts
  for each row execute function app.alerts_track_peak();

revoke all on function app.alerts_track_peak() from public, anon, authenticated;

-- One non-cleared alert per machine, rule AND subject (two full disks are two alerts). The name is kept.
drop index app.alerts_one_open_per_machine_rule;
create unique index alerts_one_open_per_machine_rule
  on app.alerts (machine_ip, rule_key, subject)
  where status <> 'cleared';

comment on column app.alerts.subject is 'Empty for machine-wide rules; the volume name for disk alerts; the GPU index for GPU alerts.';
comment on column app.alerts.peak_severity is 'The highest severity this alert reached (kept by a trigger).';
comment on column app.alerts.clear_streak is 'Consecutive evaluation cycles seen healthy; used only by the offline rule.';

-- ---------------------------------------------------------------------------------------------
-- alert_events: what happened to an alert, in order
-- ---------------------------------------------------------------------------------------------
create table app.alert_events (
  id            bigint generated always as identity primary key,
  alert_id      bigint not null references app.alerts (id) on delete cascade,
  at            timestamptz not null default now(),
  kind          text not null,
  from_severity text,
  to_severity   text,
  evidence      jsonb,
  constraint alert_events_kind_valid check (
    kind in ('opened', 'escalated', 'deescalated', 'acknowledged', 'ack_reset', 'cleared', 'suppressed_rebreach')
  ),
  constraint alert_events_from_severity_valid check (from_severity in ('warning', 'critical')),
  constraint alert_events_to_severity_valid check (to_severity in ('warning', 'critical')),
  constraint alert_events_evidence_is_object check (evidence is null or jsonb_typeof(evidence) = 'object')
);
create index alert_events_alert_idx on app.alert_events (alert_id, at, id);

comment on table app.alert_events is
  'Append-only history of an alert. Written only by the evaluator and the acknowledge function; deleted with its alert.';

alter table app.alert_events enable row level security;
revoke all on app.alert_events from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- recommendations: one per alert and severity, a new entry supersedes the previous one
-- ---------------------------------------------------------------------------------------------
alter table app.recommendations
  add column severity      text,
  add column superseded_by bigint references app.recommendations (id) on delete set null,
  add constraint recommendations_severity_valid check (severity in ('warning', 'critical')),
  add constraint recommendations_not_self_superseded check (superseded_by is null or superseded_by <> id);

create index recommendations_superseded_by_idx on app.recommendations (superseded_by) where superseded_by is not null;

-- ---------------------------------------------------------------------------------------------
-- agents: the queue the agent reported at its last contact (for the offline recommendation)
-- ---------------------------------------------------------------------------------------------
alter table app.agents
  add column last_queue_depth     integer,
  add column last_queue_oldest_at timestamptz,
  add constraint agents_last_queue_depth_nonneg check (last_queue_depth >= 0);

-- Best effort, called by the heartbeat route after record_heartbeat. It writes only when the value changed, so a
-- steady agent does not rewrite its row twice every 15 seconds.
create function app.record_agent_queue(p_agent_id uuid, p_depth integer, p_oldest_at timestamptz)
returns void
language sql
security definer
set search_path = ''
as $$
  update app.agents
     set last_queue_depth = greatest(p_depth, 0),
         last_queue_oldest_at = p_oldest_at
   where agent_id = p_agent_id
     and status = 'active'
     and (last_queue_depth, last_queue_oldest_at) is distinct from (greatest(p_depth, 0), p_oldest_at);
$$;

revoke all on function app.record_agent_queue(uuid, integer, timestamptz) from public, anon, authenticated;
grant execute on function app.record_agent_queue(uuid, integer, timestamptz) to smd_api;

-- ---------------------------------------------------------------------------------------------
-- The evaluator lease: at most one evaluator works at a time
-- ---------------------------------------------------------------------------------------------
create table app.evaluator_lease (
  singleton   boolean primary key default true,
  holder      text,
  acquired_at timestamptz,
  renewed_at  timestamptz,
  expires_at  timestamptz,
  constraint evaluator_lease_singleton check (singleton),
  constraint evaluator_lease_holder_length check (char_length(holder) between 1 and 128)
);
insert into app.evaluator_lease (singleton) values (true);

alter table app.evaluator_lease enable row level security;
revoke all on app.evaluator_lease from public, anon, authenticated;
-- Every table has a policy (the catalog test of AC5): an administrator may read the lease, nobody may write it.
create policy evaluator_lease_admin_read on app.evaluator_lease for select to authenticated using (app.is_admin());

-- True when `p_holder` holds the lease after the call: it was free, it had expired, or `p_holder` already held it
-- (a renewal). False when another holder's lease is still valid. The time is the database's.
create function app.acquire_evaluator_lease(p_holder text, p_ttl_seconds integer default 45)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_holder is null or char_length(p_holder) not between 1 and 128 then
    raise exception 'the holder must be 1 to 128 characters' using errcode = '22023';
  end if;
  if p_ttl_seconds is null or p_ttl_seconds not between 5 and 300 then
    raise exception 'the lease time must be 5 to 300 seconds' using errcode = '22023';
  end if;

  update app.evaluator_lease
     set acquired_at = case
           when holder is not distinct from p_holder and expires_at > now() then acquired_at
           else now()
         end,
         holder = p_holder,
         renewed_at = now(),
         expires_at = now() + make_interval(secs => p_ttl_seconds)
   where singleton
     and (holder is null or holder = p_holder or expires_at is null or expires_at <= now());
  return found;
end;
$$;

-- Frees the lease when `p_holder` holds it (a clean shutdown). True when it was released.
create function app.release_evaluator_lease(p_holder text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update app.evaluator_lease
     set holder = null, expires_at = null
   where singleton and holder = p_holder;
  return found;
end;
$$;

revoke all on function app.acquire_evaluator_lease(text, integer) from public, anon, authenticated;
revoke all on function app.release_evaluator_lease(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- S5: tune an alert rule (admin only). Validated, versioned by the trigger above, audited.
--   not_found  no rule with that key
--   invalid    a field is outside its bounds (the message names it); nothing changed
--   ok         `changed` says whether anything differed; an identical request changes and audits nothing
-- ---------------------------------------------------------------------------------------------
create function app.update_alert_rule(p_rule_key text, p_patch jsonb, p_actor uuid, p_request_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rule      app.alert_rules%rowtype;
  v_key       text;
  v_warning   real;
  v_critical  real;
  v_window    integer;
  v_points    smallint;
  v_cooldown  integer;
  v_enabled   boolean;
  v_low       real;
  v_high      real;
  v_fields    text[] := '{}';
  v_version   integer;
begin
  perform app.require_active_admin(p_actor);

  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    return jsonb_build_object('outcome', 'invalid', 'field', '$', 'message', 'The patch must be an object.');
  end if;
  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key not in ('warning_threshold', 'critical_threshold', 'window_seconds', 'clear_points',
                     'cooldown_seconds', 'enabled') then
      return jsonb_build_object('outcome', 'invalid', 'field', v_key, 'message', 'This field cannot be changed.');
    end if;
  end loop;

  select * into v_rule from app.alert_rules where rule_key = p_rule_key for update;
  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  v_warning := v_rule.warning_threshold;
  v_critical := v_rule.critical_threshold;
  v_window := v_rule.window_seconds;
  v_points := v_rule.clear_points;
  v_cooldown := v_rule.cooldown_seconds;
  v_enabled := v_rule.enabled;

  begin
    if p_patch ? 'warning_threshold' then
      if jsonb_typeof(p_patch -> 'warning_threshold') not in ('number', 'null') then
        return jsonb_build_object('outcome', 'invalid', 'field', 'warning_threshold', 'message', 'Must be a number or null.');
      end if;
      v_warning := (p_patch ->> 'warning_threshold')::real;
    end if;
    if p_patch ? 'critical_threshold' then
      if jsonb_typeof(p_patch -> 'critical_threshold') not in ('number', 'null') then
        return jsonb_build_object('outcome', 'invalid', 'field', 'critical_threshold', 'message', 'Must be a number or null.');
      end if;
      v_critical := (p_patch ->> 'critical_threshold')::real;
    end if;
    if p_patch ? 'window_seconds' then
      if jsonb_typeof(p_patch -> 'window_seconds') <> 'number' then
        return jsonb_build_object('outcome', 'invalid', 'field', 'window_seconds', 'message', 'Must be a whole number.');
      end if;
      v_window := (p_patch ->> 'window_seconds')::integer;
    end if;
    if p_patch ? 'clear_points' then
      if jsonb_typeof(p_patch -> 'clear_points') <> 'number' then
        return jsonb_build_object('outcome', 'invalid', 'field', 'clear_points', 'message', 'Must be a whole number.');
      end if;
      v_points := (p_patch ->> 'clear_points')::smallint;
    end if;
    if p_patch ? 'cooldown_seconds' then
      if jsonb_typeof(p_patch -> 'cooldown_seconds') <> 'number' then
        return jsonb_build_object('outcome', 'invalid', 'field', 'cooldown_seconds', 'message', 'Must be a whole number.');
      end if;
      v_cooldown := (p_patch ->> 'cooldown_seconds')::integer;
    end if;
    if p_patch ? 'enabled' then
      if jsonb_typeof(p_patch -> 'enabled') <> 'boolean' then
        return jsonb_build_object('outcome', 'invalid', 'field', 'enabled', 'message', 'Must be true or false.');
      end if;
      v_enabled := (p_patch ->> 'enabled')::boolean;
    end if;
  exception when others then
    -- A number that does not fit its type (a fraction for a whole number, a value out of range).
    return jsonb_build_object('outcome', 'invalid', 'field', '$', 'message', 'A value is not valid for its field.');
  end;

  -- Bounds. Percent metrics are 1 to 100; the offline rule is seconds without a heartbeat.
  if v_rule.metric = 'heartbeat_age_s' then
    v_low := 15;
    v_high := 86400;
  else
    v_low := 1;
    v_high := 100;
  end if;
  if v_warning is not null and (v_warning < v_low or v_warning > v_high) then
    return jsonb_build_object('outcome', 'invalid', 'field', 'warning_threshold',
                              'message', format('Must be from %s to %s.', v_low, v_high));
  end if;
  if v_critical is not null and (v_critical < v_low or v_critical > v_high) then
    return jsonb_build_object('outcome', 'invalid', 'field', 'critical_threshold',
                              'message', format('Must be from %s to %s.', v_low, v_high));
  end if;
  if v_warning is null and v_critical is null then
    return jsonb_build_object('outcome', 'invalid', 'field', 'warning_threshold', 'message', 'A rule needs at least one threshold.');
  end if;
  if v_warning is not null and v_critical is not null and v_warning >= v_critical then
    return jsonb_build_object('outcome', 'invalid', 'field', 'warning_threshold', 'message', 'Must be below critical_threshold.');
  end if;
  if v_window < 0 or v_window > 3600 or v_window % 15 <> 0 then
    return jsonb_build_object('outcome', 'invalid', 'field', 'window_seconds',
                              'message', 'Must be from 0 to 3600 and a multiple of 15 seconds.');
  end if;
  if v_points < 1 or v_points > 20 then
    return jsonb_build_object('outcome', 'invalid', 'field', 'clear_points', 'message', 'Must be from 1 to 20.');
  end if;
  if v_cooldown < 0 or v_cooldown > 86400 then
    return jsonb_build_object('outcome', 'invalid', 'field', 'cooldown_seconds', 'message', 'Must be from 0 to 86400.');
  end if;

  if v_warning is distinct from v_rule.warning_threshold then v_fields := array_append(v_fields, 'warning_threshold'); end if;
  if v_critical is distinct from v_rule.critical_threshold then v_fields := array_append(v_fields, 'critical_threshold'); end if;
  if v_window <> v_rule.window_seconds then v_fields := array_append(v_fields, 'window_seconds'); end if;
  if v_points <> v_rule.clear_points then v_fields := array_append(v_fields, 'clear_points'); end if;
  if v_cooldown <> v_rule.cooldown_seconds then v_fields := array_append(v_fields, 'cooldown_seconds'); end if;
  if v_enabled <> v_rule.enabled then v_fields := array_append(v_fields, 'enabled'); end if;

  if cardinality(v_fields) = 0 then
    return jsonb_build_object('outcome', 'ok', 'changed', false);
  end if;

  update app.alert_rules
     set warning_threshold = v_warning,
         critical_threshold = v_critical,
         window_seconds = v_window,
         clear_points = v_points,
         cooldown_seconds = v_cooldown,
         enabled = v_enabled,
         updated_by = p_actor
   where rule_key = p_rule_key
  returning version into v_version;

  perform app.write_audit_event(
    'user', 'alert_rule.updated', p_actor, null, null, p_request_id,
    jsonb_build_object('rule', p_rule_key, 'from_version', v_rule.version, 'to_version', v_version,
                       'fields', to_jsonb(v_fields))
  );
  return jsonb_build_object('outcome', 'ok', 'changed', true);
end;
$$;

revoke all on function app.update_alert_rule(text, jsonb, uuid, text) from public, anon, authenticated;
grant execute on function app.update_alert_rule(text, jsonb, uuid, text) to smd_api;

commit;
