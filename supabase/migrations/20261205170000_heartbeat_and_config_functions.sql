-- SMD-84 (E7-8): heartbeat and agent configuration (contract A2 and S1 to S4, decision G).
-- Every function is `security definer` with a fixed search_path; smd_api has no write on any table (decision R), so
-- these are the only doors. Reads of the effective configuration use the view, which smd_api may now select.
--
--   record_heartbeat        A2: liveness (agents.last_seen_at, machines.last_heartbeat_at), capabilities (written
--                           only when they changed), host details the agent sent, and the configuration it must run.
--                           Not audited: it runs every 15 seconds per agent. The IP claim policy is applied before,
--                           by claim_agent_ip; this function only refuses an agent that does not hold the IP.
--   update_machine_config   S2: the whole override set of one machine (omitted keys mean "use the default").
--   update_default_config   S4: the default configuration (one row).
-- A change bumps the version the agent compares; an identical PUT changes nothing and is not audited.
begin;

grant select on app.effective_agent_config to smd_api;

-- A2 ----------------------------------------------------------------------------------------------------------
create function app.record_heartbeat(
  p_agent_id      uuid,
  p_machine_ip    inet,
  p_agent_version text,
  p_capabilities  jsonb,
  p_system        jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_agent   app.agents%rowtype;
  v_config  jsonb;
  v_version integer;
  v_action  text := 'none';
begin
  update app.agents
     set last_seen_at = now(), agent_version = p_agent_version
   where agent_id = p_agent_id and status = 'active'
  returning * into v_agent;
  if not found then
    return jsonb_build_object('outcome', 'revoked');
  end if;

  -- The agent must hold this IP (claim_agent_ip made it so a moment ago). If it does not, a revocation or another
  -- change happened in between: write nothing about the machine and ask the agent to enroll again.
  if not exists (
    select 1 from app.agent_ip_history h
     where h.agent_id = p_agent_id and h.machine_ip = p_machine_ip and h.ended_at is null
  ) then
    return jsonb_build_object('outcome', 'not_associated', 'required_action', 're_enroll');
  end if;
  -- An agent from before bound_cidr existed cannot claim any IP: it must enroll again.
  if v_agent.bound_cidr is null then
    v_action := 're_enroll';
  end if;

  update app.machines
     set last_heartbeat_at   = now(),
         hostname            = coalesce(p_system ->> 'hostname', hostname),
         os_version          = coalesce(p_system ->> 'os_version', os_version),
         arch                = coalesce(p_system ->> 'arch', arch),
         cpu_model           = coalesce(p_system ->> 'cpu_model', cpu_model),
         cpu_logical_cores   = coalesce((p_system ->> 'cpu_logical_cores')::smallint, cpu_logical_cores),
         ram_total_bytes     = coalesce((p_system ->> 'ram_total_bytes')::bigint, ram_total_bytes),
         is_vm               = coalesce((p_system ->> 'is_vm')::boolean, is_vm)
   where ip_address = p_machine_ip;

  -- Written only when something changed, so a steady fleet does not rewrite this row every 15 seconds.
  insert into app.machine_capabilities as c
    (machine_ip, gpu_status, gpu_vendor, gpu_count, gpu_driver_version, has_load_average)
  values (
    p_machine_ip,
    p_capabilities ->> 'gpu_status',
    p_capabilities ->> 'gpu_vendor',
    (p_capabilities ->> 'gpu_count')::smallint,
    p_capabilities ->> 'gpu_driver_version',
    (p_capabilities ->> 'has_load_average')::boolean
  )
  on conflict (machine_ip) do update
     set gpu_status = excluded.gpu_status,
         gpu_vendor = excluded.gpu_vendor,
         gpu_count = excluded.gpu_count,
         gpu_driver_version = excluded.gpu_driver_version,
         has_load_average = excluded.has_load_average,
         detected_at = now()
   where (c.gpu_status, c.gpu_vendor, c.gpu_count, c.gpu_driver_version, c.has_load_average)
         is distinct from
         (excluded.gpu_status, excluded.gpu_vendor, excluded.gpu_count, excluded.gpu_driver_version,
          excluded.has_load_average);

  select jsonb_build_object(
           'intervals_s', jsonb_build_object(
             'cpu_mem', e.cpu_mem_interval_s, 'slow', e.slow_interval_s, 'device', e.device_interval_s,
             'batch', e.batch_interval_s, 'heartbeat', e.heartbeat_interval_s,
             'top_process', e.top_process_interval_s, 'inventory', e.inventory_interval_s),
           'top_n', e.top_n,
           'queue', jsonb_build_object('max_bytes', e.queue_max_bytes, 'max_age_hours', e.queue_max_age_hours),
           'network_interface_override', e.network_interface_override),
         e.effective_version
    into v_config, v_version
    from app.effective_agent_config e where e.machine_ip = p_machine_ip;

  return jsonb_build_object('outcome', 'ok', 'required_action', v_action,
                            'config', v_config, 'config_version', v_version);
end;
$$;

-- S2 ----------------------------------------------------------------------------------------------------------
-- The effective version is the defaults' version plus the machine's version minus one. A machine without an override
-- row counts as version 1, so the first override row must start at 2, or creating it would not change the effective
-- version and the agent would never see it.
create function app.update_machine_config(
  p_ip         inet,
  p_actor      uuid,
  p_overrides  jsonb,
  p_request_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cur        app.agent_config%rowtype;
  v_cpu_mem    integer := (p_overrides #>> '{intervals_s,cpu_mem}')::integer;
  v_slow       integer := (p_overrides #>> '{intervals_s,slow}')::integer;
  v_device     integer := (p_overrides #>> '{intervals_s,device}')::integer;
  v_batch      integer := (p_overrides #>> '{intervals_s,batch}')::integer;
  v_heartbeat  integer := (p_overrides #>> '{intervals_s,heartbeat}')::integer;
  v_top        integer := (p_overrides #>> '{intervals_s,top_process}')::integer;
  v_inventory  integer := (p_overrides #>> '{intervals_s,inventory}')::integer;
  v_top_n      smallint := (p_overrides ->> 'top_n')::smallint;
  v_max_bytes  bigint := (p_overrides #>> '{queue,max_bytes}')::bigint;
  v_max_age    integer := (p_overrides #>> '{queue,max_age_hours}')::integer;
  v_interface  text := p_overrides ->> 'network_interface_override';
  v_all_null   boolean;
begin
  perform app.require_active_admin(p_actor);
  if not exists (select 1 from app.machines m where m.ip_address = p_ip) then
    return jsonb_build_object('outcome', 'machine_not_found');
  end if;
  -- Two admins saving the first override of one machine at the same time must not collide on the primary key.
  perform pg_advisory_xact_lock(hashtextextended('machine_config:' || host(p_ip), 0));

  v_all_null := coalesce(v_cpu_mem, v_slow, v_device, v_batch, v_heartbeat, v_top, v_inventory,
                         v_top_n, v_max_age) is null
                and v_max_bytes is null and v_interface is null;

  select * into v_cur from app.agent_config c where c.machine_ip = p_ip;
  if not found then
    if v_all_null then
      return jsonb_build_object('outcome', 'unchanged');
    end if;
    insert into app.agent_config (
      machine_ip, cpu_mem_interval_s, slow_interval_s, device_interval_s, batch_interval_s,
      heartbeat_interval_s, top_process_interval_s, inventory_interval_s, top_n,
      queue_max_bytes, queue_max_age_hours, network_interface_override, config_version, updated_by
    ) values (
      p_ip, v_cpu_mem, v_slow, v_device, v_batch, v_heartbeat, v_top, v_inventory, v_top_n,
      v_max_bytes, v_max_age, v_interface, 2, p_actor
    );
  else
    if (v_cur.cpu_mem_interval_s, v_cur.slow_interval_s, v_cur.device_interval_s, v_cur.batch_interval_s,
        v_cur.heartbeat_interval_s, v_cur.top_process_interval_s, v_cur.inventory_interval_s, v_cur.top_n,
        v_cur.queue_max_bytes, v_cur.queue_max_age_hours, v_cur.network_interface_override)
       is not distinct from
       (v_cpu_mem, v_slow, v_device, v_batch, v_heartbeat, v_top, v_inventory, v_top_n,
        v_max_bytes, v_max_age, v_interface) then
      return jsonb_build_object('outcome', 'unchanged');
    end if;
    -- updated_by is set only here, in a real change: the version trigger treats any changed column as a change.
    update app.agent_config
       set cpu_mem_interval_s = v_cpu_mem, slow_interval_s = v_slow, device_interval_s = v_device,
           batch_interval_s = v_batch, heartbeat_interval_s = v_heartbeat, top_process_interval_s = v_top,
           inventory_interval_s = v_inventory, top_n = v_top_n, queue_max_bytes = v_max_bytes,
           queue_max_age_hours = v_max_age, network_interface_override = v_interface, updated_by = p_actor
     where machine_ip = p_ip;
  end if;

  perform app.write_audit_event(
    'user', 'config.machine_updated', p_actor, null, p_ip, p_request_id,
    jsonb_build_object('overrides', p_overrides)
  );
  return jsonb_build_object('outcome', 'updated');
end;
$$;

-- S4 ----------------------------------------------------------------------------------------------------------
create function app.update_default_config(
  p_actor      uuid,
  p_config     jsonb,
  p_request_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cur app.agent_config_defaults%rowtype;
  v_new record;
begin
  perform app.require_active_admin(p_actor);
  if p_config ->> 'network_interface_override' is not null then
    -- The defaults row has no such column: an interface name is a property of one host, not of a fleet.
    raise exception 'the default configuration cannot carry a network interface override' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('default_config', 0));

  select * into v_cur from app.agent_config_defaults d where d.singleton for update;
  select (p_config #>> '{intervals_s,cpu_mem}')::integer as cpu_mem,
         (p_config #>> '{intervals_s,slow}')::integer as slow,
         (p_config #>> '{intervals_s,device}')::integer as device,
         (p_config #>> '{intervals_s,batch}')::integer as batch,
         (p_config #>> '{intervals_s,heartbeat}')::integer as heartbeat,
         (p_config #>> '{intervals_s,top_process}')::integer as top_process,
         (p_config #>> '{intervals_s,inventory}')::integer as inventory,
         (p_config ->> 'top_n')::smallint as top_n,
         (p_config #>> '{queue,max_bytes}')::bigint as max_bytes,
         (p_config #>> '{queue,max_age_hours}')::integer as max_age
    into v_new;

  if (v_cur.cpu_mem_interval_s, v_cur.slow_interval_s, v_cur.device_interval_s, v_cur.batch_interval_s,
      v_cur.heartbeat_interval_s, v_cur.top_process_interval_s, v_cur.inventory_interval_s, v_cur.top_n,
      v_cur.queue_max_bytes, v_cur.queue_max_age_hours)
     is not distinct from
     (v_new.cpu_mem, v_new.slow, v_new.device, v_new.batch, v_new.heartbeat, v_new.top_process,
      v_new.inventory, v_new.top_n, v_new.max_bytes, v_new.max_age) then
    return jsonb_build_object('outcome', 'unchanged');
  end if;

  update app.agent_config_defaults
     set cpu_mem_interval_s = v_new.cpu_mem, slow_interval_s = v_new.slow, device_interval_s = v_new.device,
         batch_interval_s = v_new.batch, heartbeat_interval_s = v_new.heartbeat,
         top_process_interval_s = v_new.top_process, inventory_interval_s = v_new.inventory,
         top_n = v_new.top_n, queue_max_bytes = v_new.max_bytes, queue_max_age_hours = v_new.max_age,
         updated_by = p_actor
   where singleton;

  perform app.write_audit_event(
    'user', 'config.defaults_updated', p_actor, null, null, p_request_id,
    jsonb_build_object('config', p_config)
  );
  return jsonb_build_object('outcome', 'updated');
end;
$$;

revoke all on function app.record_heartbeat(uuid, inet, text, jsonb, jsonb) from public, anon, authenticated;
revoke all on function app.update_machine_config(inet, uuid, jsonb, text) from public, anon, authenticated;
revoke all on function app.update_default_config(uuid, jsonb, text) from public, anon, authenticated;
grant execute on function app.record_heartbeat(uuid, inet, text, jsonb, jsonb) to smd_api;
grant execute on function app.update_machine_config(inet, uuid, jsonb, text) to smd_api;
grant execute on function app.update_default_config(uuid, jsonb, text) to smd_api;

commit;
