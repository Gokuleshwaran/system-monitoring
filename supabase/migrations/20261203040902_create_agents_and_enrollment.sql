-- SMD-13 (E2-4): agents, enrollment tokens and IP association history.
-- agent_id identifies an agent installation and its credential. It is NOT machine identity:
-- the machine is still identified only by app.machines.ip_address (CLAUDE.md sections 4 and 5).
-- Only hashes are stored, never a token or a credential (CLAUDE.md section 5).
begin;

-- Minimal profiles table (full definition in the data dictionary). It exists now because tokens and
-- revocations record which admin acted. Its RLS policies and role helpers belong to SMD-19.
create table app.profiles (
  user_id      uuid primary key references auth.users (id) on delete restrict,
  role         text not null,
  display_name text,
  created_at   timestamptz not null default now(),
  disabled_at  timestamptz,
  constraint profiles_role_valid check (role in ('admin', 'viewer'))
);
comment on table app.profiles is 'Dashboard users (Supabase Auth) and their role: admin or viewer.';

create table app.agents (
  agent_id              uuid primary key default gen_random_uuid(),
  -- Hash or verifier only. The hash algorithm is chosen in the E6-1 security design gate.
  credential_hash       text not null,
  status                text not null default 'active',
  enrolled_at           timestamptz not null default now(),
  credential_rotated_at timestamptz,
  revoked_at            timestamptz,
  revoked_by            uuid references app.profiles (user_id) on delete restrict,
  agent_version         text,
  last_seen_at          timestamptz,
  constraint agents_credential_hash_not_empty check (length(credential_hash) > 0),
  constraint agents_status_valid check (status in ('active', 'revoked')),
  -- revoked_at is set exactly when the agent is revoked.
  constraint agents_revoked_at_matches_status check ((status = 'revoked') = (revoked_at is not null))
);
comment on table app.agents is
  'Agent installations and credentials. agent_id is not machine identity. Stores credential hashes only.';

-- Which agent held which machine IP over time. This is the audit trail for IP changes: a new IP
-- never rewrites an old row, it closes it (ended_at) and opens a new one.
create table app.agent_ip_history (
  id          bigint generated always as identity primary key,
  agent_id    uuid not null references app.agents (agent_id) on delete restrict,
  machine_ip  inet not null references app.machines (ip_address) on delete restrict,
  assigned_at timestamptz not null default now(),
  ended_at    timestamptz,                                        -- NULL = current association
  reason      text not null,
  constraint agent_ip_history_reason_valid check (reason in ('enrollment', 'ip_change', 'reinstall', 'manual')),
  constraint agent_ip_history_ended_after_assigned check (ended_at is null or ended_at >= assigned_at)
);
comment on table app.agent_ip_history is
  'Every association between an agent and a machine IP. The open row (ended_at is null) is the current IP.';

-- One active agent per IP, and one active IP per agent (decision C).
create unique index agent_ip_history_one_active_agent_per_ip
  on app.agent_ip_history (machine_ip) where ended_at is null;
create unique index agent_ip_history_one_active_ip_per_agent
  on app.agent_ip_history (agent_id) where ended_at is null;
create index agent_ip_history_agent_idx on app.agent_ip_history (agent_id, assigned_at desc);
create index agent_ip_history_machine_idx on app.agent_ip_history (machine_ip, assigned_at desc);

create table app.enrollment_tokens (
  id               uuid primary key default gen_random_uuid(),
  token_hash       text not null unique,                         -- the token itself is never stored
  created_by       uuid not null references app.profiles (user_id) on delete restrict,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  used_at          timestamptz,
  used_by_agent_id uuid references app.agents (agent_id) on delete restrict,
  label            text,
  constraint enrollment_tokens_hash_not_empty check (length(token_hash) > 0),
  constraint enrollment_tokens_expires_after_created check (expires_at > created_at),
  constraint enrollment_tokens_used_before_expiry check (used_at is null or used_at <= expires_at),
  -- A token is used by an agent exactly when it has a used_at time.
  constraint enrollment_tokens_used_consistent check ((used_at is null) = (used_by_agent_id is null))
);
comment on table app.enrollment_tokens is
  'Admin-issued, one-time, expiring enrollment tokens. Hash only.';

-- Redeemable tokens only: not used and not expired. A used or expired token is simply absent.
create view app.valid_enrollment_tokens
with (security_invoker = true) as
select t.id, t.token_hash, t.created_by, t.created_at, t.expires_at, t.label
from app.enrollment_tokens as t
where t.used_at is null
  and t.expires_at > now();

-- A revoked agent can never come back: a new enrollment token and a new agent are needed.
create function app.agents_block_reactivation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'agent % is revoked and cannot be reactivated; enroll a new agent', old.agent_id
    using errcode = 'check_violation';
end;
$$;

create trigger agents_block_reactivation
  before update on app.agents
  for each row
  when (old.status = 'revoked' and new.status is distinct from 'revoked')
  execute function app.agents_block_reactivation();

-- Revoking an agent releases its IP: the open association is closed in the same statement, so a
-- replacement agent can take the IP (one active agent per IP).
create function app.agents_close_ip_on_revoke()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  update app.agent_ip_history
     set ended_at = greatest(now(), assigned_at)
   where agent_id = new.agent_id
     and ended_at is null;
  return null;
end;
$$;

create trigger agents_close_ip_on_revoke
  after update of status on app.agents
  for each row
  when (old.status is distinct from 'revoked' and new.status = 'revoked')
  execute function app.agents_close_ip_on_revoke();

-- A revoked agent cannot be given a new current IP.
create function app.agent_ip_history_block_revoked()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.ended_at is null
     and exists (select 1 from app.agents a where a.agent_id = new.agent_id and a.status = 'revoked') then
    raise exception 'agent % is revoked and cannot be associated with an IP', new.agent_id
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

create trigger agent_ip_history_block_revoked
  before insert on app.agent_ip_history
  for each row
  execute function app.agent_ip_history_block_revoked();

revoke all on function app.agents_block_reactivation() from public, anon, authenticated;
revoke all on function app.agents_close_ip_on_revoke() from public, anon, authenticated;
revoke all on function app.agent_ip_history_block_revoked() from public, anon, authenticated;

-- RLS is a backstop. No client policy exists yet (policies arrive with SMD-19), so anon and
-- authenticated get no access. The server credential bypasses RLS.
alter table app.profiles enable row level security;
alter table app.agents enable row level security;
alter table app.agent_ip_history enable row level security;
alter table app.enrollment_tokens enable row level security;
revoke all on app.profiles, app.agents, app.agent_ip_history, app.enrollment_tokens,
  app.valid_enrollment_tokens from public, anon, authenticated;

commit;
