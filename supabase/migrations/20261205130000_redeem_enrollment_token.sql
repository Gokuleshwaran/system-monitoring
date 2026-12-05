-- SMD-65 (E6-3): atomic redemption of an enrollment token (docs/security/enrollment-credentials-design.md 4.1, 4.3).
-- One function, one transaction: the token row is locked, checked (valid, unused, unexpired), the reported IP is
-- checked against the token's `bound_cidr` and against the agent that holds it, and only then is the token
-- consumed, the agent and the machine record created, the IP history opened and the audit row written. Two
-- concurrent redemptions of one token: exactly one wins (the row lock), the other sees `used`. Nothing is
-- consumed when the IP is refused, so the admin can fix the range and the same token still works.
--
-- Result (jsonb): `outcome` is `enrolled`, `invalid`, `used`, `expired`, `ip_not_allowed` or `ip_already_claimed`.
-- Only the two IP outcomes are audited (the contract, ENROLL_OUTCOMES): they name a real conflict an admin must
-- see; an unknown or reused token is not an event worth a row (rate limiting, E6-10, handles floods).
begin;

create function app.redeem_enrollment_token(
  p_token_hash      text,
  p_credential_hash text,
  p_reported_ip     inet,
  p_agent_version   text,
  p_os_family       text,
  p_host            jsonb,
  p_request_id      text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token       app.enrollment_tokens%rowtype;
  v_agent_id    uuid;
  v_existing    boolean;
  v_reason      text;
  v_config      jsonb;
  v_version     integer;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_credential_hash is null or p_credential_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'token and credential must be SHA-256 hex digests' using errcode = '22023';
  end if;
  if p_reported_ip is null or family(p_reported_ip) <> 4 or masklen(p_reported_ip) <> 32 then
    raise exception 'reported_ip must be a single IPv4 host address' using errcode = '22023';
  end if;

  select * into v_token from app.enrollment_tokens t where t.token_hash = p_token_hash for update;
  if not found then
    return jsonb_build_object('outcome', 'invalid');
  end if;
  if v_token.used_at is not null then
    return jsonb_build_object('outcome', 'used');
  end if;
  if v_token.expires_at <= now() then
    return jsonb_build_object('outcome', 'expired');
  end if;

  -- A token without a network (rows from before E6-2) allows no IP at all.
  if v_token.bound_cidr is null or not (p_reported_ip <<= v_token.bound_cidr) then
    perform app.write_audit_event(
      'system', 'ip_claim.rejected', null, null, null, p_request_id,
      jsonb_build_object('reason', 'ip_not_allowed', 'reported_ip', host(p_reported_ip),
                         'enrollment_id', v_token.id, 'bound_cidr', v_token.bound_cidr::text)
    );
    return jsonb_build_object('outcome', 'ip_not_allowed');
  end if;

  if exists (select 1 from app.agent_ip_history h where h.machine_ip = p_reported_ip and h.ended_at is null) then
    perform app.write_audit_event(
      'system', 'ip_claim.rejected', null, null, null, p_request_id,
      jsonb_build_object('reason', 'ip_already_claimed', 'reported_ip', host(p_reported_ip),
                         'enrollment_id', v_token.id)
    );
    return jsonb_build_object('outcome', 'ip_already_claimed');
  end if;

  begin
    v_existing := exists (select 1 from app.machines m where m.ip_address = p_reported_ip);
    v_reason := case when v_existing then 'reinstall' else 'enrollment' end;

    insert into app.agents (credential_hash, bound_cidr, agent_version)
    values (p_credential_hash, v_token.bound_cidr, p_agent_version)
    returning agent_id into v_agent_id;

    insert into app.machines as m (ip_address, os_family, hostname, os_version, arch, cpu_model,
                                   cpu_logical_cores, ram_total_bytes, is_vm)
    values (p_reported_ip, p_os_family, p_host ->> 'hostname', p_host ->> 'os_version', p_host ->> 'arch',
            p_host ->> 'cpu_model', (p_host ->> 'cpu_logical_cores')::smallint,
            (p_host ->> 'ram_total_bytes')::bigint, (p_host ->> 'is_vm')::boolean)
    on conflict (ip_address) do update
      set os_family = excluded.os_family,
          hostname = coalesce(excluded.hostname, m.hostname),
          os_version = coalesce(excluded.os_version, m.os_version),
          arch = coalesce(excluded.arch, m.arch),
          cpu_model = coalesce(excluded.cpu_model, m.cpu_model),
          cpu_logical_cores = coalesce(excluded.cpu_logical_cores, m.cpu_logical_cores),
          ram_total_bytes = coalesce(excluded.ram_total_bytes, m.ram_total_bytes),
          is_vm = coalesce(excluded.is_vm, m.is_vm);

    insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values (v_agent_id, p_reported_ip, v_reason);

    -- The row lock above already serializes redemptions of one token; this conditional update is the second
    -- line: a token that was used meanwhile is never consumed twice, and the rows created above are undone.
    update app.enrollment_tokens set used_at = now(), used_by_agent_id = v_agent_id
     where id = v_token.id and used_at is null;
    if not found then
      raise exception 'the enrollment token was redeemed concurrently' using errcode = 'P0002';
    end if;
  exception
  when sqlstate 'P0002' then
    return jsonb_build_object('outcome', 'used');
  when unique_violation then
    -- Another enrollment took the IP between the check above and the insert. Nothing of this one remains.
    perform app.write_audit_event(
      'system', 'ip_claim.rejected', null, null, null, p_request_id,
      jsonb_build_object('reason', 'ip_already_claimed', 'reported_ip', host(p_reported_ip),
                         'enrollment_id', v_token.id)
    );
    return jsonb_build_object('outcome', 'ip_already_claimed');
  end;

  perform app.write_audit_event(
    'agent', 'agent.enrolled', null, v_agent_id, p_reported_ip, p_request_id,
    jsonb_build_object('enrollment_id', v_token.id, 'bound_cidr', v_token.bound_cidr::text,
                       'history_reason', v_reason, 'agent_version', p_agent_version)
  );

  select jsonb_build_object(
           'intervals_s', jsonb_build_object(
             'cpu_mem', c.cpu_mem_interval_s, 'slow', c.slow_interval_s, 'device', c.device_interval_s,
             'batch', c.batch_interval_s, 'heartbeat', c.heartbeat_interval_s,
             'top_process', c.top_process_interval_s, 'inventory', c.inventory_interval_s),
           'top_n', c.top_n,
           'queue', jsonb_build_object('max_bytes', c.queue_max_bytes, 'max_age_hours', c.queue_max_age_hours),
           'network_interface_override', c.network_interface_override),
         c.effective_version
    into v_config, v_version
    from app.effective_agent_config c where c.machine_ip = p_reported_ip;

  return jsonb_build_object(
    'outcome', 'enrolled',
    'agent_id', v_agent_id,
    'machine_ip', host(p_reported_ip),
    'config', v_config,
    'config_version', v_version
  );
end;
$$;

revoke all on function app.redeem_enrollment_token(text, text, inet, text, text, jsonb, text) from public, anon, authenticated;
grant execute on function app.redeem_enrollment_token(text, text, inet, text, text, jsonb, text) to smd_api;

commit;
