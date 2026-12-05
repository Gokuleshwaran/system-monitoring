-- SMD-67 (E6-5): the IP claim policy (decisions A and C, docs/security/enrollment-credentials-design.md 4.1).
-- `app.claim_agent_ip` is what heartbeat (and, later, every request that carries an IP) calls for an AUTHENTICATED
-- agent. One transaction, the agent row locked:
--
--   same IP as its open association     -> `same` (nothing written)
--   a new IP, and all of:               -> `reassociated`: the open association is closed and kept, a NEW machine
--     inside the agent's bound_cidr        record is created for the new IP (copying os_family from the previous
--     at most 5 changes in 24 hours        record; an existing record for that IP is reused), a new association
--     not held by another active agent     opens with reason ip_change, and the change is audited. The old machine
--                                          record and its history are never touched: it simply stops receiving
--                                          heartbeats and goes offline, then stale (status is derived).
--   outside bound_cidr (or none)        -> `ip_not_allowed`
--   a 6th change within 24 hours        -> `rate_limited` with the seconds until the oldest counted change ages out
--   held by another active agent        -> `ip_already_claimed`
--   the agent is revoked                -> `revoked`
--
-- Refusals are audited, at most one row a minute per agent and reason, so a rogue agent cannot fill the audit table
-- (E6-12 refines the aggregation). A different agent can never take an IP, whatever it sends.
begin;

create function app.claim_agent_ip(
  p_agent_id    uuid,
  p_reported_ip inet,
  p_request_id  text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent        app.agents%rowtype;
  v_current_ip   inet;
  v_changes      integer;
  v_oldest       timestamptz;
  v_os_family    text;
  v_machine_new  boolean;
  v_retry        integer;
begin
  if p_reported_ip is null or family(p_reported_ip) <> 4 or masklen(p_reported_ip) <> 32 then
    raise exception 'reported_ip must be a single IPv4 host address' using errcode = '22023';
  end if;

  select * into v_agent from app.agents a where a.agent_id = p_agent_id for update;
  if not found or v_agent.status <> 'active' then
    return jsonb_build_object('outcome', 'revoked');
  end if;

  select h.machine_ip into v_current_ip
    from app.agent_ip_history h where h.agent_id = p_agent_id and h.ended_at is null;
  if v_current_ip is not null and v_current_ip = p_reported_ip then
    return jsonb_build_object('outcome', 'same', 'machine_ip', host(p_reported_ip));
  end if;

  if v_agent.bound_cidr is null or not (p_reported_ip <<= v_agent.bound_cidr) then
    perform app.audit_claim_refusal(p_agent_id, 'ip_not_allowed', p_reported_ip, v_current_ip, p_request_id);
    return jsonb_build_object('outcome', 'ip_not_allowed');
  end if;

  select count(*)::int, min(h.assigned_at) into v_changes, v_oldest
    from (
      select h2.assigned_at from app.agent_ip_history h2
       where h2.agent_id = p_agent_id and h2.reason = 'ip_change'
         and h2.assigned_at > now() - interval '24 hours'
       order by h2.assigned_at desc limit 5
    ) h;
  if v_changes >= 5 then
    v_retry := greatest(1, ceil(extract(epoch from (v_oldest + interval '24 hours' - now())))::int);
    perform app.audit_claim_refusal(p_agent_id, 'rate_limited', p_reported_ip, v_current_ip, p_request_id);
    return jsonb_build_object('outcome', 'rate_limited', 'retry_after_seconds', v_retry);
  end if;

  if exists (select 1 from app.agent_ip_history h where h.machine_ip = p_reported_ip and h.ended_at is null) then
    perform app.audit_claim_refusal(p_agent_id, 'ip_already_claimed', p_reported_ip, v_current_ip, p_request_id);
    return jsonb_build_object('outcome', 'ip_already_claimed');
  end if;

  begin
    v_machine_new := not exists (select 1 from app.machines m where m.ip_address = p_reported_ip);
    if v_machine_new then
      -- machines.os_family is NOT NULL and a heartbeat does not carry it: it comes from the previous record.
      select m.os_family into v_os_family from app.machines m where m.ip_address = v_current_ip;
      if v_os_family is null then
        raise exception 'no previous machine record to copy os_family from' using errcode = '22023';
      end if;
      insert into app.machines (ip_address, os_family) values (p_reported_ip, v_os_family);
    end if;

    update app.agent_ip_history set ended_at = now()
     where agent_id = p_agent_id and ended_at is null;
    insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values (p_agent_id, p_reported_ip, 'ip_change');
  exception when unique_violation then
    -- Another agent took the IP between the check and the insert. Nothing of this change remains.
    perform app.audit_claim_refusal(p_agent_id, 'ip_already_claimed', p_reported_ip, v_current_ip, p_request_id);
    return jsonb_build_object('outcome', 'ip_already_claimed');
  end;

  perform app.write_audit_event(
    'agent', 'agent.reassociated', null, p_agent_id, p_reported_ip, p_request_id,
    jsonb_build_object('from_ip', host(v_current_ip), 'to_ip', host(p_reported_ip),
                       'new_machine_record', v_machine_new)
  );
  return jsonb_build_object('outcome', 'reassociated', 'machine_ip', host(p_reported_ip),
                            'previous_ip', host(v_current_ip));
end;
$$;

-- One audit row per agent and reason per minute. The agent is the actor; no machine is named (the claimed IP may
-- not exist as a machine), so the IPs go into the details.
create function app.audit_claim_refusal(
  p_agent_id    uuid,
  p_reason      text,
  p_reported_ip inet,
  p_current_ip  inet,
  p_request_id  text
)
returns void
language sql
security definer
set search_path = ''
as $$
  select app.write_audit_event(
    'agent', 'ip_claim.rejected', null, p_agent_id, null, p_request_id,
    jsonb_build_object('reason', p_reason, 'reported_ip', host(p_reported_ip), 'current_ip', host(p_current_ip))
  )
  where not exists (
    select 1 from app.audit_log l
     where l.action = 'ip_claim.rejected' and l.actor_agent_id = p_agent_id
       and l.details ->> 'reason' = p_reason and l.occurred_at > now() - interval '1 minute'
  );
$$;

revoke all on function app.claim_agent_ip(uuid, inet, text) from public, anon, authenticated;
revoke all on function app.audit_claim_refusal(uuid, text, inet, inet, text) from public, anon, authenticated;
grant execute on function app.claim_agent_ip(uuid, inet, text) to smd_api;

commit;
