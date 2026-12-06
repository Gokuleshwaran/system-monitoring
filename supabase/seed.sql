
-- Local development seed data (SMD-10, E2-1).
-- Runs ONLY on `supabase db reset` against the local database. Never run it against dev or prod.
-- Keep it idempotent, and free of secrets and of real machine data.

-- Ids below are RFC 4122 version 4 shaped (the API contracts validate `uuid` strictly).
-- SMD-79 (E7-3): a known password for the API's database role, for LOCAL development and CI only. This file never
-- runs on dev or prod (`db push` skips it), where an administrator sets a generated password instead.
alter role smd_api password 'smd_api_dev_only';
alter role smd_worker password 'smd_worker_dev_only';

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
  ('a0000000-0000-4000-8000-000000000001', 'admin@example.test'),
  ('a0000000-0000-4000-8000-000000000002', 'viewer@example.test')
on conflict (id) do nothing;

insert into app.profiles (user_id, role, display_name) values
  ('a0000000-0000-4000-8000-000000000001', 'admin',  'Example Admin'),
  ('a0000000-0000-4000-8000-000000000002', 'viewer', 'Example Viewer')
on conflict (user_id) do nothing;

insert into app.agents (agent_id, credential_hash, agent_version, bound_cidr) values
  ('b0000000-0000-4000-8000-000000000001', 'seed-dummy-credential-hash-1', '0.0.0-seed', '10.0.0.0/24'),
  ('b0000000-0000-4000-8000-000000000002', 'seed-dummy-credential-hash-2', '0.0.0-seed', '10.0.0.0/24')
on conflict (agent_id) do nothing;

-- Agent 1 is on 10.0.0.11. Agent 2 enrolled on 10.0.0.21, then the host moved to 10.0.0.22: the old
-- association is closed and kept, and a new one is opened (a new machine row exists for each IP).
insert into app.agent_ip_history (agent_id, machine_ip, assigned_at, ended_at, reason)
select v.agent_id, v.machine_ip::inet, v.assigned_at, v.ended_at, v.reason
from (values
  ('b0000000-0000-4000-8000-000000000001'::uuid, '10.0.0.11', now() - interval '3 days', null::timestamptz, 'enrollment'),
  ('b0000000-0000-4000-8000-000000000002'::uuid, '10.0.0.21', now() - interval '3 days', now() - interval '2 days', 'enrollment'),
  ('b0000000-0000-4000-8000-000000000002'::uuid, '10.0.0.22', now() - interval '2 days', null::timestamptz, 'ip_change')
) as v (agent_id, machine_ip, assigned_at, ended_at, reason)
where not exists (
  select 1 from app.agent_ip_history h
  where h.agent_id = v.agent_id and h.machine_ip = v.machine_ip::inet and h.assigned_at = v.assigned_at
);

insert into app.enrollment_tokens (id, token_hash, created_by, created_at, expires_at, used_at, used_by_agent_id, label, bound_cidr) values
  ('c0000000-0000-4000-8000-000000000001', 'seed-dummy-token-hash-valid',   'a0000000-0000-4000-8000-000000000001',
     now() - interval '1 hour', now() + interval '23 hours', null, null, 'unused, still valid', '10.0.0.0/24'),
  ('c0000000-0000-4000-8000-000000000002', 'seed-dummy-token-hash-used',    'a0000000-0000-4000-8000-000000000001',
     now() - interval '3 days', now() - interval '2 days', now() - interval '3 days' + interval '5 minutes',
     'b0000000-0000-4000-8000-000000000001', 'already used', '10.0.0.0/24'),
  ('c0000000-0000-4000-8000-000000000003', 'seed-dummy-token-hash-expired', 'a0000000-0000-4000-8000-000000000001',
     now() - interval '2 days', now() - interval '1 day', null, null, 'expired, never used', '10.0.0.0/24')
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
values ('d0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', '10.0.0.11',
        now() - interval '58 seconds', now(), 30, 0)
on conflict (batch_id) do nothing;

-- SMD-15 (E2-6): fictional process data for 10.0.0.11. Names only; never a command line.
select app.create_daily_partitions(t, (now() at time zone 'UTC')::date - 1, (now() at time zone 'UTC')::date + 3)
from unnest(array['process_top_snapshots', 'process_inventory_history']) as t;

insert into app.process_top_snapshots (machine_ip, sampled_at, pid, name, cpu_pct, mem_bytes, cpu_rank, mem_rank)
select '10.0.0.11', date_trunc('second', now()) - make_interval(secs => s * 5), p.pid, p.name, p.cpu_pct, p.mem_bytes, p.cpu_rank, p.mem_rank
from generate_series(0, 2) as s,
     (values (1201, 'node',     38.2, 912000000::bigint, 1, 2),
             (880,  'postgres', 12.4, 1450000000::bigint, 2, 1),
             (77,   'sshd',      0.3,   9000000::bigint,  3, null::int)) as p (pid, name, cpu_pct, mem_bytes, cpu_rank, mem_rank)
on conflict (machine_ip, sampled_at, pid) do nothing;

insert into app.process_inventory_current (machine_ip, captured_at, process_count, processes)
values ('10.0.0.11', date_trunc('second', now()), 3,
        '[{"pid":1201,"name":"node","cpu_pct":38.2,"mem_bytes":912000000,"started_at":"2026-12-01T08:00:00Z"},
          {"pid":880,"name":"postgres","cpu_pct":12.4,"mem_bytes":1450000000,"started_at":"2026-12-01T07:59:00Z"},
          {"pid":77,"name":"sshd","cpu_pct":0.3,"mem_bytes":9000000,"started_at":"2026-12-01T07:58:00Z"}]'::jsonb)
on conflict (machine_ip) do nothing;

insert into app.process_inventory_history (machine_ip, captured_at, process_count, processes)
select machine_ip, captured_at, process_count, processes from app.process_inventory_current where machine_ip = '10.0.0.11'
on conflict (machine_ip, captured_at) do nothing;

-- SMD-16 (E2-7): one machine with overrides and capabilities. Machines with no config row use the defaults.
insert into app.agent_config (machine_ip, cpu_mem_interval_s, top_n, network_interface_override)
values ('10.0.0.11', 5, 10, 'eth0')
on conflict (machine_ip) do nothing;

insert into app.machine_capabilities (machine_ip, gpu_status, gpu_vendor, gpu_count, has_load_average) values
  ('10.0.0.11', 'unsupported', null,     null, true),
  ('10.0.0.12', 'supported',   'NVIDIA', 1,    false),
  ('10.0.0.21', 'unsupported', 'AMD',    1,    true)
on conflict (machine_ip) do nothing;

-- SMD-17 (E2-8): fictional alerts and a recommendation. (The alert rules themselves are seeded by the
-- migration, because every environment needs them.)
insert into app.alerts (id, machine_ip, rule_key, severity, status, opened_at, acknowledged_at, acknowledged_by, cleared_at, cooldown_until, evidence)
overriding system value
values
  (1, '10.0.0.12', 'cpu_high',  'critical',     'acknowledged', now() - interval '20 minutes', now() - interval '10 minutes',
      'a0000000-0000-4000-8000-000000000001', null, null,
      '{"metric": "cpu_pct", "avg_5m": 96.4, "threshold": 95}'),
  (2, '10.0.0.11', 'disk_high', 'warning',      'cleared',      now() - interval '2 days', null, null,
      now() - interval '1 day', now() - interval '1 day' + interval '15 minutes',
      '{"metric": "disk_used_pct_max", "value": 87.1, "threshold": 85}'),
  (3, '10.0.0.21', 'offline',   'critical',     'open',         now() - interval '2 days', null, null, null, null,
      '{"metric": "heartbeat_age_s", "value": 172800, "threshold": 45}')
on conflict (id) do nothing;
select setval(pg_get_serial_sequence('app.alerts', 'id'), greatest((select max(id) from app.alerts), 1));

insert into app.recommendations (machine_ip, alert_id, rule_key, title, detail, evidence)
select '10.0.0.12', 1, 'cpu_high', 'Investigate sustained CPU use',
       'CPU stayed above 95 % for 5 minutes. Check the top processes for this machine.',
       '{"metric": "cpu_pct", "avg_5m": 96.4, "threshold": 95}'::jsonb
where not exists (select 1 from app.recommendations where alert_id = 1);

-- SMD-18 (E2-9): fictional audit events matching the seeded agents and machines. Written through the
-- same function the API uses. Skipped when the log already has rows, because the log is append-only.
select app.write_audit_event('user',   'token.issued',       p_actor_user_id  => 'a0000000-0000-4000-8000-000000000001',
                             p_request_id => 'seed-req-1', p_details => '{"label": "unused, still valid"}')
where not exists (select 1 from app.audit_log);
select app.write_audit_event('agent',  'agent.enrolled',     p_actor_agent_id => 'b0000000-0000-4000-8000-000000000001',
                             p_machine_ip => '10.0.0.11', p_request_id => 'seed-req-2')
where not exists (select 1 from app.audit_log where request_id = 'seed-req-2');
select app.write_audit_event('agent',  'agent.reassociated', p_actor_agent_id => 'b0000000-0000-4000-8000-000000000002',
                             p_machine_ip => '10.0.0.22', p_request_id => 'seed-req-3',
                             p_details => '{"old_ip": "10.0.0.21", "new_ip": "10.0.0.22"}')
where not exists (select 1 from app.audit_log where request_id = 'seed-req-3');
