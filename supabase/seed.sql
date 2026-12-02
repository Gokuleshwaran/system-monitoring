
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
