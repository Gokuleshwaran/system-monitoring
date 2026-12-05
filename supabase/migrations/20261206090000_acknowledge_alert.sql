-- SMD-88 (E7-12): the one alert action of release 1, acknowledge (contract D9). Like every write of the API it is a
-- `security definer` function with a fixed search_path that re-checks the acting admin and writes its audit row in
-- the same transaction; `smd_api` has no write on the alerts table itself.
--   not_found        no alert with that id on that machine (an id of another machine is also not found)
--   already_cleared  a cleared alert cannot be acknowledged (409 for the caller)
--   ok               `changed` tells whether this call acknowledged it; an already acknowledged alert is left
--                    unchanged and not audited again (idempotent, 200 for the caller)
begin;

create function app.acknowledge_alert(p_ip inet, p_alert_id bigint, p_actor uuid, p_request_id text)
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

  -- greatest(): the table requires acknowledged_at >= opened_at, even if opened_at was stamped by a fast clock.
  update app.alerts
     set status = 'acknowledged',
         acknowledged_at = greatest(now(), v_alert.opened_at),
         acknowledged_by = p_actor
   where id = p_alert_id;

  perform app.write_audit_event(
    'user', 'alert.acknowledged', p_actor, null, p_ip, p_request_id,
    jsonb_build_object('alert_id', p_alert_id, 'rule', v_alert.rule_key, 'severity', v_alert.severity)
  );
  return jsonb_build_object('outcome', 'ok', 'changed', true);
end;
$$;

revoke all on function app.acknowledge_alert(inet, bigint, uuid, text) from public, anon, authenticated;
grant execute on function app.acknowledge_alert(inet, bigint, uuid, text) to smd_api;

commit;
