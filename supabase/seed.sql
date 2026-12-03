
-- Local development seed data (SMD-10, E2-1).
-- Runs ONLY on `supabase db reset` against the local database. Never run it against dev or prod.
-- Keep it idempotent, and free of secrets and of real machine data.

-- SMD-12 (E2-3): fictional machines on private addresses. The last row shows that a host which
-- changed IP gets a new row while the old row stays (IP is the key; no history is migrated).
insert into app.machines
  (ip_address, hostname, os_family, os_version, arch, cpu_model, cpu_logical_cores, ram_total_bytes, is_vm, last_heartbeat_at)
values
  ('10.0.0.11', 'dev-linux-01',   'linux',   'Ubuntu 24.04', 'x86_64', 'Example CPU 8-core',  8, 17179869184, true,  now()),
  ('10.0.0.12', 'dev-windows-01', 'windows', '11 23H2',      'x86_64', 'Example CPU 16-core', 16, 34359738368, false, now() - interval '5 minutes'),
  ('10.0.0.13', null,             'linux',   null,           null,     null,                  null, null,        null,  null),
  ('10.0.0.21', 'dev-linux-02',   'linux',   'Debian 12',    'aarch64', 'Example ARM 4-core', 4,  8589934592,  true,  now() - interval '2 days'),
  ('10.0.0.22', 'dev-linux-02',   'linux',   'Debian 12',    'aarch64', 'Example ARM 4-core', 4,  8589934592,  true,  now())
on conflict (ip_address) do nothing;

-- SMD-13 (E2-4): fictional dashboard users, agents and enrollment tokens. Every hash below is a dummy
-- string, not derived from any real token or credential.
insert into auth.users (id, email) values
  ('a0000000-0000-0000-0000-000000000001', 'admin@example.test'),
  ('a0000000-0000-0000-0000-000000000002', 'viewer@example.test')
on conflict (id) do nothing;

insert into app.profiles (user_id, role, display_name) values
  ('a0000000-0000-0000-0000-000000000001', 'admin',  'Example Admin'),
  ('a0000000-0000-0000-0000-000000000002', 'viewer', 'Example Viewer')
on conflict (user_id) do nothing;

insert into app.agents (agent_id, credential_hash, agent_version) values
  ('b0000000-0000-0000-0000-000000000001', 'seed-dummy-credential-hash-1', '0.0.0-seed'),
  ('b0000000-0000-0000-0000-000000000002', 'seed-dummy-credential-hash-2', '0.0.0-seed')
on conflict (agent_id) do nothing;

-- Agent 1 is on 10.0.0.11. Agent 2 enrolled on 10.0.0.21, then the host moved to 10.0.0.22: the old
-- association is closed and kept, and a new one is opened (a new machine row exists for each IP).
insert into app.agent_ip_history (agent_id, machine_ip, assigned_at, ended_at, reason)
select v.agent_id, v.machine_ip::inet, v.assigned_at, v.ended_at, v.reason
from (values
  ('b0000000-0000-0000-0000-000000000001'::uuid, '10.0.0.11', now() - interval '3 days', null::timestamptz, 'enrollment'),
  ('b0000000-0000-0000-0000-000000000002'::uuid, '10.0.0.21', now() - interval '3 days', now() - interval '2 days', 'enrollment'),
  ('b0000000-0000-0000-0000-000000000002'::uuid, '10.0.0.22', now() - interval '2 days', null::timestamptz, 'ip_change')
) as v (agent_id, machine_ip, assigned_at, ended_at, reason)
where not exists (
  select 1 from app.agent_ip_history h
  where h.agent_id = v.agent_id and h.machine_ip = v.machine_ip::inet and h.assigned_at = v.assigned_at
);

insert into app.enrollment_tokens (id, token_hash, created_by, created_at, expires_at, used_at, used_by_agent_id, label) values
  ('c0000000-0000-0000-0000-000000000001', 'seed-dummy-token-hash-valid',   'a0000000-0000-0000-0000-000000000001',
     now() - interval '1 hour', now() + interval '23 hours', null, null, 'unused, still valid'),
  ('c0000000-0000-0000-0000-000000000002', 'seed-dummy-token-hash-used',    'a0000000-0000-0000-0000-000000000001',
     now() - interval '3 days', now() - interval '2 days', now() - interval '3 days' + interval '5 minutes',
     'b0000000-0000-0000-0000-000000000001', 'already used'),
  ('c0000000-0000-0000-0000-000000000003', 'seed-dummy-token-hash-expired', 'a0000000-0000-0000-0000-000000000001',
     now() - interval '2 days', now() - interval '1 day', null, null, 'expired, never used')
on conflict (id) do nothing;

-- SMD-14 (E2-5): fictional metric samples for machine 10.0.0.11 (a GPU-less Linux host, so GPU
-- columns stay NULL). Partitions are created for yesterday through three days ahead; the scheduled
-- maintenance job (SMD-20) keeps creating them in a running system.
select app.create_daily_partitions(t, (now() at time zone 'UTC')::date - 1, (now() at time zone 'UTC')::date + 3)
from unnest(array['metric_samples_fast', 'metric_samples_slow', 'metric_device_samples']) as t;

insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct, cpu_user_pct, cpu_system_pct, load_avg_1, mem_used_bytes, mem_used_pct, swap_used_bytes)
select '10.0.0.11', now() - make_interval(secs => g * 2),
       20 + (g % 7) * 3, 14 + (g % 7) * 2, 6 + (g % 7), 0.4 + (g % 5) / 10.0,
       6000000000 + g * 1000000, 35 + (g % 4), 0
from generate_series(0, 29) as g
on conflict (machine_ip, sampled_at) do nothing;

insert into app.metric_samples_slow (machine_ip, sampled_at, disk_read_bps, disk_write_bps, disk_used_pct_max, net_rx_bps, net_tx_bps)
select '10.0.0.11', now() - make_interval(secs => g * 5),
       100000 + g * 1000, 50000 + g * 500, 52.5, 20000 + g * 100, 8000 + g * 50
from generate_series(0, 11) as g
on conflict (machine_ip, sampled_at) do nothing;

insert into app.metric_device_samples (machine_ip, sampled_at, kind, device, used_bytes, total_bytes, read_bps, write_bps, rx_bps, tx_bps)
values
  ('10.0.0.11', date_trunc('second', now()), 'disk', '/',    52428800000, 107374182400, 100000, 50000, null, null),
  ('10.0.0.11', date_trunc('second', now()), 'nic',  'eth0', null, null, null, null, 20000, 8000)
on conflict (machine_ip, sampled_at, kind, device) do nothing;

insert into app.ingest_batches (batch_id, agent_id, machine_ip, first_sample_at, last_sample_at, sample_count, process_snapshot_count)
values ('d0000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', '10.0.0.11',
        now() - interval '58 seconds', now(), 30, 0)
on conflict (batch_id) do nothing;
