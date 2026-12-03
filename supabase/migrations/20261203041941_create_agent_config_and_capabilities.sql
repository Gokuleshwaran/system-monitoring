-- SMD-16 (E2-7): agent configuration and reported capabilities.
-- Server-driven configuration (decision G): the agent receives its intervals through the heartbeat.
-- Defaults are the approved intervals. Floors and ceilings were approved on 2026-12-03
-- (.claude/OPEN_DECISIONS.md, section M). Configuration is keyed by machine IP (approved dictionary),
-- never by agent_id. In agent_config, NULL means "use the default".
begin;

-- ---------------------------------------------------------------------------------------------
-- Defaults (one row).
-- ---------------------------------------------------------------------------------------------
create table app.agent_config_defaults (
  singleton              boolean primary key default true,
  cpu_mem_interval_s     integer not null default 2,
  slow_interval_s        integer not null default 5,
  device_interval_s      integer not null default 30,
  batch_interval_s       integer not null default 5,
  -- The ceiling is the default: a machine counts as offline after 45 s without a heartbeat (decision J).
  heartbeat_interval_s   integer not null default 15,
  top_process_interval_s integer not null default 5,
  inventory_interval_s   integer not null default 30,
  top_n                  smallint not null default 20,
  queue_max_bytes        bigint not null default 104857600,   -- 100 MB (decision G)
  queue_max_age_hours    integer not null default 24,         -- 24 h (decision G)
  config_version         integer not null default 1,
  updated_at             timestamptz not null default now(),
  updated_by             uuid references app.profiles (user_id) on delete restrict,
  constraint agent_config_defaults_singleton check (singleton),
  constraint agent_config_defaults_cpu_mem_range check (cpu_mem_interval_s between 1 and 30),
  constraint agent_config_defaults_slow_range check (slow_interval_s between 2 and 60),
  constraint agent_config_defaults_device_range check (device_interval_s between 10 and 300),
  constraint agent_config_defaults_batch_range check (batch_interval_s between 2 and 60),
  constraint agent_config_defaults_heartbeat_range check (heartbeat_interval_s between 5 and 15),
  constraint agent_config_defaults_top_process_range check (top_process_interval_s between 5 and 60),
  constraint agent_config_defaults_inventory_range check (inventory_interval_s between 10 and 300),
  constraint agent_config_defaults_top_n_range check (top_n between 5 and 50),
  constraint agent_config_defaults_queue_bytes_positive check (queue_max_bytes > 0),
  constraint agent_config_defaults_queue_age_positive check (queue_max_age_hours > 0)
);
insert into app.agent_config_defaults default values;

-- ---------------------------------------------------------------------------------------------
-- Per-machine overrides. Every value is optional; NULL = use the default.
-- ---------------------------------------------------------------------------------------------
create table app.agent_config (
  machine_ip                 inet primary key references app.machines (ip_address) on delete restrict,
  cpu_mem_interval_s         integer,
  slow_interval_s            integer,
  device_interval_s          integer,
  batch_interval_s           integer,
  heartbeat_interval_s       integer,
  top_process_interval_s     integer,
  inventory_interval_s       integer,
  top_n                      smallint,
  queue_max_bytes            bigint,
  queue_max_age_hours        integer,
  -- Admin override of the interface used to pick the reported IP (decision B).
  network_interface_override text,
  config_version             integer not null default 1,
  updated_at                 timestamptz not null default now(),
  updated_by                 uuid references app.profiles (user_id) on delete restrict,
  constraint agent_config_cpu_mem_range check (cpu_mem_interval_s between 1 and 30),
  constraint agent_config_slow_range check (slow_interval_s between 2 and 60),
  constraint agent_config_device_range check (device_interval_s between 10 and 300),
  constraint agent_config_batch_range check (batch_interval_s between 2 and 60),
  constraint agent_config_heartbeat_range check (heartbeat_interval_s between 5 and 15),
  constraint agent_config_top_process_range check (top_process_interval_s between 5 and 60),
  constraint agent_config_inventory_range check (inventory_interval_s between 10 and 300),
  constraint agent_config_top_n_range check (top_n between 5 and 50),
  constraint agent_config_queue_bytes_positive check (queue_max_bytes > 0),
  constraint agent_config_queue_age_positive check (queue_max_age_hours > 0),
  constraint agent_config_interface_length check (char_length(network_interface_override) between 1 and 128)
);

-- A real change bumps config_version and updated_at, so the agent can detect it via heartbeat.
-- An update that changes nothing leaves both alone.
create function app.agent_config_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (to_jsonb(new) - 'config_version' - 'updated_at') is distinct from (to_jsonb(old) - 'config_version' - 'updated_at') then
    new.config_version := old.config_version + 1;
    new.updated_at := clock_timestamp();
  else
    new.config_version := old.config_version;
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

create trigger agent_config_touch
  before update on app.agent_config
  for each row execute function app.agent_config_touch();
create trigger agent_config_defaults_touch
  before update on app.agent_config_defaults
  for each row execute function app.agent_config_touch();

-- What an agent should actually use: its override, else the default. effective_version changes when
-- either the machine's override or the defaults change.
create view app.effective_agent_config
with (security_invoker = true) as
select
  m.ip_address                                                        as machine_ip,
  coalesce(c.cpu_mem_interval_s, d.cpu_mem_interval_s)                as cpu_mem_interval_s,
  coalesce(c.slow_interval_s, d.slow_interval_s)                      as slow_interval_s,
  coalesce(c.device_interval_s, d.device_interval_s)                  as device_interval_s,
  coalesce(c.batch_interval_s, d.batch_interval_s)                    as batch_interval_s,
  coalesce(c.heartbeat_interval_s, d.heartbeat_interval_s)            as heartbeat_interval_s,
  coalesce(c.top_process_interval_s, d.top_process_interval_s)        as top_process_interval_s,
  coalesce(c.inventory_interval_s, d.inventory_interval_s)            as inventory_interval_s,
  coalesce(c.top_n, d.top_n)                                          as top_n,
  coalesce(c.queue_max_bytes, d.queue_max_bytes)                      as queue_max_bytes,
  coalesce(c.queue_max_age_hours, d.queue_max_age_hours)              as queue_max_age_hours,
  c.network_interface_override                                        as network_interface_override,
  d.config_version + coalesce(c.config_version, 1) - 1                as effective_version
from app.machines as m
cross join app.agent_config_defaults as d
left join app.agent_config as c on c.machine_ip = m.ip_address;

-- The top-N used by the process snapshot rank limit (SMD-15) now follows the configuration.
create or replace function app.top_n_for(p_machine_ip inet)
returns integer
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (select c.top_n from app.agent_config as c where c.machine_ip = p_machine_ip),
    (select d.top_n from app.agent_config_defaults as d),
    20
  )::integer;
$$;

-- ---------------------------------------------------------------------------------------------
-- Reported capabilities. An unsupported metric is explicit, never a zero value (decision G).
-- ---------------------------------------------------------------------------------------------
create table app.machine_capabilities (
  machine_ip         inet primary key references app.machines (ip_address) on delete restrict,
  -- supported: an NVIDIA GPU the agent can read. unsupported: no GPU, or a vendor not supported in
  -- release 1. permission_denied: a GPU exists but the agent may not read it.
  gpu_status         text not null default 'unsupported',
  gpu_vendor         text,
  gpu_count          smallint,
  gpu_driver_version text,
  has_load_average   boolean not null default false,
  detected_at        timestamptz not null default now(),
  constraint machine_capabilities_gpu_status_valid
    check (gpu_status in ('supported', 'unsupported', 'permission_denied')),
  constraint machine_capabilities_gpu_count_nonneg check (gpu_count >= 0),
  -- NVIDIA only in release 1: only an NVIDIA GPU can be "supported".
  constraint machine_capabilities_supported_is_nvidia
    check (gpu_status <> 'supported' or (gpu_vendor = 'NVIDIA' and coalesce(gpu_count, 0) > 0))
);

comment on table app.agent_config_defaults is 'Default agent intervals and limits (one row). Floors and ceilings approved 2026-12-03.';
comment on table app.agent_config is 'Per-machine overrides of the defaults. NULL = use the default. config_version changes on every real change.';
comment on table app.machine_capabilities is 'What the agent reported it can collect. gpu_status is explicit: supported, unsupported or permission_denied.';

-- RLS is a backstop. No client policy exists yet (policies arrive with SMD-19), so anon and
-- authenticated get no access. The server credential bypasses RLS.
alter table app.agent_config_defaults enable row level security;
alter table app.agent_config enable row level security;
alter table app.machine_capabilities enable row level security;
revoke all on app.agent_config_defaults, app.agent_config, app.machine_capabilities,
  app.effective_agent_config from public, anon, authenticated;
revoke all on function app.agent_config_touch() from public, anon, authenticated;
revoke all on function app.top_n_for(inet) from public, anon, authenticated;

commit;
