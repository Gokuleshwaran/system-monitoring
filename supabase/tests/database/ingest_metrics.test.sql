-- SMD-82 (E7-6): app.ingest_metrics_batch. Rolled back.
begin;

select plan(29);

insert into app.machines (ip_address, os_family) values ('10.72.0.1', 'linux'), ('10.72.0.2', 'linux'), ('10.72.0.3', 'linux');
insert into app.agents (agent_id, credential_hash, bound_cidr, status, revoked_at) values
  ('00000000-0000-0000-0000-00000000da01', repeat('1', 64), '10.72.0.0/24', 'active', null),
  ('00000000-0000-0000-0000-00000000da02', repeat('2', 64), '10.72.0.0/24', 'active', null),
  ('00000000-0000-0000-0000-00000000da03', repeat('3', 64), '10.72.0.0/24', 'revoked', now());
-- Agent 1 held 10.72.0.2 until an hour ago and holds 10.72.0.1 since then. Agent 2 holds 10.72.0.3. Agent 3 is revoked.
insert into app.agent_ip_history (agent_id, machine_ip, assigned_at, ended_at, reason) values
  ('00000000-0000-0000-0000-00000000da01', '10.72.0.2', now() - interval '10 hours', now() - interval '1 hour', 'enrollment'),
  ('00000000-0000-0000-0000-00000000da01', '10.72.0.1', now() - interval '1 hour', null, 'ip_change'),
  ('00000000-0000-0000-0000-00000000da02', '10.72.0.3', now() - interval '10 hours', null, 'enrollment');

create function pg_temp.fast(p_at timestamptz, p_cpu real) returns jsonb language sql as $$
  select jsonb_build_array(jsonb_build_object('sample_time', p_at, 'cpu_pct', p_cpu, 'mem_used_bytes', 100, 'mem_used_pct', 50))
$$;

-- A normal batch -----------------------------------------------------------------------------------------------
create temp table r1 on commit drop as
  select app.ingest_metrics_batch(
    '00000000-0000-0000-0000-00000000da01', '10.72.0.1', null, '00000000-0000-0000-0000-0000000000b1',
    jsonb_build_array(
      jsonb_build_object('sample_time', now() - interval '10 minutes', 'cpu_pct', 10, 'mem_used_bytes', 100, 'mem_used_pct', 25.5),
      jsonb_build_object('sample_time', now() - interval '9 minutes', 'cpu_pct', null)),
    jsonb_build_array(jsonb_build_object('sample_time', now() - interval '10 minutes', 'net_rx_bps', 5, 'gpu_util_pct', null)),
    jsonb_build_array(
      jsonb_build_object('sample_time', now() - interval '10 minutes', 'kind', 'disk', 'device', '/', 'used_bytes', 5, 'total_bytes', 10),
      jsonb_build_object('sample_time', now() - interval '10 minutes', 'kind', 'nic', 'device', 'eth0', 'rx_bps', 7))
  ) as j;
select is((select j ->> 'outcome' from r1), 'ok', 'a batch of the current IP is accepted');
select is((select j ->> 'already_accepted' from r1), 'false', 'and is new');
select is((select j #>> '{accepted,fast}' from r1), '2', 'two fast samples stored');
select is((select j #>> '{accepted,slow}' from r1), '1', 'one slow sample stored');
select is((select j #>> '{accepted,devices}' from r1), '2', 'two device samples stored');
select is((select j ->> 'duplicate_samples' from r1), '0', 'no duplicates');
select is((select count(*)::int from app.metric_samples_fast where machine_ip = '10.72.0.1'), 2, 'the rows are under the machine IP');
select is((select mem_used_pct from app.metric_samples_fast where machine_ip = '10.72.0.1' and cpu_pct = 10), 25.5::real, 'the derived memory percentage is stored');
select is((select cpu_pct from app.metric_samples_fast where machine_ip = '10.72.0.1' and cpu_pct is null limit 1), null::real, 'an unavailable value is stored as null, not zero');
select is((select sample_count from app.ingest_batches where batch_id = '00000000-0000-0000-0000-0000000000b1'), 5, 'the ledger counts the samples');
select ok((select first_sample_at < last_sample_at from app.ingest_batches where batch_id = '00000000-0000-0000-0000-0000000000b1'), 'and records the sample range');

-- Replay: same answer, nothing new ------------------------------------------------------------------------------
create temp table r2 on commit drop as
  select app.ingest_metrics_batch(
    '00000000-0000-0000-0000-00000000da01', '10.72.0.1', null, '00000000-0000-0000-0000-0000000000b1',
    pg_temp.fast(now(), 99), '[]', '[]') as j;
select is((select j ->> 'already_accepted' from r2), 'true', 'the same batch_id is recognized');
select is((select j #>> '{accepted,fast}' from r2), '2', 'and answered with the counts of the first time');
select is((select count(*)::int from app.metric_samples_fast where machine_ip = '10.72.0.1'), 2, 'a replay stores nothing');

-- Duplicate samples in a new batch ------------------------------------------------------------------------------
create temp table r3 on commit drop as
  select app.ingest_metrics_batch(
    '00000000-0000-0000-0000-00000000da01', '10.72.0.1', null, '00000000-0000-0000-0000-0000000000b2',
    jsonb_build_array(
      jsonb_build_object('sample_time', now() - interval '10 minutes', 'cpu_pct', 77),
      jsonb_build_object('sample_time', now() - interval '8 minutes', 'cpu_pct', 11),
      jsonb_build_object('sample_time', now() - interval '8 minutes', 'cpu_pct', 12)),
    '[]', '[]') as j;
select is((select j #>> '{accepted,fast}' from r3), '1', 'only the new sample is stored');
select is((select j ->> 'duplicate_samples' from r3), '2', 'a sample that exists, and one repeated in the batch, are counted as duplicates');
select is((select cpu_pct from app.metric_samples_fast where machine_ip = '10.72.0.1' and sampled_at = (select max(sampled_at) from app.metric_samples_fast where cpu_pct is not null and machine_ip = '10.72.0.1')), 11::real, 'the first of two samples with one time wins');

-- Refusals ------------------------------------------------------------------------------------------------------
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da03', '10.72.0.3', null, gen_random_uuid(), pg_temp.fast(now(), 1), '[]', '[]') ->> 'outcome'),
  'revoked', 'a revoked agent is refused');
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da01', '10.72.0.3', null, gen_random_uuid(), pg_temp.fast(now(), 1), '[]', '[]') ->> 'outcome'),
  'ip_mismatch', 'a reported IP that is not the agent''s current one is a mismatch');
select is((select count(*)::int from app.metric_samples_fast where machine_ip = '10.72.0.3'), 0, 'and nothing is written for it');
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da01', '10.72.0.1', '10.72.0.3', gen_random_uuid(), pg_temp.fast(now(), 1), '[]', '[]') ->> 'outcome'),
  'collected_ip_not_held', 'samples cannot be filed under an IP another agent holds');
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da02', '10.72.0.3', '10.72.0.2', gen_random_uuid(), pg_temp.fast(now() - interval '3 hours', 1), '[]', '[]') ->> 'outcome'),
  'collected_ip_not_held', 'nor under an IP that agent never held');
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da02', '10.72.0.3', null, '00000000-0000-0000-0000-0000000000b1', pg_temp.fast(now(), 1), '[]', '[]') ->> 'outcome'),
  'batch_conflict', 'a batch_id that belongs to another agent is a conflict');

-- A batch collected under an older IP -----------------------------------------------------------------------------
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da01', '10.72.0.1', '10.72.0.2', gen_random_uuid(), pg_temp.fast(now() - interval '3 hours', 1), '[]', '[]') ->> 'outcome'),
  'ok', 'a batch taken while the agent held the old IP is accepted');
select is((select count(*)::int from app.metric_samples_fast where machine_ip = '10.72.0.2'), 1, 'and filed under the old IP');
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da01', '10.72.0.1', '10.72.0.2', gen_random_uuid(), pg_temp.fast(now() - interval '30 minutes', 1), '[]', '[]') ->> 'outcome'),
  'collected_ip_not_held', 'but not one whose samples are after the agent left it');
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da01', '10.72.0.1', '10.72.0.2', gen_random_uuid(),
  jsonb_build_array(jsonb_build_object('sample_time', now() - interval '62 minutes', 'cpu_pct', 3)), '[]', '[]') ->> 'outcome'),
  'ok', 'a sample within the five-minute skew window of the change is accepted');

-- All or nothing -------------------------------------------------------------------------------------------------
select is((select app.ingest_metrics_batch('00000000-0000-0000-0000-00000000da01', '10.72.0.1', null, '00000000-0000-0000-0000-0000000000b9',
  jsonb_build_array(jsonb_build_object('sample_time', now(), 'cpu_pct', 1), jsonb_build_object('sample_time', now() - interval '20 days', 'cpu_pct', 2)), '[]', '[]') ->> 'outcome'),
  'partition_missing', 'a sample with no partition refuses the whole batch');
select is((select count(*)::int from app.ingest_batches where batch_id = '00000000-0000-0000-0000-0000000000b9'), 0, 'and leaves no ledger row, so the agent can resend it');

select * from finish();
rollback;
