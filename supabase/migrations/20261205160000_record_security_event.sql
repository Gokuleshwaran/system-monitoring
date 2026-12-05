-- SMD-72 and SMD-74 (E6-10, E6-12): the one door through which the API records security events that are not part of
-- a state change (rate-limit hits, authentication throttling, role denials). State changes (a token issued, an
-- enrollment, a revocation, ...) are audited inside their own function in the same transaction and fail closed; these
-- events are about attempts, can be frequent, and are aggregated by the API (the first one at once, then at most one
-- a minute per source and kind, carrying a count). The kind list is closed, so the audit log has a fixed vocabulary
-- for them. Details never hold a secret: the source address, a count and the kind are all there is.
begin;

create function app.record_security_event(
  p_kind       text,
  p_source_ip  text,
  p_agent_id   uuid,
  p_user_id    uuid,
  p_count      integer,
  p_request_id text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_type text;
begin
  if p_kind is null or p_kind not in (
    'auth.throttled',        -- authentication failures from one source exceeded the limit
    'enrollment.throttled',  -- enrollment attempts from one source or on one token exceeded the limit
    'agent.rate_limited',    -- an authenticated agent exceeded its request rate
    'authz.denied'           -- a signed-in user called something their role does not allow
  ) then
    raise exception 'unknown security event kind' using errcode = '22023';
  end if;
  if p_count is null or p_count < 1 or p_count > 1000000 then
    raise exception 'count out of range' using errcode = '22023';
  end if;
  if p_source_ip is not null and char_length(p_source_ip) > 45 then
    raise exception 'source address too long' using errcode = '22023';
  end if;

  -- The actor must exist; an unknown id (for example a forged agent_id) is recorded as a system event instead of
  -- failing, so an attacker cannot make the audit write fail by sending ids that do not exist.
  if p_agent_id is not null and exists (select 1 from app.agents a where a.agent_id = p_agent_id) then
    v_actor_type := 'agent';
  elsif p_user_id is not null and exists (select 1 from app.profiles p where p.user_id = p_user_id) then
    v_actor_type := 'user';
  else
    v_actor_type := 'system';
    p_agent_id := null;
    p_user_id := null;
  end if;

  perform app.write_audit_event(
    v_actor_type, p_kind,
    case when v_actor_type = 'user' then p_user_id end,
    case when v_actor_type = 'agent' then p_agent_id end,
    null, p_request_id,
    jsonb_build_object('source_ip', p_source_ip, 'count', p_count)
  );
end;
$$;

revoke all on function app.record_security_event(text, text, uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function app.record_security_event(text, text, uuid, uuid, integer, text) to smd_api;

commit;
