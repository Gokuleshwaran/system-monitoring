-- SMD-83 (E7-7): process ingestion (contract A4 top snapshots, A5 inventory; decisions E, L and the attribution rule 4.1).
-- Same doors as the metrics function (20261205180000): one security-definer function per request, the ledger row and
-- the data commit together, the API acknowledges after the function returned. smd_api has no write on any table.
--
--   ingest_top_snapshots     A4: each snapshot becomes one row per process (a process in both ranked lists is one row
--                            with both ranks). A snapshot time that already has rows is a duplicate and is skipped.
--   ingest_process_inventory A5: replaces process_inventory_current for the machine (an older captured_at never
--                            replaces a newer one: the table's trigger keeps the newest) and appends to the rolling
--                            history, atomically.
-- Outcomes: ok, revoked, ip_mismatch, collected_ip_not_held, batch_conflict, partition_missing, and for A4 also
-- top_n_exceeded (a ranked list longer than the machine's configured top-N).
begin;

-- A4 ----------------------------------------------------------------------------------------------------------
create function app.ingest_top_snapshots(
  p_agent_id     uuid,
  p_reported_ip  inet,
  p_collected_ip inet,
  p_batch_id     uuid,
  p_snapshots    jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current  inet;
  v_machine  inet;
  v_first    timestamptz;
  v_last     timestamptz;
  v_total    integer;
  v_new      integer;
  v_top_n    integer;
  v_response jsonb;
  v_stored   app.ingest_batches%rowtype;
  v_inserted integer;
  v_message  text;
  v_skew     constant interval := interval '5 minutes';
begin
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

  select min((s ->> 'sample_time')::timestamptz), max((s ->> 'sample_time')::timestamptz), count(*)::integer
    into v_first, v_last, v_total
    from jsonb_array_elements(p_snapshots) s;

  if v_machine <> v_current and not exists (
    select 1 from app.agent_ip_history h
     where h.agent_id = p_agent_id and h.machine_ip = v_machine
       and h.assigned_at - v_skew <= v_first
       and coalesce(h.ended_at, 'infinity'::timestamptz) + v_skew >= v_last
  ) then
    return jsonb_build_object('outcome', 'collected_ip_not_held');
  end if;

  v_top_n := app.top_n_for(v_machine);
  if exists (
    select 1 from jsonb_array_elements(p_snapshots) s
     where jsonb_array_length(s -> 'by_cpu') > v_top_n or jsonb_array_length(s -> 'by_memory') > v_top_n
  ) then
    return jsonb_build_object('outcome', 'top_n_exceeded');
  end if;

  begin
    insert into app.ingest_batches (batch_id, agent_id, machine_ip, kind, first_sample_at, last_sample_at,
                                    sample_count, process_snapshot_count)
    values (p_batch_id, p_agent_id, v_machine, 'top', v_first, v_last, 0, v_total)
    on conflict (batch_id) do nothing;
    get diagnostics v_inserted = row_count;

    if v_inserted = 0 then
      select * into v_stored from app.ingest_batches where batch_id = p_batch_id;
      if v_stored.agent_id <> p_agent_id or v_stored.kind <> 'top' then
        return jsonb_build_object('outcome', 'batch_conflict');
      end if;
      return jsonb_build_object('outcome', 'ok', 'already_accepted', true) || v_stored.response;
    end if;

    -- A snapshot time counts as new when no row exists for it yet (a time repeated in the batch counts once).
    select count(distinct t)::integer into v_new
      from (select (s ->> 'sample_time')::timestamptz as t from jsonb_array_elements(p_snapshots) s) q
     where not exists (select 1 from app.process_top_snapshots e where e.machine_ip = v_machine and e.sampled_at = q.t);

    with snaps as (
      select (s ->> 'sample_time')::timestamptz as t, s -> 'by_cpu' as by_cpu, s -> 'by_memory' as by_mem
        from jsonb_array_elements(p_snapshots) s
    ),
    cpu as (
      select distinct on (sn.t, (e.item ->> 'pid')::integer)
             sn.t, (e.item ->> 'pid')::integer as pid, e.item ->> 'name' as name,
             (e.item ->> 'cpu_pct')::real as cpu_pct, (e.item ->> 'mem_bytes')::bigint as mem_bytes,
             e.ord::smallint as rank
        from snaps sn, jsonb_array_elements(sn.by_cpu) with ordinality as e(item, ord)
       order by sn.t, (e.item ->> 'pid')::integer, e.ord
    ),
    mem as (
      select distinct on (sn.t, (e.item ->> 'pid')::integer)
             sn.t, (e.item ->> 'pid')::integer as pid, e.item ->> 'name' as name,
             (e.item ->> 'cpu_pct')::real as cpu_pct, (e.item ->> 'mem_bytes')::bigint as mem_bytes,
             e.ord::smallint as rank
        from snaps sn, jsonb_array_elements(sn.by_mem) with ordinality as e(item, ord)
       order by sn.t, (e.item ->> 'pid')::integer, e.ord
    )
    insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_pct, mem_bytes, cpu_rank, mem_rank)
    select v_machine, coalesce(c.t, m.t), coalesce(c.pid, m.pid), coalesce(c.name, m.name),
           coalesce(c.cpu_pct, m.cpu_pct), coalesce(c.mem_bytes, m.mem_bytes), c.rank, m.rank
      from cpu c full join mem m on m.t = c.t and m.pid = c.pid
     -- A snapshot time that already has rows is a duplicate: its processes are not added to it.
     where not exists (
       select 1 from app.process_top_snapshots e
        where e.machine_ip = v_machine and e.sampled_at = coalesce(c.t, m.t))
    on conflict do nothing;

    v_response := jsonb_build_object('accepted', v_new, 'duplicate_samples', v_total - v_new);
    update app.ingest_batches set response = v_response where batch_id = p_batch_id;
    return jsonb_build_object('outcome', 'ok', 'already_accepted', false) || v_response;
  exception when check_violation then
    get stacked diagnostics v_message = message_text;
    if v_message not like 'no partition of relation%' then
      raise;
    end if;
    return jsonb_build_object('outcome', 'partition_missing');
  end;
end;
$$;

-- A5 ----------------------------------------------------------------------------------------------------------
create function app.ingest_process_inventory(
  p_agent_id     uuid,
  p_reported_ip  inet,
  p_collected_ip inet,
  p_batch_id     uuid,
  p_captured_at  timestamptz,
  p_processes    jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current  inet;
  v_machine  inet;
  v_count    integer := jsonb_array_length(p_processes);
  v_response jsonb;
  v_stored   app.ingest_batches%rowtype;
  v_inserted integer;
  v_message  text;
  v_skew     constant interval := interval '5 minutes';
begin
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

  if v_machine <> v_current and not exists (
    select 1 from app.agent_ip_history h
     where h.agent_id = p_agent_id and h.machine_ip = v_machine
       and h.assigned_at - v_skew <= p_captured_at
       and coalesce(h.ended_at, 'infinity'::timestamptz) + v_skew >= p_captured_at
  ) then
    return jsonb_build_object('outcome', 'collected_ip_not_held');
  end if;

  begin
    insert into app.ingest_batches (batch_id, agent_id, machine_ip, kind, first_sample_at, last_sample_at,
                                    sample_count, process_snapshot_count)
    values (p_batch_id, p_agent_id, v_machine, 'inventory', p_captured_at, p_captured_at, 0, 1)
    on conflict (batch_id) do nothing;
    get diagnostics v_inserted = row_count;

    if v_inserted = 0 then
      select * into v_stored from app.ingest_batches where batch_id = p_batch_id;
      if v_stored.agent_id <> p_agent_id or v_stored.kind <> 'inventory' then
        return jsonb_build_object('outcome', 'batch_conflict');
      end if;
      return jsonb_build_object('outcome', 'ok', 'already_accepted', true) || v_stored.response;
    end if;

    -- Both writes are in this one transaction: the current list and the history never disagree. The trigger of
    -- process_inventory_current leaves a newer row alone when this inventory is older (a late or replayed one).
    insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
    values (v_machine, p_captured_at, v_count, p_processes)
    on conflict (machine_ip) do update
       set captured_at = excluded.captured_at, process_count = excluded.process_count, processes = excluded.processes;
    insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes)
    values (v_machine, p_captured_at, v_count, p_processes)
    on conflict do nothing;

    v_response := jsonb_build_object('process_count', v_count);
    update app.ingest_batches set response = v_response where batch_id = p_batch_id;
    return jsonb_build_object('outcome', 'ok', 'already_accepted', false) || v_response;
  exception when check_violation then
    get stacked diagnostics v_message = message_text;
    if v_message not like 'no partition of relation%' then
      raise;
    end if;
    return jsonb_build_object('outcome', 'partition_missing');
  end;
end;
$$;

revoke all on function app.ingest_top_snapshots(uuid, inet, inet, uuid, jsonb) from public, anon, authenticated;
revoke all on function app.ingest_process_inventory(uuid, inet, inet, uuid, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function app.ingest_top_snapshots(uuid, inet, inet, uuid, jsonb) to smd_api;
grant execute on function app.ingest_process_inventory(uuid, inet, inet, uuid, timestamptz, jsonb) to smd_api;

commit;
