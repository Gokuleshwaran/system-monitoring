-- SMD-83 (E7-7): app.ingest_top_snapshots and app.ingest_process_inventory. Rolled back.
begin;

select plan(32);

insert into app.machines (ip_address, os_family) values ('10.73.0.1', 'linux'), ('10.73.0.2', 'linux'), ('10.73.0.3', 'linux');
insert into app.agents (agent_id, credential_hash, bound_cidr, status, revoked_at) values
  ('00000000-0000-0000-0000-00000000ea01', repeat('1', 64), '10.73.0.0/24', 'active', null),
  ('00000000-0000-0000-0000-00000000ea02', repeat('2', 64), '10.73.0.0/24', 'active', null),
  ('00000000-0000-0000-0000-00000000ea03', repeat('3', 64), '10.73.0.0/24', 'revoked', now());
insert into app.agent_ip_history (agent_id, machine_ip, assigned_at, ended_at, reason) values
  ('00000000-0000-0000-0000-00000000ea01', '10.73.0.2', now() - interval '10 hours', now() - interval '1 hour', 'enrollment'),
  ('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', now() - interval '1 hour', null, 'ip_change'),
  ('00000000-0000-0000-0000-00000000ea02', '10.73.0.3', now() - interval '10 hours', null, 'enrollment');

create function pg_temp.entries(p_from integer, p_to integer) returns jsonb language sql as $$
  select coalesce(jsonb_agg(jsonb_build_object('pid', n, 'name', 'p' || n, 'cpu_pct', 1.5, 'mem_bytes', n * 10)), '[]')
    from generate_series(p_from, p_to) n
$$;
create function pg_temp.snap(p_at timestamptz, p_cpu jsonb, p_mem jsonb) returns jsonb language sql as $$
  select jsonb_build_object('sample_time', p_at, 'by_cpu', p_cpu, 'by_memory', p_mem)
$$;

-- A4 ------------------------------------------------------------------------------------------------------------
create temp table t1 on commit drop as
  select app.ingest_top_snapshots(
    '00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, '00000000-0000-0000-0000-0000000000c1',
    jsonb_build_array(
      pg_temp.snap(now() - interval '10 minutes', pg_temp.entries(1, 3), pg_temp.entries(2, 4)),
      pg_temp.snap(now() - interval '9 minutes', pg_temp.entries(1, 2), '[]'))) as j;
select is((select j ->> 'outcome' from t1), 'ok', 'top snapshots of the current IP are accepted');
select is((select j ->> 'accepted' from t1), '2', 'two snapshots stored');
select is((select j ->> 'duplicate_samples' from t1), '0', 'no duplicates');
select is((select count(*)::int from app.process_top_snapshots where machine_ip = '10.73.0.1'), 6, 'a process in both lists is one row (pids 1 to 4 and then 1 and 2 again)');
select is((select cpu_rank::int || '/' || mem_rank::int from app.process_top_snapshots where machine_ip = '10.73.0.1' and pid = 2 and mem_rank is not null),
  '2/1', 'it carries both ranks (rank = position + 1)');
select is((select cpu_rank is null from app.process_top_snapshots where machine_ip = '10.73.0.1' and pid = 4), true, 'a process only in the memory list has no CPU rank');
select is((select process_snapshot_count from app.ingest_batches where batch_id = '00000000-0000-0000-0000-0000000000c1'), 2, 'the ledger counts the snapshots');
select is((select kind from app.ingest_batches where batch_id = '00000000-0000-0000-0000-0000000000c1'), 'top', 'and the endpoint');

create temp table t2 on commit drop as
  select app.ingest_top_snapshots(
    '00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, '00000000-0000-0000-0000-0000000000c1',
    jsonb_build_array(pg_temp.snap(now(), pg_temp.entries(1, 1), '[]'))) as j;
select is((select j ->> 'already_accepted' from t2), 'true', 'a replayed batch_id is recognized');
select is((select j ->> 'accepted' from t2), '2', 'and answered with the first counts');
select is((select count(*)::int from app.process_top_snapshots where machine_ip = '10.73.0.1'), 6, 'a replay stores nothing');

create temp table t3 on commit drop as
  select app.ingest_top_snapshots(
    '00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, '00000000-0000-0000-0000-0000000000c2',
    jsonb_build_array(
      pg_temp.snap(now() - interval '9 minutes', pg_temp.entries(5, 6), '[]'),
      pg_temp.snap(now() - interval '8 minutes', pg_temp.entries(1, 1), '[]'))) as j;
select is((select j ->> 'accepted' from t3), '1', 'a snapshot time that already has rows is skipped');
select is((select j ->> 'duplicate_samples' from t3), '1', 'and counted as a duplicate');
select is((select count(*)::int from app.process_top_snapshots where machine_ip = '10.73.0.1' and pid in (5, 6)), 0, 'its processes are not added to the old snapshot');

select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, gen_random_uuid(),
  jsonb_build_array(pg_temp.snap(now() - interval '5 minutes', pg_temp.entries(1, 21), '[]'))) ->> 'outcome'),
  'top_n_exceeded', 'a ranked list longer than the machine''s top-N is refused');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, gen_random_uuid(),
  jsonb_build_array(pg_temp.snap(now() - interval '5 minutes', pg_temp.entries(1, 20), '[]'))) ->> 'outcome'),
  'ok', 'a list of exactly top-N is accepted');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea03', '10.73.0.3', null, gen_random_uuid(),
  jsonb_build_array(pg_temp.snap(now(), pg_temp.entries(1, 1), '[]'))) ->> 'outcome'), 'revoked', 'a revoked agent is refused');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea01', '10.73.0.3', null, gen_random_uuid(),
  jsonb_build_array(pg_temp.snap(now(), pg_temp.entries(1, 1), '[]'))) ->> 'outcome'), 'ip_mismatch', 'a reported IP that is not the current one is a mismatch');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', '10.73.0.3', gen_random_uuid(),
  jsonb_build_array(pg_temp.snap(now(), pg_temp.entries(1, 1), '[]'))) ->> 'outcome'), 'collected_ip_not_held', 'snapshots cannot be filed under another agent''s IP');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', '10.73.0.2', gen_random_uuid(),
  jsonb_build_array(pg_temp.snap(now() - interval '3 hours', pg_temp.entries(1, 1), '[]'))) ->> 'outcome'), 'ok', 'snapshots taken under an older IP the agent held are accepted');
select is((select count(*)::int from app.process_top_snapshots where machine_ip = '10.73.0.2'), 1, 'and filed under it');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea02', '10.73.0.3', null, '00000000-0000-0000-0000-0000000000c1',
  jsonb_build_array(pg_temp.snap(now(), pg_temp.entries(1, 1), '[]'))) ->> 'outcome'), 'batch_conflict', 'a batch_id of another agent is a conflict');
select is((select app.ingest_top_snapshots('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, '00000000-0000-0000-0000-0000000000c9',
  jsonb_build_array(pg_temp.snap(now(), pg_temp.entries(1, 1), '[]'), pg_temp.snap(now() - interval '20 days', pg_temp.entries(1, 1), '[]'))) ->> 'outcome'),
  'partition_missing', 'a snapshot with no partition refuses the whole request');
select is((select count(*)::int from app.ingest_batches where batch_id = '00000000-0000-0000-0000-0000000000c9'), 0, 'and leaves no ledger row');

-- A5 ------------------------------------------------------------------------------------------------------------
create temp table i1 on commit drop as
  select app.ingest_process_inventory(
    '00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, '00000000-0000-0000-0000-0000000000d1',
    now() - interval '10 minutes', pg_temp.entries(1, 3)) as j;
select is((select j ->> 'process_count' from i1), '3', 'an inventory is accepted and its size reported');
select is((select process_count from app.process_inventory_current where machine_ip = '10.73.0.1'), 3, 'it becomes the current inventory');
select is((select count(*)::int from app.process_inventory_history where machine_ip = '10.73.0.1'), 1, 'and is added to the history');

select app.ingest_process_inventory('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, gen_random_uuid(), now() - interval '5 minutes', pg_temp.entries(1, 5));
select is((select process_count from app.process_inventory_current where machine_ip = '10.73.0.1'), 5, 'a newer inventory replaces the current one');
select app.ingest_process_inventory('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, gen_random_uuid(), now() - interval '7 minutes', pg_temp.entries(1, 9));
select is((select process_count from app.process_inventory_current where machine_ip = '10.73.0.1'), 5, 'an older one does not, but is still kept in the history');
select is((select count(*)::int from app.process_inventory_history where machine_ip = '10.73.0.1'), 3, 'three inventories in the history');

select is((select app.ingest_process_inventory('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', null, '00000000-0000-0000-0000-0000000000d1', now(), pg_temp.entries(1, 1)) ->> 'already_accepted'),
  'true', 'a replayed inventory is recognized and changes nothing');
select is((select app.ingest_process_inventory('00000000-0000-0000-0000-00000000ea01', '10.73.0.1', '10.73.0.2', gen_random_uuid(), now() - interval '30 minutes', pg_temp.entries(1, 1)) ->> 'outcome'),
  'collected_ip_not_held', 'an inventory captured after the agent left an IP is not filed under it');

select * from finish();
rollback;
