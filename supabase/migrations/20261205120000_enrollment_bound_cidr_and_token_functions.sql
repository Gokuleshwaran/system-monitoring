-- SMD-64 (E6-2): the enrollment and credential schema of the E6-1 design (docs/security/enrollment-credentials-design.md
-- sections 4.1 and 4.5, decision Q) and the first two write functions of the enrollment module.
--
--  * `bound_cidr` on tokens and agents: the network an agent may claim IPs in (IPv4, prefix 8 to 32). Required for
--    every new token (the functions refuse a missing one); the column is nullable only so rows written before this
--    migration stay valid, and an agent without one is refused every IP (`ip_not_allowed`), never allowed any.
--  * the rotation columns of the two-phase credential rotation (used by E6-6).
--  * `app.issue_enrollment_token` and `app.revoke_enrollment_token`: `security definer`, fixed search_path, one
--    transaction each, the audit row written in the same statement (a failed audit aborts the change).
-- No token or credential is stored in plain text, and none appears in an audit detail.
begin;

alter table app.enrollment_tokens
  add column bound_cidr cidr,
  add constraint enrollment_tokens_bound_cidr_valid check (
    bound_cidr is null or (family(bound_cidr) = 4 and masklen(bound_cidr) between 8 and 32)
  );
comment on column app.enrollment_tokens.bound_cidr is
  'IPv4 network the enrolling agent may claim IPs in (prefix 8 to 32). Required by app.issue_enrollment_token.';

alter table app.agents
  add column bound_cidr cidr,
  add column next_credential_hash text,
  add column next_credential_expires_at timestamptz,
  add column rotation_requested_at timestamptz,
  add constraint agents_bound_cidr_valid check (
    bound_cidr is null or (family(bound_cidr) = 4 and masklen(bound_cidr) between 8 and 32)
  ),
  add constraint agents_next_credential_both_or_neither check (
    (next_credential_hash is null) = (next_credential_expires_at is null)
  ),
  add constraint agents_next_credential_differs check (
    next_credential_hash is null or next_credential_hash <> credential_hash
  ),
  add constraint agents_next_credential_hash_not_empty check (
    next_credential_hash is null or length(next_credential_hash) > 0
  );
comment on column app.agents.bound_cidr is
  'Inherited from the enrollment token. An IP outside it is refused (403 ip_not_allowed); null means no IP is allowed.';
comment on column app.agents.next_credential_hash is
  'SHA-256 of the credential the agent generated during a rotation; valid until next_credential_expires_at.';

-- Who may call: the API passes the acting user, and the function checks it again (defense in depth).
create function app.require_active_admin(p_user_id uuid)
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if not exists (
    select 1 from app.profiles p
    where p.user_id = p_user_id and p.role = 'admin' and p.disabled_at is null
  ) then
    raise exception 'the acting user is not an active admin' using errcode = 'insufficient_privilege';
  end if;
end;
$$;

create function app.issue_enrollment_token(
  p_token_hash       text,
  p_created_by       uuid,
  p_expires_in_hours integer,
  p_bound_cidr       cidr,
  p_label            text,
  p_request_id       text
)
returns table (id uuid, created_at timestamptz, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_created timestamptz;
  v_expires timestamptz;
begin
  perform app.require_active_admin(p_created_by);
  if p_expires_in_hours is null or p_expires_in_hours not between 1 and 168 then
    raise exception 'expires_in_hours must be between 1 and 168' using errcode = '22023';
  end if;
  if p_bound_cidr is null or family(p_bound_cidr) <> 4 or masklen(p_bound_cidr) not between 8 and 32 then
    raise exception 'bound_cidr must be an IPv4 network with a prefix of 8 to 32' using errcode = '22023';
  end if;
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'token_hash must be a SHA-256 hex digest' using errcode = '22023';
  end if;

  insert into app.enrollment_tokens as t (token_hash, created_by, created_at, expires_at, label, bound_cidr)
  values (p_token_hash, p_created_by, now(), now() + make_interval(hours => p_expires_in_hours), p_label, p_bound_cidr)
  returning t.id, t.created_at, t.expires_at into v_id, v_created, v_expires;

  -- The label is free text for the admin and never goes into the audit log (design section 7.7). Detail keys avoid
  -- the word token: the audit table refuses secret-looking keys.
  perform app.write_audit_event(
    'user', 'enrollment_token.issued', p_created_by, null, null, p_request_id,
    jsonb_build_object('id', v_id, 'bound_cidr', p_bound_cidr::text, 'expires_in_hours', p_expires_in_hours)
  );
  return query select v_id, v_created, v_expires;
end;
$$;

-- Result: 'revoked' (expiry set to now), 'already_expired' (nothing changed), 'used' (409) or 'not_found' (404).
create function app.revoke_enrollment_token(
  p_id         uuid,
  p_actor      uuid,
  p_request_id text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token app.enrollment_tokens%rowtype;
begin
  perform app.require_active_admin(p_actor);
  select * into v_token from app.enrollment_tokens t where t.id = p_id for update;
  if not found then
    return 'not_found';
  end if;
  if v_token.used_at is not null then
    return 'used';
  end if;
  if v_token.expires_at <= now() then
    return 'already_expired';
  end if;
  update app.enrollment_tokens
     set expires_at = greatest(now(), v_token.created_at + interval '1 microsecond')
   where id = p_id;
  perform app.write_audit_event(
    'user', 'enrollment_token.revoked', p_actor, null, null, p_request_id,
    jsonb_build_object('id', p_id)
  );
  return 'revoked';
end;
$$;

revoke all on function app.require_active_admin(uuid) from public, anon, authenticated;
revoke all on function app.issue_enrollment_token(text, uuid, integer, cidr, text, text) from public, anon, authenticated;
revoke all on function app.revoke_enrollment_token(uuid, uuid, text) from public, anon, authenticated;
grant execute on function app.issue_enrollment_token(text, uuid, integer, cidr, text, text) to smd_api;
grant execute on function app.revoke_enrollment_token(uuid, uuid, text) to smd_api;

-- The API reads the new token column (never the hash). app.agents is already readable as a whole by smd_api.
grant select (bound_cidr) on app.enrollment_tokens to smd_api;

commit;
