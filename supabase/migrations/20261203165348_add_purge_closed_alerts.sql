-- SMD-172 (E2-13): purge closed alerts and their recommendations.
-- Closed (cleared) alerts and the recommendations linked to them are kept 45 days (approved 2026-12-03,
-- .claude/OPEN_DECISIONS.md section M), then deleted by a daily job. SMD-20's retention jobs never touch
-- alerts (its AC6), so this is a separate job. Open and acknowledged alerts are never deleted, whatever
-- their age. Machines, agents, alert rules, metrics and the audit log are untouched.
begin;

-- The retention length is a setting, not a constant. An admin may change it through retention_settings
-- (RLS policy from SMD-19); it must stay between a week and a year.
alter table app.retention_settings
  add column closed_alert_days integer not null default 45,
  add constraint retention_settings_closed_alert_days_range check (closed_alert_days between 7 and 365);

-- Deletes the recommendations of the expired alerts first, then the alerts themselves. recommendations
-- reference alerts with ON DELETE RESTRICT, so the order matters, and the two statements run in the same
-- transaction (the caller's), so a failure leaves nothing half-deleted. Idempotent. Returns alerts deleted.
create function app.purge_closed_alerts(p_now timestamptz default now())
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_cutoff timestamptz := p_now - make_interval(days => (select s.closed_alert_days from app.retention_settings as s));
  v_ids    bigint[];
  v_rows   bigint;
begin
  select coalesce(array_agg(a.id), '{}') into v_ids
  from app.alerts as a
  where a.status = 'cleared' and a.cleared_at < v_cutoff;

  delete from app.recommendations as r where r.alert_id = any (v_ids);
  delete from app.alerts as a where a.id = any (v_ids);
  get diagnostics v_rows = row_count;

  return v_rows;
end;
$$;

-- The logging runner gets the new job on its allow-list (same body as SMD-20 otherwise): it runs the job
-- inside an exception block, logs ok or failed, rolls a failed run back and never raises.
create or replace function app.run_maintenance_job(p_job text, p_now timestamptz default now())
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_started timestamptz := clock_timestamp();
  v_rows    bigint;
begin
  if p_job not in ('maintain_partitions', 'drop_expired_partitions', 'thin_top_snapshots', 'rollup_hourly',
                   'purge_ingest_batches', 'purge_old_rollups', 'purge_maintenance_log', 'purge_closed_alerts') then
    raise exception 'unknown maintenance job: %', p_job using errcode = 'invalid_parameter_value';
  end if;

  begin
    execute format('select app.%I($1)', p_job) into v_rows using p_now;
    insert into app.maintenance_log (job, started_at, finished_at, status, rows_affected)
    values (p_job, v_started, clock_timestamp(), 'ok', v_rows);
  exception when others then
    insert into app.maintenance_log (job, started_at, finished_at, status, error)
    values (p_job, v_started, clock_timestamp(), 'failed', left(sqlerrm, 1000));
  end;
end;
$$;

-- Only the owner (pg_cron runs as the owner) may run the job: it deletes data.
revoke all on function app.purge_closed_alerts(timestamptz) from public, anon, authenticated;

-- Daily at 00:50 UTC, through the logging runner.
select cron.schedule('smd-purge-closed-alerts', '50 0 * * *', $$select app.run_maintenance_job('purge_closed_alerts')$$);

commit;
