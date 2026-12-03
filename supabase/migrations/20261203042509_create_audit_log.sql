-- SMD-18 (E2-9): append-only audit log.
-- Records enrollments, revocations, rejected IP claims and IP re-associations (decisions A and C).
-- Append-only is enforced twice: by privileges (the application role gets insert and select only)
-- and by triggers that block UPDATE, DELETE and TRUNCATE for every role, including the table owner.
-- No secret is ever stored: details are screened for secret-looking keys at any depth. The check
-- looks at keys, not values, so callers must still never put a token or credential in details.
begin;

-- True when any object key at any depth looks like a secret (token, credential, password, ...).
create function app.jsonb_has_secret_key(p_details jsonb)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select exists (
    select 1
    from jsonb_path_query(p_details, '$.**?(@.type() == "object").keyvalue().key') as k
    where (k #>> '{}') ~* '(token|secret|passw|credential|api_?key|authorization|bearer|private_?key|cookie|session)'
  );
$$;

create table app.audit_log (
  id             bigint generated always as identity primary key,
  occurred_at    timestamptz not null default now(),          -- UTC
  actor_type     text not null,
  actor_user_id  uuid references app.profiles (user_id) on delete restrict,
  actor_agent_id uuid references app.agents (agent_id) on delete restrict,
  -- For example token.issued, agent.enrolled, agent.revoked, agent.reassociated,
  -- ip_claim.rejected, alert.acknowledged, role.changed.
  action         text not null,
  machine_ip     inet references app.machines (ip_address) on delete restrict,
  request_id     text,                                        -- correlates with API request ids
  details        jsonb,                                       -- never contains secrets
  constraint audit_log_actor_type_valid check (actor_type in ('user', 'agent', 'system')),
  -- The actor columns must agree with the actor type.
  constraint audit_log_actor_consistent check (
    (actor_type = 'user'   and actor_user_id is not null and actor_agent_id is null) or
    (actor_type = 'agent'  and actor_agent_id is not null and actor_user_id is null) or
    (actor_type = 'system' and actor_user_id is null and actor_agent_id is null)
  ),
  constraint audit_log_action_format check (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  constraint audit_log_request_id_length check (char_length(request_id) between 1 and 128),
  constraint audit_log_details_is_object check (details is null or jsonb_typeof(details) = 'object'),
  constraint audit_log_details_no_secrets check (details is null or not app.jsonb_has_secret_key(details))
);
create index audit_log_occurred_idx on app.audit_log (occurred_at desc);
create index audit_log_machine_idx on app.audit_log (machine_ip, occurred_at desc) where machine_ip is not null;
create index audit_log_action_idx on app.audit_log (action, occurred_at desc);

comment on table app.audit_log is
  'Append-only audit trail. UPDATE, DELETE and TRUNCATE are blocked for every role. details never holds secrets.';

-- Append-only, for every role including the owner.
create function app.audit_log_block_changes()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'app.audit_log is append-only (% is not allowed)', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger audit_log_block_update_delete
  before update or delete on app.audit_log
  for each row execute function app.audit_log_block_changes();
create trigger audit_log_block_truncate
  before truncate on app.audit_log
  for each statement execute function app.audit_log_block_changes();

-- The one place that writes an audit row. Returns the new row id.
create function app.write_audit_event(
  p_actor_type     text,
  p_action         text,
  p_actor_user_id  uuid    default null,
  p_actor_agent_id uuid    default null,
  p_machine_ip     inet    default null,
  p_request_id     text    default null,
  p_details        jsonb   default null
)
returns bigint
language sql
set search_path = ''
as $$
  insert into app.audit_log (actor_type, actor_user_id, actor_agent_id, action, machine_ip, request_id, details)
  values (p_actor_type, p_actor_user_id, p_actor_agent_id, p_action, p_machine_ip, p_request_id, p_details)
  returning id;
$$;

-- RLS is a backstop (policies arrive with SMD-19). The application role (service_role, used by
-- apps/api) may only append and read: UPDATE, DELETE and TRUNCATE are never granted to anyone.
alter table app.audit_log enable row level security;
revoke all on app.audit_log from public, anon, authenticated;
grant usage on schema app to service_role;
grant select, insert on app.audit_log to service_role;
grant usage on sequence app.audit_log_id_seq to service_role;
revoke all on function app.audit_log_block_changes() from public, anon, authenticated;
revoke all on function app.jsonb_has_secret_key(jsonb) from public, anon, authenticated;
revoke all on function app.write_audit_event(text, text, uuid, uuid, inet, text, jsonb) from public, anon, authenticated;
grant execute on function app.write_audit_event(text, text, uuid, uuid, inet, text, jsonb) to service_role;
-- Needed so inserts by service_role can evaluate the details check.
grant execute on function app.jsonb_has_secret_key(jsonb) to service_role;

commit;
