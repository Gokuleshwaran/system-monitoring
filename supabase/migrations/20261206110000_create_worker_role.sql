-- SMD-116 (E9-4): the least-privilege login role of the analytics worker (docs/analytics/design.md 3.7, decision V).
-- The worker is NOT the API: if the API were compromised it must not be able to forge alerts, so the worker has its
-- own identity. It can SELECT what the evaluation needs (never a credential or token hash) and it can write
-- NOTHING directly: its only writes are the functions it is granted to execute, one by one. Today that is the
-- lease; the function that applies alert changes is granted by the story that creates it (E9-5).
--
-- No password is set here and none ever is in the repository: an administrator runs
-- `alter role smd_worker password '<generated>'` once per environment (docs/database/migrations.md). Local
-- development gets a known development password from supabase/seed.sql, which never runs on dev or prod.
begin;

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'smd_worker') then
    create role smd_worker login
      nosuperuser nocreatedb nocreaterole noreplication nobypassrls noinherit
      connection limit 3;
  end if;
end
$$;

alter role smd_worker set statement_timeout = '8s';
alter role smd_worker set lock_timeout = '3s';
alter role smd_worker set idle_in_transaction_session_timeout = '10s';

revoke all on schema public from smd_worker;
grant usage on schema app to smd_worker;

-- What an evaluation reads: the machines and their capabilities, the samples, the top processes (evidence), the
-- rules, the alerts and their history, the recommendations, the IP associations (to know which agent is active)
-- and the effective agent configuration (to know how often a source samples).
grant select on
  app.machines,
  app.machine_capabilities,
  app.metric_samples_fast,
  app.metric_samples_slow,
  app.metric_device_samples,
  app.process_top_snapshots,
  app.alert_rules,
  app.alerts,
  app.alert_events,
  app.recommendations,
  app.agent_ip_history,
  app.agent_config,
  app.agent_config_defaults,
  app.effective_agent_config
to smd_worker;

-- Agents: only the columns the evaluation needs. Never `credential_hash`, `next_credential_hash` or anything else
-- about authentication.
grant select (agent_id, status, last_seen_at, last_queue_depth, last_queue_oldest_at)
  on app.agents to smd_worker;

-- RLS stays enabled on every table; the worker reads through a policy of its own (as smd_api does).
do $$
declare
  t text;
begin
  foreach t in array array[
    'machines', 'machine_capabilities', 'metric_samples_fast', 'metric_samples_slow',
    'metric_device_samples', 'process_top_snapshots', 'alert_rules', 'alerts', 'alert_events',
    'recommendations', 'agent_ip_history', 'agent_config', 'agent_config_defaults', 'agents'
  ]
  loop
    execute format('create policy %I on app.%I for select to smd_worker using (true)', t || '_worker_read', t);
  end loop;
end
$$;

-- The only things it may execute.
grant execute on function app.acquire_evaluator_lease(text, integer) to smd_worker;
grant execute on function app.release_evaluator_lease(text) to smd_worker;

commit;
