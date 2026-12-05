-- SMD-79 (E7-3): the least-privilege login role of the API (decision R, docs/api/backend-design.md).
-- The API connects as `smd_api` through the pooler and holds no service-role key. The role can SELECT what the
-- dashboard and the authentication code need, and it can write NOTHING directly: every write goes through a
-- `security definer` function in schema app that the later stories add (ingest, heartbeat, enrollment, ...),
-- and this role gets EXECUTE on exactly those functions, one by one.
--
-- No password is set here and none ever is in the repository: an administrator runs
-- `alter role smd_api password '<generated>'` once per environment (docs/database/migrations.md). Local
-- development gets a known development password from supabase/seed.sql, which never runs on dev or prod.
begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'smd_api') then
    create role smd_api login
      nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit
      connection limit 20;
  end if;
end
$$;

-- Defaults that bound what one connection can do to the database, whatever the application does. They are
-- stored on the role, so they hold behind a pooler as well.
alter role smd_api set statement_timeout = '8s';
alter role smd_api set lock_timeout = '3s';
alter role smd_api set idle_in_transaction_session_timeout = '10s';

revoke all on schema public from smd_api;
grant usage on schema app to smd_api;

-- Reads. Dashboard data, the machine registry, the agent record (authentication reads `credential_hash`),
-- profiles (the role of a signed-in user), configuration, alerts and the audit log (the admin view).
grant select on
  app.machines,
  app.machine_status,
  app.machine_capabilities,
  app.metric_samples_fast,
  app.metric_samples_slow,
  app.metric_device_samples,
  app.metric_rollups_hourly,
  app.process_top_snapshots,
  app.process_inventory_current,
  app.process_inventory_history,
  app.alert_rules,
  app.alerts,
  app.recommendations,
  app.agents,
  app.agent_ip_history,
  app.profiles,
  app.agent_config,
  app.agent_config_defaults,
  app.retention_settings,
  app.audit_log
to smd_api;

-- Enrollment tokens: every column except the hash. A token is looked up only inside the redemption function.
grant select (id, created_by, created_at, expires_at, used_at, used_by_agent_id, label)
  on app.enrollment_tokens to smd_api;

-- RLS stays enabled on every table (a backstop for the signed-in roles). This role reads through a policy of
-- its own, because on a hosted Postgres a non-superuser cannot create a role that bypasses row level security.
do $$
declare
  t text;
begin
  foreach t in array array[
    'machines', 'machine_capabilities', 'metric_samples_fast', 'metric_samples_slow',
    'metric_device_samples', 'metric_rollups_hourly', 'process_top_snapshots',
    'process_inventory_current', 'process_inventory_history', 'alert_rules', 'alerts',
    'recommendations', 'agents', 'agent_ip_history', 'profiles', 'agent_config',
    'agent_config_defaults', 'retention_settings', 'audit_log', 'enrollment_tokens'
  ]
  loop
    execute format('create policy %I on app.%I for select to smd_api using (true)', t || '_api_read', t);
  end loop;
end
$$;

commit;
