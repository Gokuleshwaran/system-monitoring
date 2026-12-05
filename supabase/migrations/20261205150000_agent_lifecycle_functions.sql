-- SMD-68 and SMD-69 (E6-6, E6-7): agent revocation and credential rotation
-- (docs/security/enrollment-credentials-design.md 4.5 and 4.6). Every function is `security definer` with a fixed
-- search_path, locks the agent row, and writes its audit row in the same transaction.
--
--   revoke_agent            M5: revoke the active agent on an IP; its IP is released (the existing trigger closes the
--                           association) and its credential is refused at once.
--   rotate_credential_now   M6: the emergency path. The admin's new credential replaces the old one immediately.
--   request_rotation        M7: ask the agent to rotate (the heartbeat then carries rotate_credential).
--   register_next_credential A6: the agent generated a new secret and sends only its hash; valid for 10 minutes
--                           beside the current one. The same hash again changes nothing; a different one replaces it.
--   settle_pending_credential  called by the agent guard when a request is made with the pending credential (it is
--                           promoted: the first successful use makes it THE credential and kills the old one) or
--                           when the pending credential has expired (cleared, audited, the old one stays valid and
--                           the next heartbeat asks again).
-- The server never holds a credential in plaintext: only digests move through these functions.
begin;

create function app.active_agent_on_ip(p_ip inet)
returns app.agents
language sql
security definer
set search_path = ''
as $$
  select a.*
    from app.agents a
    join app.agent_ip_history h on h.agent_id = a.agent_id and h.ended_at is null
   where h.machine_ip = p_ip and a.status = 'active'
   for update of a;
$$;

create function app.revoke_agent(p_ip inet, p_actor uuid, p_request_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent app.agents%rowtype;
  v_revoked timestamptz;
begin
  perform app.require_active_admin(p_actor);
  select * into v_agent from app.active_agent_on_ip(p_ip);
  if v_agent.agent_id is null then
    return jsonb_build_object('outcome', 'no_active_agent');
  end if;
  update app.agents
     set status = 'revoked', revoked_at = now(), revoked_by = p_actor,
         next_credential_hash = null, next_credential_expires_at = null, rotation_requested_at = null
   where agent_id = v_agent.agent_id
  returning revoked_at into v_revoked;
  perform app.write_audit_event(
    'user', 'agent.revoked', p_actor, null, p_ip, p_request_id,
    jsonb_build_object('agent_id', v_agent.agent_id)
  );
  return jsonb_build_object('outcome', 'revoked', 'agent_id', v_agent.agent_id, 'revoked_at', v_revoked);
end;
$$;

create function app.rotate_credential_now(p_ip inet, p_actor uuid, p_new_hash text, p_request_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent app.agents%rowtype;
  v_rotated timestamptz;
begin
  perform app.require_active_admin(p_actor);
  if p_new_hash is null or p_new_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'the new credential must be given as a SHA-256 hex digest' using errcode = '22023';
  end if;
  select * into v_agent from app.active_agent_on_ip(p_ip);
  if v_agent.agent_id is null then
    return jsonb_build_object('outcome', 'no_active_agent');
  end if;
  update app.agents
     set credential_hash = p_new_hash, credential_rotated_at = now(),
         next_credential_hash = null, next_credential_expires_at = null, rotation_requested_at = null
   where agent_id = v_agent.agent_id
  returning credential_rotated_at into v_rotated;
  perform app.write_audit_event(
    'user', 'credential.rotated', p_actor, null, p_ip, p_request_id,
    jsonb_build_object('agent_id', v_agent.agent_id, 'mode', 'admin_immediate')
  );
  return jsonb_build_object('outcome', 'rotated', 'agent_id', v_agent.agent_id, 'credential_rotated_at', v_rotated);
end;
$$;

create function app.request_rotation(p_ip inet, p_actor uuid, p_request_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent app.agents%rowtype;
  v_requested timestamptz;
  v_pending boolean;
begin
  perform app.require_active_admin(p_actor);
  select * into v_agent from app.active_agent_on_ip(p_ip);
  if v_agent.agent_id is null then
    return jsonb_build_object('outcome', 'no_active_agent');
  end if;
  v_pending := v_agent.next_credential_hash is not null and v_agent.next_credential_expires_at > now();
  if v_agent.rotation_requested_at is not null then
    -- Already requested: nothing changes, nothing is audited again.
    return jsonb_build_object('outcome', 'requested', 'agent_id', v_agent.agent_id,
                              'rotation', case when v_pending then 'pending' else 'requested' end,
                              'rotation_requested_at', v_agent.rotation_requested_at);
  end if;
  update app.agents set rotation_requested_at = now() where agent_id = v_agent.agent_id
  returning rotation_requested_at into v_requested;
  perform app.write_audit_event(
    'user', 'credential.rotation_requested', p_actor, null, p_ip, p_request_id,
    jsonb_build_object('agent_id', v_agent.agent_id)
  );
  return jsonb_build_object('outcome', 'requested', 'agent_id', v_agent.agent_id,
                            'rotation', case when v_pending then 'pending' else 'requested' end,
                            'rotation_requested_at', v_requested);
end;
$$;

create function app.register_next_credential(p_agent_id uuid, p_new_hash text, p_request_id text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent app.agents%rowtype;
  v_expires timestamptz;
  v_pending boolean;
begin
  if p_new_hash is null or p_new_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'the new credential must be given as a SHA-256 hex digest' using errcode = '22023';
  end if;
  select * into v_agent from app.agents a where a.agent_id = p_agent_id for update;
  if not found or v_agent.status <> 'active' then
    return jsonb_build_object('outcome', 'revoked');
  end if;
  v_pending := v_agent.next_credential_hash is not null and v_agent.next_credential_expires_at > now();
  if v_agent.rotation_requested_at is null then
    return jsonb_build_object('outcome', 'not_requested');
  end if;
  if p_new_hash = v_agent.credential_hash then
    return jsonb_build_object('outcome', 'same_as_current');
  end if;
  if v_pending and v_agent.next_credential_hash = p_new_hash then
    -- The agent repeated the call (a lost response): same hash, same expiry, nothing written.
    return jsonb_build_object('outcome', 'registered', 'rotation_expires_at', v_agent.next_credential_expires_at);
  end if;
  update app.agents
     set next_credential_hash = p_new_hash, next_credential_expires_at = now() + interval '10 minutes'
   where agent_id = p_agent_id
  returning next_credential_expires_at into v_expires;
  perform app.write_audit_event(
    'agent', 'credential.rotation_pending', null, p_agent_id, null, p_request_id,
    jsonb_build_object('replaced_pending', v_pending)
  );
  return jsonb_build_object('outcome', 'registered', 'rotation_expires_at', v_expires);
end;
$$;

-- Called with the SHA-256 of a credential the application has already matched in constant time.
-- Result: `ok` (it is the current credential, possibly just promoted), `expired` (the pending credential timed out
-- and was cleared) or `none`.
create function app.settle_pending_credential(p_agent_id uuid, p_presented_hash text)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent app.agents%rowtype;
begin
  select * into v_agent from app.agents a where a.agent_id = p_agent_id for update;
  if not found or v_agent.status <> 'active' then
    return 'none';
  end if;
  if v_agent.credential_hash = p_presented_hash then
    -- Possibly promoted by a concurrent request a moment ago; an expired pending credential is cleaned up.
    if v_agent.next_credential_hash is not null and v_agent.next_credential_expires_at <= now() then
      update app.agents set next_credential_hash = null, next_credential_expires_at = null
       where agent_id = p_agent_id;
      perform app.write_audit_event('agent', 'credential.rotation_expired', null, p_agent_id, null, null, null);
      return 'expired';
    end if;
    return 'ok';
  end if;
  if v_agent.next_credential_hash is null or v_agent.next_credential_hash <> p_presented_hash then
    return 'none';
  end if;
  if v_agent.next_credential_expires_at <= now() then
    update app.agents set next_credential_hash = null, next_credential_expires_at = null
     where agent_id = p_agent_id;
    perform app.write_audit_event('agent', 'credential.rotation_expired', null, p_agent_id, null, null, null);
    return 'expired';
  end if;
  update app.agents
     set credential_hash = next_credential_hash, credential_rotated_at = now(),
         next_credential_hash = null, next_credential_expires_at = null, rotation_requested_at = null
   where agent_id = p_agent_id;
  perform app.write_audit_event(
    'agent', 'credential.rotated', null, p_agent_id, null, null, jsonb_build_object('mode', 'agent_two_phase')
  );
  return 'ok';
end;
$$;

revoke all on function app.active_agent_on_ip(inet) from public, anon, authenticated;
revoke all on function app.revoke_agent(inet, uuid, text) from public, anon, authenticated;
revoke all on function app.rotate_credential_now(inet, uuid, text, text) from public, anon, authenticated;
revoke all on function app.request_rotation(inet, uuid, text) from public, anon, authenticated;
revoke all on function app.register_next_credential(uuid, text, text) from public, anon, authenticated;
revoke all on function app.settle_pending_credential(uuid, text) from public, anon, authenticated;
grant execute on function app.revoke_agent(inet, uuid, text) to smd_api;
grant execute on function app.rotate_credential_now(inet, uuid, text, text) to smd_api;
grant execute on function app.request_rotation(inet, uuid, text) to smd_api;
grant execute on function app.register_next_credential(uuid, text, text) to smd_api;
grant execute on function app.settle_pending_credential(uuid, text) to smd_api;

commit;
