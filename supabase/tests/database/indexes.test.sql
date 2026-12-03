-- SMD-21 (E2-12): index review tests.
-- These are STRUCTURAL checks (an index exists, the planner can use it, partitions are pruned). They do
-- not measure speed: the 100-agent load test with timings is not part of this suite yet.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(17);

-- ---------------------------------------------------------------------------------------------
-- Every foreign key is supported by an index (its first column leads some index on the child table).
-- ---------------------------------------------------------------------------------------------
select is(
  (select array_agg(c.conrelid::regclass::text || '.' || a.attname order by c.conrelid::regclass::text, a.attname)
     from pg_constraint c
     join pg_class t on t.oid = c.conrelid and not t.relispartition
     join pg_namespace n on n.oid = t.relnamespace and n.nspname = 'app'
     join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    where c.contype = 'f'
      and c.conrelid <> 'app.agent_config_defaults'::regclass          -- a single-row table
      and not exists (select 1 from pg_index i where i.indrelid = c.conrelid and (i.indkey::int2[])[0] = c.conkey[1])),
  null,
  'every foreign key column is covered by an index (RESTRICT deletes must not scan the child table)'
);

-- Partitioned tables: the parent has its primary key, and every partition carries it.
select is(
  (select count(*)::int from pg_index i join pg_class t on t.oid = i.indrelid
    where t.oid in ('app.metric_samples_fast'::regclass, 'app.metric_samples_slow'::regclass, 'app.metric_device_samples'::regclass,
                    'app.process_top_snapshots'::regclass, 'app.process_inventory_history'::regclass) and i.indisprimary),
  5,
  'the five partitioned tables each have a primary key'
);
select is(
  (select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind = 'r' and c.relispartition
      and not exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisprimary)),
  0,
  'every partition has its own primary key index (so ON CONFLICT and range scans work per partition)'
);
select col_is_pk('app', 'metric_samples_fast', array['machine_ip', 'sampled_at'], 'machine + time is the key of the fast samples');
select col_is_pk('app', 'process_inventory_history', array['machine_ip', 'captured_at'], 'machine + time is the key of the inventory history');

-- Idempotency and identity rules are backed by unique indexes.
select ok(
  exists (select 1 from pg_index i where i.indrelid = 'app.ingest_batches'::regclass and i.indisprimary),
  'batch idempotency: batch_id is the primary key of the ledger'
);
select ok(
  exists (select 1 from pg_indexes where schemaname = 'app' and indexname = 'agent_ip_history_one_active_agent_per_ip' and indexdef like '%UNIQUE%'),
  'identity: one active agent per IP is a unique index'
);
select ok(
  exists (select 1 from pg_indexes where schemaname = 'app' and indexname = 'alerts_one_open_per_machine_rule' and indexdef like '%UNIQUE%'),
  'alerts: one open alert per machine and rule is a unique index'
);
select ok(exists (select 1 from pg_indexes where schemaname = 'app' and indexname = 'machines_last_heartbeat_idx'), 'status lookups: machines are indexed by last heartbeat');
select ok(exists (select 1 from pg_indexes where schemaname = 'app' and indexname = 'alerts_open_idx'), 'the open-alerts list has an index');
select ok(exists (select 1 from pg_indexes where schemaname = 'app' and indexname = 'ingest_batches_received_at_idx'), 'the ledger purge is supported by an index on received_at');

-- ---------------------------------------------------------------------------------------------
-- Plan shape on small data (with sequential scans discouraged so the planner shows which index it
-- could use). This proves the indexes fit the queries, not how fast they are.
-- ---------------------------------------------------------------------------------------------
create function pg_temp.plan_of(p_query text) returns text language plpgsql as $$
declare
  v_line text;
  v_plan text := '';
begin
  for v_line in execute 'explain (costs off) ' || p_query loop
    v_plan := v_plan || v_line || E'\n';
  end loop;
  return v_plan;
end;
$$;

insert into app.machines (ip_address, os_family) values ('10.10.0.1', 'linux'), ('10.10.0.2', 'linux');
select app.create_daily_partitions('metric_samples_fast', date '2027-11-01', date '2027-11-03');
insert into app.metric_samples_fast (machine_ip, sampled_at, cpu_pct)
select ('10.10.0.' || m)::inet, ts, 10
from generate_series(1, 2) as m,
     generate_series('2027-11-01T00:00:00Z'::timestamptz, '2027-11-03T23:00:00Z'::timestamptz, interval '1 hour') as ts;
analyze app.metric_samples_fast;
set local enable_seqscan = off;

select ok(pg_temp.plan_of($$select * from app.metric_samples_fast where machine_ip = '10.10.0.1' order by sampled_at desc limit 1$$) like '%Index%', 'latest sample of one machine uses an index');
select ok(pg_temp.plan_of($$select * from app.metric_samples_fast where machine_ip = '10.10.0.1' order by sampled_at desc limit 1$$) not like '%Seq Scan%', 'latest sample of one machine does not scan sequentially');
select ok(pg_temp.plan_of($$select * from app.metric_samples_fast
                     where machine_ip = '10.10.0.1' and sampled_at >= '2027-11-02T00:00:00Z' and sampled_at < '2027-11-02T06:00:00Z'$$) like '%metric_samples_fast_p20271102%', 'a 6 hour range on one day reads that day''s partition');
select ok(pg_temp.plan_of($$select * from app.metric_samples_fast
                     where machine_ip = '10.10.0.1' and sampled_at >= '2027-11-02T00:00:00Z' and sampled_at < '2027-11-02T06:00:00Z'$$) not like '%metric_samples_fast_p20271101%', 'partition pruning: the previous day is not scanned');
select ok(pg_temp.plan_of($$select * from app.metric_samples_fast
                     where machine_ip = '10.10.0.1' and sampled_at >= '2027-11-02T00:00:00Z' and sampled_at < '2027-11-02T06:00:00Z'$$) not like '%metric_samples_fast_p20271103%', 'partition pruning: the next day is not scanned');
select ok(pg_temp.plan_of($$select * from app.metric_samples_fast
                     where machine_ip = '10.10.0.1' and sampled_at >= '2027-11-02T00:00:00Z' and sampled_at < '2027-11-02T06:00:00Z'$$) like '%Index%', 'a time range for one machine uses an index');

select * from finish();
rollback;
