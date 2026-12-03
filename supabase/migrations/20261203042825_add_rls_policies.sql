-- SMD-19 (E2-10): admin and viewer roles enforced in the database (decision D).
-- The backend (Express with a server-only credential) is the trusted boundary and still checks
-- authorization itself. Row Level Security here is defense in depth for anything that reaches the
-- database as a signed-in dashboard user (the `authenticated` role). The app schema is not exposed
-- through PostgREST. `anon` keeps no access at all, and agents never connect to Supabase.
--
-- Roles (app.profiles.role): admin and viewer, in a single team, no multi-tenancy.
--   viewer: read monitoring data only.
--   admin : everything a viewer can read, plus read and manage agents, enrollment tokens, agent
--           configuration and alert rules, and acknowledge alerts. Read the audit log and ingestion ledgers.
-- Never available to client roles: DELETE, TRUNCATE, writing metrics/processes/machines (ingestion goes
-- through the server credential), and reading credential_hash or token_hash (column-level grants).
--
-- service_role: nothing is granted here beyond the audit log (SMD-18). Its table privileges depend on
-- the open database-access-path decision (decision 7, story E7-3).
begin;

-- ---------------------------------------------------------------------------------------------
-- Role helpers. SECURITY DEFINER so they can read profiles without recursing into profiles' own
-- policies. They only ever look at the caller (auth.uid()), and a disabled profile counts as no role.
-- ---------------------------------------------------------------------------------------------
create function app.current_app_role()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select p.role
  from app.profiles as p
  where p.user_id = (select auth.uid())
    and p.disabled_at is null;
$$;

create function app.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(app.current_app_role() = 'admin', false);
$$;

-- Any signed-in dashboard user with an active profile (admin or viewer).
create function app.is_member()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(app.current_app_role() in ('admin', 'viewer'), false);
$$;

revoke all on function app.current_app_role(), app.is_admin(), app.is_member() from public, anon;
grant execute on function app.current_app_role(), app.is_admin(), app.is_member() to authenticated;

-- Revoking an agent (an admin action) closes its IP association. That trigger writes to a table the
-- admin has no direct write access to, so it runs with its owner's rights. It is fixed to its own
-- agent, qualified, and has an empty search_path.
alter function app.agents_close_ip_on_revoke() security definer;

-- ---------------------------------------------------------------------------------------------
-- Privileges for signed-in users. RLS policies below decide which rows; these decide which
-- operations and columns. Nothing grants DELETE or TRUNCATE.
-- ---------------------------------------------------------------------------------------------
grant usage on schema app to authenticated;

-- Monitoring data: read.
grant select on
  app.machines, app.machine_status, app.machine_capabilities,
  app.metric_samples_fast, app.metric_samples_slow, app.metric_device_samples,
  app.process_top_snapshots, app.process_inventory_current, app.process_inventory_history,
  app.alert_rules, app.alerts, app.recommendations
  to authenticated;

-- Admin-only data. Hash columns (credential_hash, token_hash) are deliberately left out of SELECT.
grant select (agent_id, status, enrolled_at, credential_rotated_at, revoked_at, revoked_by, agent_version, last_seen_at)
  on app.agents to authenticated;
grant select (id, created_by, created_at, expires_at, used_at, used_by_agent_id, label)
  on app.enrollment_tokens to authenticated;
grant select on
  app.agent_ip_history, app.ingest_batches, app.audit_log,
  app.agent_config_defaults, app.agent_config, app.effective_agent_config, app.retention_settings
  to authenticated;
grant select, insert on app.profiles to authenticated;

-- Admin writes (each is also limited by an admin-only policy below).
grant update (status, revoked_at, revoked_by) on app.agents to authenticated;
grant insert (token_hash, created_by, expires_at, label) on app.enrollment_tokens to authenticated;
grant update (expires_at, label) on app.enrollment_tokens to authenticated;
grant insert, update on app.agent_config to authenticated;
grant update on app.agent_config_defaults, app.retention_settings to authenticated;
grant insert, update on app.alert_rules to authenticated;
grant update (status, acknowledged_at, acknowledged_by) on app.alerts to authenticated;
grant update (role, display_name, disabled_at) on app.profiles to authenticated;

-- The audit log is append-only: admins read it (above); nobody writes it as a signed-in user.
-- valid_enrollment_tokens exposes token_hash and stays server-only.

-- ---------------------------------------------------------------------------------------------
-- Policies. Names: <table>_<who>_<what>. All are for the authenticated role only.
-- ---------------------------------------------------------------------------------------------

-- Monitoring data: any active member (viewer or admin) may read.
create policy machines_member_read              on app.machines                  for select to authenticated using (app.is_member());
create policy machine_capabilities_member_read  on app.machine_capabilities      for select to authenticated using (app.is_member());
create policy metric_samples_fast_member_read   on app.metric_samples_fast       for select to authenticated using (app.is_member());
create policy metric_samples_slow_member_read   on app.metric_samples_slow       for select to authenticated using (app.is_member());
create policy metric_device_samples_member_read on app.metric_device_samples     for select to authenticated using (app.is_member());
create policy process_top_member_read           on app.process_top_snapshots     for select to authenticated using (app.is_member());
create policy process_inventory_current_member_read on app.process_inventory_current for select to authenticated using (app.is_member());
create policy process_inventory_history_member_read on app.process_inventory_history for select to authenticated using (app.is_member());
create policy alert_rules_member_read           on app.alert_rules               for select to authenticated using (app.is_member());
create policy alerts_member_read                on app.alerts                    for select to authenticated using (app.is_member());
create policy recommendations_member_read       on app.recommendations           for select to authenticated using (app.is_member());

-- Admin-only reads.
create policy agents_admin_read                 on app.agents                    for select to authenticated using (app.is_admin());
create policy enrollment_tokens_admin_read      on app.enrollment_tokens         for select to authenticated using (app.is_admin());
create policy agent_ip_history_admin_read       on app.agent_ip_history          for select to authenticated using (app.is_admin());
create policy ingest_batches_admin_read         on app.ingest_batches            for select to authenticated using (app.is_admin());
create policy audit_log_admin_read              on app.audit_log                 for select to authenticated using (app.is_admin());
create policy agent_config_defaults_admin_read  on app.agent_config_defaults     for select to authenticated using (app.is_admin());
create policy agent_config_admin_read           on app.agent_config              for select to authenticated using (app.is_admin());
create policy retention_settings_admin_read     on app.retention_settings        for select to authenticated using (app.is_admin());

-- Profiles: everyone reads their own row; admins read all.
create policy profiles_self_or_admin_read on app.profiles for select to authenticated
  using (user_id = (select auth.uid()) or app.is_admin());
create policy profiles_admin_insert on app.profiles for insert to authenticated
  with check (app.is_admin());
create policy profiles_admin_update on app.profiles for update to authenticated
  using (app.is_admin()) with check (app.is_admin());

-- Admin writes.
create policy agents_admin_revoke on app.agents for update to authenticated
  using (app.is_admin()) with check (app.is_admin());
create policy enrollment_tokens_admin_issue on app.enrollment_tokens for insert to authenticated
  with check (app.is_admin() and created_by = (select auth.uid()));
create policy enrollment_tokens_admin_update on app.enrollment_tokens for update to authenticated
  using (app.is_admin()) with check (app.is_admin());
create policy agent_config_admin_insert on app.agent_config for insert to authenticated
  with check (app.is_admin());
create policy agent_config_admin_update on app.agent_config for update to authenticated
  using (app.is_admin()) with check (app.is_admin());
create policy agent_config_defaults_admin_update on app.agent_config_defaults for update to authenticated
  using (app.is_admin()) with check (app.is_admin());
create policy retention_settings_admin_update on app.retention_settings for update to authenticated
  using (app.is_admin()) with check (app.is_admin());
create policy alert_rules_admin_insert on app.alert_rules for insert to authenticated
  with check (app.is_admin());
create policy alert_rules_admin_update on app.alert_rules for update to authenticated
  using (app.is_admin()) with check (app.is_admin());

-- Alerts are acknowledge-only (decision I): an admin may acknowledge an alert that is not cleared,
-- recording themselves as the acknowledging user. Clearing is done by the server.
create policy alerts_admin_acknowledge on app.alerts for update to authenticated
  using (app.is_admin() and status <> 'cleared')
  with check (app.is_admin() and status = 'acknowledged' and acknowledged_by = (select auth.uid()));

commit;
