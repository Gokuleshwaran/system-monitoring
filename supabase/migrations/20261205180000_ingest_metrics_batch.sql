-- SMD-82 (E7-6): metrics ingestion (contract A3, decisions E, F, G; design finding F1 and the attribution rule 4.1).
-- One function is the only door: the ledger row and every sample commit together or not at all, and the API
-- acknowledges only after the function returned. smd_api has no write on any table (decision R).
--
-- F1: the idempotency ledger gains `kind` (metrics, top or inventory; the process stories use the other two) and the
-- `response` of the first acceptance, so a repeated batch is answered with the same counts.
begin;

alter table app.ingest_batches
  add column kind     text  not null default 'metrics',
  add column response jsonb;
alter table app.ingest_batches
  add constraint ingest_batches_kind_valid check (kind in ('metrics', 'top', 'inventory'));
comment on column app.ingest_batches.kind is 'Which endpoint accepted the batch: metrics (A3), top (A4) or inventory (A5).';
comment on column app.ingest_batches.response is 'Counts of the first acceptance, returned again when the same batch_id is replayed.';

-- p_reported_ip   the agent's claim (contract 2.11); it must be the IP the agent holds now.
-- p_collected_ip  the machine the samples belong to; null means the reported IP. Another IP is accepted only if this
--                 agent held it over the whole sample range (agent_ip_history), within the 5-minute skew window.
-- p_fast, p_slow, p_devices  arrays of samples (jsonb), already validated by the API; column names as in the tables
--                 (sample_time instead of sampled_at, mem_used_pct already derived).
-- Outcomes: ok, revoked, ip_mismatch, collected_ip_not_held, batch_conflict (the batch_id belongs to another agent or
-- endpoint), partition_missing (no daily partition for a sample time: nothing is written, the agent retries).
create function app.ingest_metrics_batch(
  p_agent_id    uuid,
  p_reported_ip inet,
  p_collected_ip inet,
  p_batch_id    uuid,
  p_fast        jsonb,
  p_slow        jsonb,
  p_devices     jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current    inet;
  v_machine    inet;
  v_first      timestamptz;
  v_last       timestamptz;
  v_total      integer;
  v_fast_in    integer := 0;
  v_slow_in    integer := 0;
  v_dev_in     integer := 0;
  v_dup        integer;
  v_response   jsonb;
  v_stored     app.ingest_batches%rowtype;
  v_inserted   integer;
  v_constraint text;
  v_skew       constant interval := interval '5 minutes';
begin
  -- Share-lock the agent row: a revocation that commits after this waits for the batch, and one that committed
  -- before is seen here.
  perform 1 from app.agents where agent_id = p_agent_id and status = 'active' for share;
  if not found then
    return jsonb_build_object('outcome', 'revoked');
  end if;

  select h.machine_ip into v_current
    from app.agent_ip_history h where h.agent_id = p_agent_id and h.ended_at is null;
  if v_current is null or v_current <> p_reported_ip then
    return jsonb_build_object('outcome', 'ip_mismatch');
  end if;

  v_machine := coalesce(p_collected_ip, p_reported_ip);

  select min(t), max(t), count(*)::integer into v_first, v_last, v_total
    from (
      select (x ->> 'sample_time')::timestamptz as t from jsonb_array_elements(p_fast) x
      union all select (x ->> 'sample_time')::timestamptz from jsonb_array_elements(p_slow) x
      union all select (x ->> 'sample_time')::timestamptz from jsonb_array_elements(p_devices) x
    ) s;

  -- Held in the past: the agent had this IP from before the first sample to after the last one.
  if v_machine <> v_current and not exists (
    select 1 from app.agent_ip_history h
     where h.agent_id = p_agent_id and h.machine_ip = v_machine
       and h.assigned_at - v_skew <= v_first
       and coalesce(h.ended_at, 'infinity'::timestamptz) + v_skew >= v_last
  ) then
    return jsonb_build_object('outcome', 'collected_ip_not_held');
  end if;

  begin
    insert into app.ingest_batches (batch_id, agent_id, machine_ip, kind, first_sample_at, last_sample_at,
                                    sample_count, process_snapshot_count)
    values (p_batch_id, p_agent_id, v_machine, 'metrics', v_first, v_last, v_total, 0)
    on conflict (batch_id) do nothing;
    get diagnostics v_inserted = row_count;

    if v_inserted = 0 then
      -- Seen before (a replay, or a concurrent copy that has since committed): answer with the first counts.
      select * into v_stored from app.ingest_batches where batch_id = p_batch_id;
      if v_stored.agent_id <> p_agent_id or v_stored.kind <> 'metrics' then
        return jsonb_build_object('outcome', 'batch_conflict');
      end if;
      return jsonb_build_object('outcome', 'ok', 'already_accepted', true) || v_stored.response;
    end if;

    with ins as (
      insert into app.metric_samples_fast
        (machine_ip, sampled_at, cpu_pct, cpu_user_pct, cpu_system_pct, load_avg_1, mem_used_bytes, mem_used_pct,
         swap_used_bytes)
      select v_machine, x.sample_time, x.cpu_pct, x.cpu_user_pct, x.cpu_system_pct, x.load_avg_1, x.mem_used_bytes,
             x.mem_used_pct, x.swap_used_bytes
        from jsonb_to_recordset(p_fast) as x(
          sample_time timestamptz, cpu_pct real, cpu_user_pct real, cpu_system_pct real, load_avg_1 real,
          mem_used_bytes bigint, mem_used_pct real, swap_used_bytes bigint)
      on conflict do nothing
      returning 1)
    select count(*)::integer into v_fast_in from ins;

    with ins as (
      insert into app.metric_samples_slow
        (machine_ip, sampled_at, gpu_util_pct, gpu_mem_used_bytes, gpu_temp_c, gpu_power_w, disk_read_bps,
         disk_write_bps, disk_used_pct_max, net_rx_bps, net_tx_bps)
      select v_machine, x.sample_time, x.gpu_util_pct, x.gpu_mem_used_bytes, x.gpu_temp_c, x.gpu_power_w,
             x.disk_read_bps, x.disk_write_bps, x.disk_used_pct_max, x.net_rx_bps, x.net_tx_bps
        from jsonb_to_recordset(p_slow) as x(
          sample_time timestamptz, gpu_util_pct real, gpu_mem_used_bytes bigint, gpu_temp_c real, gpu_power_w real,
          disk_read_bps bigint, disk_write_bps bigint, disk_used_pct_max real, net_rx_bps bigint, net_tx_bps bigint)
      on conflict do nothing
      returning 1)
    select count(*)::integer into v_slow_in from ins;

    with ins as (
      insert into app.metric_device_samples
        (machine_ip, sampled_at, kind, device, used_bytes, total_bytes, read_bps, write_bps, rx_bps, tx_bps,
         util_pct, mem_used_bytes, temp_c)
      select v_machine, x.sample_time, x.kind, x.device, x.used_bytes, x.total_bytes, x.read_bps, x.write_bps,
             x.rx_bps, x.tx_bps, x.util_pct, x.mem_used_bytes, x.temp_c
        from jsonb_to_recordset(p_devices) as x(
          sample_time timestamptz, kind text, device text, used_bytes bigint, total_bytes bigint, read_bps bigint,
          write_bps bigint, rx_bps bigint, tx_bps bigint, util_pct real, mem_used_bytes bigint, temp_c real)
      on conflict do nothing
      returning 1)
    select count(*)::integer into v_dev_in from ins;

    v_dup := v_total - v_fast_in - v_slow_in - v_dev_in;
    v_response := jsonb_build_object(
      'accepted', jsonb_build_object('fast', v_fast_in, 'slow', v_slow_in, 'devices', v_dev_in),
      'duplicate_samples', v_dup);
    update app.ingest_batches set response = v_response where batch_id = p_batch_id;
    return jsonb_build_object('outcome', 'ok', 'already_accepted', false) || v_response;
  exception when check_violation then
    get stacked diagnostics v_constraint = constraint_name;
    -- A violated column check means the API let a bad value through: surface it. Without a constraint name the
    -- partition for a sample day does not exist; the subtransaction rolled the ledger row back with the samples.
    if coalesce(v_constraint, '') <> '' then
      raise;
    end if;
    return jsonb_build_object('outcome', 'partition_missing');
  end;
end;
$$;

revoke all on function app.ingest_metrics_batch(uuid, inet, inet, uuid, jsonb, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function app.ingest_metrics_batch(uuid, inet, inet, uuid, jsonb, jsonb, jsonb) to smd_api;

commit;
