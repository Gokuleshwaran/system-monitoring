-- SMD-117 (E9-5), SMD-121 (E9-9) and SMD-122 (E9-10): the one function through which the evaluator changes alerts,
-- as approved in docs/analytics/design.md (decisions in .claude/OPEN_DECISIONS.md section V).
--
--   app.apply_alert_actions(holder, actions)  security definer, granted to smd_worker only
--     * the caller must hold the evaluator lease (a second evaluator cannot write)
--     * every action is compare-and-set: it names the state it was planned against and does nothing ("stale") if
--       the alert has moved on (an acknowledgement, a clear by another cycle)
--     * the alert change, its history row (alert_events) and its audit row are written in one transaction
--     * actions: open, escalate, deescalate, clear, suppress, offline_tick
--   app.alert_log        private helper: one history row and, when asked, one audit row by the system actor
--   app.acknowledge_alert  replaced (same signature, same grants) so that an acknowledgement also lands in the history
begin;

-- ---------------------------------------------------------------------------------------------
-- Helper: history and audit of one alert event. Not granted to anyone.
-- ---------------------------------------------------------------------------------------------
create function app.alert_log(
  p_alert_id bigint,
  p_kind     text,
  p_from     text,
  p_to       text,
  p_evidence jsonb,
  p_audit    text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alert app.alerts%rowtype;
begin
  select * into v_alert from app.alerts where id = p_alert_id;
  insert into app.alert_events (alert_id, kind, from_severity, to_severity, evidence)
  values (p_alert_id, p_kind, p_from, p_to, p_evidence);
  if p_audit is not null then
    perform app.write_audit_event(
      'system', p_audit, null, null, v_alert.machine_ip, null,
      jsonb_build_object('alert_id', p_alert_id, 'rule', v_alert.rule_key, 'subject', v_alert.subject,
                         'from_severity', p_from, 'to_severity', p_to)
    );
  end if;
end;
$$;

revoke all on function app.alert_log(bigint, text, text, text, jsonb, text) from public, anon, authenticated;

-- Helper: clears an alert (shared by the threshold clear and the offline clear streak).
create function app.alert_clear(p_alert_id bigint, p_cooldown_seconds integer, p_evidence jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alert app.alerts%rowtype;
begin
  select * into v_alert from app.alerts where id = p_alert_id;
  update app.alerts
     set status = 'cleared',
         cleared_at = greatest(now(), v_alert.opened_at),
         cooldown_until = now() + make_interval(secs => greatest(p_cooldown_seconds, 0)),
         clear_streak = 0,
         evidence = p_evidence
   where id = p_alert_id;
  perform app.alert_log(p_alert_id, 'cleared', v_alert.severity, null, p_evidence, 'alert.cleared');
end;
$$;

revoke all on function app.alert_clear(bigint, integer, jsonb) from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- The evaluator's only write
-- ---------------------------------------------------------------------------------------------
create function app.apply_alert_actions(p_holder text, p_actions jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_max_actions constant integer := 500;
  v_action   jsonb;
  v_index    integer := 0;
  v_results  jsonb := '[]'::jsonb;
  v_outcome  text;
  v_kind     text;
  v_alert    app.alerts%rowtype;
  v_ip       inet;
  v_rule     text;
  v_subject  text;
  v_severity text;
  v_to       text;
  v_evidence jsonb;
  v_new_id   bigint;
  v_cleared  app.alerts%rowtype;
  v_streak   smallint;
  v_acked_by uuid;
begin
  if not exists (
    select 1 from app.evaluator_lease where singleton and holder = p_holder and expires_at > now()
  ) then
    raise exception 'the caller does not hold the evaluator lease' using errcode = '42501';
  end if;
  if p_actions is null or jsonb_typeof(p_actions) <> 'array' then
    raise exception 'the actions must be an array' using errcode = '22023';
  end if;
  if jsonb_array_length(p_actions) > c_max_actions then
    raise exception 'at most % actions per call', c_max_actions using errcode = '22023';
  end if;

  for v_action in select value from jsonb_array_elements(p_actions) loop
    v_index := v_index + 1;
    v_outcome := 'ok';
    begin
      v_kind := v_action ->> 'kind';
      v_evidence := v_action -> 'evidence';
      if v_evidence is null or jsonb_typeof(v_evidence) <> 'object' or v_evidence = '{}'::jsonb then
        v_outcome := 'invalid';
      elsif v_kind = 'open' then
        v_ip := (v_action ->> 'machine_ip')::inet;
        v_rule := v_action ->> 'rule_key';
        v_subject := coalesce(v_action ->> 'subject', '');
        v_severity := v_action ->> 'severity';
        -- Compare-and-set against the cooldown: only a re-breach more severe than the cleared alert's peak may open.
        select * into v_cleared
          from app.alerts
         where machine_ip = v_ip and rule_key = v_rule and subject = v_subject
           and status = 'cleared' and cooldown_until > now()
         order by cleared_at desc
         limit 1;
        if found and (case v_severity when 'critical' then 2 else 1 end)
                     <= (case v_cleared.peak_severity when 'critical' then 2 else 1 end) then
          v_outcome := 'cooldown';
        else
          insert into app.alerts (machine_ip, rule_key, subject, severity, rule_version, evidence)
          values (v_ip, v_rule, v_subject, v_severity, coalesce((v_action ->> 'rule_version')::integer, 1), v_evidence)
          returning id into v_new_id;
          perform app.alert_log(v_new_id, 'opened', null, v_severity, v_evidence, 'alert.opened');
        end if;
      elsif v_kind in ('escalate', 'deescalate') then
        v_to := v_action ->> 'to_severity';
        select * into v_alert from app.alerts where id = (v_action ->> 'alert_id')::bigint for update;
        if not found or v_alert.status = 'cleared' or v_alert.severity is distinct from (v_action ->> 'expected_severity') then
          v_outcome := 'stale';
        elsif v_to not in ('warning', 'critical')
              or (v_kind = 'escalate' and not (v_to = 'critical' and v_alert.severity = 'warning'))
              or (v_kind = 'deescalate' and not (v_to = 'warning' and v_alert.severity = 'critical')) then
          v_outcome := 'invalid';
        elsif v_kind = 'escalate' then
          if v_alert.status = 'acknowledged' then
            -- A worse condition is never hidden behind an old acknowledgement (design 3.8).
            v_acked_by := v_alert.acknowledged_by;
            update app.alerts
               set status = 'open', acknowledged_at = null, acknowledged_by = null
             where id = v_alert.id;
            perform app.alert_log(v_alert.id, 'ack_reset', v_alert.severity, v_to,
                                  jsonb_build_object('previous_acknowledged_by', v_acked_by), 'alert.ack_reset');
          end if;
          update app.alerts set severity = v_to, evidence = v_evidence where id = v_alert.id;
          perform app.alert_log(v_alert.id, 'escalated', v_alert.severity, v_to, v_evidence, 'alert.escalated');
        else
          update app.alerts set severity = v_to, evidence = v_evidence where id = v_alert.id;
          perform app.alert_log(v_alert.id, 'deescalated', v_alert.severity, v_to, v_evidence, 'alert.deescalated');
        end if;
      elsif v_kind = 'clear' then
        select * into v_alert from app.alerts where id = (v_action ->> 'alert_id')::bigint for update;
        if not found or v_alert.status = 'cleared' or v_alert.severity is distinct from (v_action ->> 'expected_severity') then
          v_outcome := 'stale';
        else
          perform app.alert_clear(v_alert.id, coalesce((v_action ->> 'cooldown_seconds')::integer, 900), v_evidence);
        end if;
      elsif v_kind = 'suppress' then
        -- Noted once per cooldown, on the alert whose cooldown is running.
        select * into v_cleared from app.alerts where id = (v_action ->> 'cleared_alert_id')::bigint for update;
        if not found or v_cleared.status <> 'cleared' or v_cleared.cooldown_until is null or v_cleared.cooldown_until <= now()
           or exists (select 1 from app.alert_events where alert_id = v_cleared.id and kind = 'suppressed_rebreach') then
          v_outcome := 'noop';
        else
          perform app.alert_log(v_cleared.id, 'suppressed_rebreach', null, v_action ->> 'severity', v_evidence, null);
        end if;
      elsif v_kind = 'offline_tick' then
        select * into v_alert from app.alerts where id = (v_action ->> 'alert_id')::bigint for update;
        if not found or v_alert.status = 'cleared' then
          v_outcome := 'stale';
        elsif not (v_action ->> 'healthy')::boolean then
          update app.alerts set clear_streak = 0, last_evaluated_at = now() where id = v_alert.id;
        elsif v_alert.last_evaluated_at is not null and now() - v_alert.last_evaluated_at < interval '10 seconds' then
          -- A repeated cycle inside the same 15 seconds counts once.
          v_outcome := 'noop';
        else
          v_streak := v_alert.clear_streak + 1;
          if v_streak >= coalesce((v_action ->> 'clear_points')::integer, 2) then
            perform app.alert_clear(v_alert.id, coalesce((v_action ->> 'cooldown_seconds')::integer, 900), v_evidence);
          else
            update app.alerts set clear_streak = v_streak, last_evaluated_at = now() where id = v_alert.id;
          end if;
        end if;
      else
        v_outcome := 'invalid';
      end if;
    exception
      when unique_violation then
        -- Another alert for the same (machine, rule, subject) is already open.
        v_outcome := 'conflict';
      when others then
        v_outcome := 'invalid';
    end;
    v_results := v_results || jsonb_build_array(jsonb_build_object('i', v_index, 'outcome', v_outcome));
  end loop;
  return v_results;
end;
$$;

revoke all on function app.apply_alert_actions(text, jsonb) from public, anon, authenticated;
grant execute on function app.apply_alert_actions(text, jsonb) to smd_worker;

-- ---------------------------------------------------------------------------------------------
-- The acknowledgement also lands in the alert history (E9-10). Same signature and grants as before.
-- ---------------------------------------------------------------------------------------------
create or replace function app.acknowledge_alert(p_ip inet, p_alert_id bigint, p_actor uuid, p_request_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alert app.alerts%rowtype;
begin
  perform app.require_active_admin(p_actor);

  select * into v_alert
    from app.alerts
   where id = p_alert_id and machine_ip = p_ip
     for update;
  if not found then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  if v_alert.status = 'cleared' then
    return jsonb_build_object('outcome', 'already_cleared');
  end if;
  if v_alert.status = 'acknowledged' then
    return jsonb_build_object('outcome', 'ok', 'changed', false);
  end if;

  update app.alerts
     set status = 'acknowledged',
         acknowledged_at = greatest(now(), v_alert.opened_at),
         acknowledged_by = p_actor
   where id = p_alert_id;

  perform app.alert_log(p_alert_id, 'acknowledged', v_alert.severity, v_alert.severity,
                        jsonb_build_object('acknowledged_by', p_actor), null);
  perform app.write_audit_event(
    'user', 'alert.acknowledged', p_actor, null, p_ip, p_request_id,
    jsonb_build_object('alert_id', p_alert_id, 'rule', v_alert.rule_key, 'severity', v_alert.severity)
  );
  return jsonb_build_object('outcome', 'ok', 'changed', true);
end;
$$;

commit;
