-- SMD-12 (E2-3): machine registry.
-- The machine's IP address is the primary key and the machine identity (CLAUDE.md section 4).
-- There is no machine_id and no UUID machine key. Every later machine-scoped table references
-- app.machines(ip_address) with ON DELETE RESTRICT and no ON UPDATE CASCADE.
begin;

-- App tables live in a dedicated schema that PostgREST does not expose (supabase/config.jsonc
-- exposes only public and graphql_public). Express reaches it with the server-only credential.
create schema if not exists app;
revoke all on schema app from public, anon, authenticated;

create table app.machines (
  -- inet stores one canonical value, so '10.0.0.5' and '10.0.0.5/32' are the same key.
  ip_address        inet primary key,
  -- Display metadata only. Never a key. NULL = unavailable (the collector could not read it).
  hostname          text,
  os_family         text not null,
  os_version        text,
  arch              text,
  cpu_model         text,
  cpu_logical_cores smallint,
  ram_total_bytes   bigint,
  is_vm             boolean,                                    -- NULL = unknown
  first_seen_at     timestamptz not null default now(),         -- UTC
  last_heartbeat_at timestamptz,                                -- UTC; NULL = no heartbeat yet

  -- A single host IPv4 address: no IPv6 (deferred), no network range, and no address that cannot
  -- identify one host (this host, loopback, link-local, multicast, reserved, limited broadcast).
  constraint machines_ip_is_ipv4_host check (
    family(ip_address) = 4
    and masklen(ip_address) = 32
  ),
  constraint machines_ip_is_usable_host check (
    not (ip_address <<= inet '0.0.0.0/8')
    and not (ip_address <<= inet '127.0.0.0/8')
    and not (ip_address <<= inet '169.254.0.0/16')
    and not (ip_address <<= inet '224.0.0.0/4')
    and ip_address <> inet '255.255.255.255'
  ),
  constraint machines_os_family_valid check (os_family in ('windows', 'linux')),
  constraint machines_cpu_logical_cores_positive check (cpu_logical_cores > 0),
  constraint machines_ram_total_bytes_positive check (ram_total_bytes > 0)
);

comment on table app.machines is
  'Monitored machines. ip_address (inet) is the primary key and the machine identity; no machine_id exists.';
comment on column app.machines.ip_address is
  'Canonical single-host IPv4 address. A new IP means a new row; the old row and its history are kept.';

-- RLS is a backstop. No client policy exists yet (read policies arrive with SMD-19), so the anon
-- and authenticated roles get no access. The server credential bypasses RLS.
alter table app.machines enable row level security;
revoke all on app.machines from public, anon, authenticated;

-- Machine status is derived, never stored (approved 2026-12-02):
--   online  : heartbeat less than 45 s ago (three missed 15 s heartbeats = offline, decision J)
--   offline : no heartbeat for 45 s or more, or no heartbeat yet
--   stale   : no heartbeat for 24 hours or more
create view app.machine_status
with (security_invoker = true) as
select
  m.ip_address,
  m.last_heartbeat_at,
  case
    when m.last_heartbeat_at is null then 'offline'
    when now() - m.last_heartbeat_at >= interval '24 hours' then 'stale'
    when now() - m.last_heartbeat_at >= interval '45 seconds' then 'offline'
    else 'online'
  end as status
from app.machines as m;

revoke all on app.machine_status from public, anon, authenticated;

commit;
