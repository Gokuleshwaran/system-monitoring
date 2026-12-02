-- SMD-12 (E2-3): tests for the machine registry. Run with `pnpm exec supabase test db`.
-- pgTAP runs the file in one transaction that is rolled back, so no data is left behind.
begin;

select plan(38);

-- ---------------------------------------------------------------------------------------------
-- AC1: ip_address is the primary key; no machine_id or UUID column exists.
-- ---------------------------------------------------------------------------------------------
select has_table('app', 'machines', 'app.machines exists');
select col_is_pk('app', 'machines', 'ip_address', 'AC1: ip_address is the primary key');
select col_type_is('app', 'machines', 'ip_address', 'inet', 'AC1: ip_address is inet');
select hasnt_column('app', 'machines', 'machine_id', 'AC1: no machine_id column');
select is(
  (select count(*)::int
     from information_schema.columns
    where table_schema = 'app' and table_name = 'machines'
      and (data_type = 'uuid' or column_name like '%machine\_id%')),
  0,
  'AC1: no uuid-typed or machine_id-like column'
);

-- ---------------------------------------------------------------------------------------------
-- AC2: a second insert with the same IP fails with a unique violation.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.5', 'linux')$$,
  'a valid host IPv4 address can be inserted'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.5', 'windows')$$,
  '23505',
  null,
  'AC2: duplicate IP is a unique violation'
);

-- ---------------------------------------------------------------------------------------------
-- AC3: loopback, link-local and ranges are rejected by the check constraints.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('127.0.0.1', 'linux')$$,
  '23514', null, 'AC3: loopback 127.0.0.1 is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('127.255.255.254', 'linux')$$,
  '23514', null, 'AC3: loopback range 127.0.0.0/8 is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('169.254.1.1', 'linux')$$,
  '23514', null, 'AC3: link-local 169.254.1.1 is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.0/24', 'linux')$$,
  '23514', null, 'AC3: CIDR range 10.0.0.0/24 is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.9/24', 'linux')$$,
  '23514', null, 'AC3: host address with a /24 mask is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('0.0.0.0', 'linux')$$,
  '23514', null, 'AC3 (extra): this-host address 0.0.0.0 is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('224.0.0.1', 'linux')$$,
  '23514', null, 'AC3 (extra): multicast 224.0.0.1 is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('255.255.255.255', 'linux')$$,
  '23514', null, 'AC3 (extra): limited broadcast is rejected'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('::1', 'linux')$$,
  '23514', null, 'AC3 (extra): IPv6 is rejected (deferred)'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('::ffff:10.0.0.6', 'linux')$$,
  '23514', null, 'AC3 (extra): IPv4-mapped IPv6 is rejected'
);

-- ---------------------------------------------------------------------------------------------
-- AC4: the same IPv4 address in different spellings gives one canonical value.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.5/32', 'linux')$$,
  '23505', null, 'AC4: 10.0.0.5/32 is the same key as 10.0.0.5'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('010.000.000.005', 'linux')$$,
  '23505', null, 'AC4: leading-zero spelling 010.000.000.005 is the same key as 10.0.0.5'
);
select is(
  (select count(*)::int from app.machines where ip_address = '10.0.0.5/32'::inet),
  1,
  'AC4: exactly one row exists for the address, however it is spelled'
);
select is(
  (select host(ip_address) from app.machines where ip_address = '010.000.000.005'::inet),
  '10.0.0.5',
  'AC4: the canonical text form is 10.0.0.5'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: a new IP from the same host creates a new row; the old row is unchanged.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$update app.machines set hostname = 'host-a', os_version = '24.04', last_heartbeat_at = '2026-01-01T00:00:00Z'
     where ip_address = '10.0.0.5'$$,
  'setup: the old record holds some data'
);
create temporary table old_row on commit drop as
  select md5(m::text) as digest from app.machines as m where ip_address = '10.0.0.5';
select lives_ok(
  $$insert into app.machines (ip_address, hostname, os_family) values ('10.0.0.50', 'host-a', 'linux')$$,
  'AC5: the same host reporting a new IP inserts a new row'
);
select is(
  (select count(*)::int from app.machines where ip_address in ('10.0.0.5', '10.0.0.50')),
  2,
  'AC5: both the old and the new row exist'
);
select is(
  (select md5(m::text) from app.machines as m where ip_address = '10.0.0.5'),
  (select digest from old_row),
  'AC5: the old row is unchanged'
);

-- ---------------------------------------------------------------------------------------------
-- AC6: deleting a machine that has dependent data is blocked by the foreign key (RESTRICT).
-- No history table exists yet (E2-5 onward), so a temporary child table stands in. It uses the
-- rule every machine-scoped table must follow.
-- ---------------------------------------------------------------------------------------------
create table app.tmp_child (
  machine_ip inet not null references app.machines (ip_address) on delete restrict,
  sampled_at timestamptz not null
);
insert into app.tmp_child values ('10.0.0.5', '2026-01-01T00:00:00Z');
select throws_ok(
  $$delete from app.machines where ip_address = '10.0.0.5'$$,
  '23503', null, 'AC6: deleting a machine that has dependent rows is blocked (RESTRICT)'
);
select is(
  (select count(*)::int from app.machines where ip_address = '10.0.0.5'),
  1,
  'AC6: the machine and its dependent row are still there'
);
select throws_ok(
  $$update app.machines set ip_address = '10.0.0.77' where ip_address = '10.0.0.5'$$,
  '23503', null, 'no ON UPDATE CASCADE: changing a referenced key is blocked, never migrated'
);

-- ---------------------------------------------------------------------------------------------
-- Other constraints from the data dictionary.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.60', 'macos')$$,
  '23514', null, 'os_family must be windows or linux'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.61', null)$$,
  '23502', null, 'os_family is required'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family, cpu_logical_cores) values ('10.0.0.62', 'linux', 0)$$,
  '23514', null, 'cpu_logical_cores must be positive'
);
select throws_ok(
  $$insert into app.machines (ip_address, os_family, ram_total_bytes) values ('10.0.0.63', 'linux', 0)$$,
  '23514', null, 'ram_total_bytes must be positive'
);
select lives_ok(
  $$insert into app.machines (ip_address, os_family) values ('10.0.0.64', 'windows')$$,
  'unavailable metadata may be NULL (hostname, version, cores, RAM, is_vm)'
);

-- ---------------------------------------------------------------------------------------------
-- Derived status view (offline at 45 s, stale at 24 h; no heartbeat yet = offline).
-- ---------------------------------------------------------------------------------------------
insert into app.machines (ip_address, os_family, last_heartbeat_at) values
  ('10.1.0.1', 'linux', now()),
  ('10.1.0.2', 'linux', now() - interval '44 seconds'),
  ('10.1.0.3', 'linux', now() - interval '45 seconds'),
  ('10.1.0.4', 'linux', now() - interval '23 hours'),
  ('10.1.0.5', 'linux', now() - interval '24 hours'),
  ('10.1.0.6', 'linux', null);
select results_eq(
  $$select status from app.machine_status where host(ip_address) like '10.1.0.%' order by ip_address$$,
  $$values ('online'), ('online'), ('offline'), ('offline'), ('stale'), ('offline')$$,
  'machine_status: online <45 s, offline 45 s to <24 h or no heartbeat, stale from 24 h'
);

-- ---------------------------------------------------------------------------------------------
-- Access: RLS on, and no client role can reach the data.
-- ---------------------------------------------------------------------------------------------
select is(
  (select relrowsecurity from pg_class where oid = 'app.machines'::regclass),
  true,
  'row level security is enabled on app.machines'
);
select ok(
  not has_schema_privilege('anon', 'app', 'usage')
    and not has_schema_privilege('authenticated', 'app', 'usage'),
  'anon and authenticated have no usage on schema app'
);
select ok(
  not has_table_privilege('anon', 'app.machines', 'select')
    and not has_table_privilege('authenticated', 'app.machines', 'select'),
  'anon and authenticated cannot select from app.machines'
);
select ok(
  not has_table_privilege('anon', 'app.machine_status', 'select')
    and not has_table_privilege('authenticated', 'app.machine_status', 'select'),
  'anon and authenticated cannot select from app.machine_status'
);

select * from finish();
rollback;
