-- SMD-116 (E9-4): the least-privilege role of the analytics worker (docs/analytics/design.md 3.7).
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select * from no_plan();

-- Membership lets the test session `set role smd_worker` (rolled back with the rest).
grant smd_worker to current_user;
-- The test functions of pgTAP live in a schema the role cannot use; grant it for this transaction only.
do $$
begin
  execute format('grant usage on schema %s to smd_worker', (select extnamespace::regnamespace from pg_extension where extname = 'pgtap'));
end
$$;

insert into app.machines (ip_address, os_family) values ('10.9.3.1', 'linux');
insert into app.agents (agent_id, credential_hash) values ('00000000-0000-0000-0000-0000000a9b01', repeat('c', 64));

-- ---------------------------------------------------------------------------------------------
-- The role itself
-- ---------------------------------------------------------------------------------------------
select ok(exists (select 1 from pg_roles where rolname = 'smd_worker'), 'the role smd_worker exists');
select ok(
  (select rolcanlogin and not rolsuper and not rolcreatedb and not rolcreaterole and not rolreplication
          and not rolbypassrls and not rolinherit
     from pg_roles where rolname = 'smd_worker'),
  'it can log in and nothing else: no superuser, createdb, createrole, replication, bypassrls or inherit'
);
select is((select rolconnlimit from pg_roles where rolname = 'smd_worker'), 3, 'it is limited to 3 connections');
select ok(
  (select rolconfig @> array['statement_timeout=8s', 'lock_timeout=3s', 'idle_in_transaction_session_timeout=10s']
     from pg_roles where rolname = 'smd_worker'),
  'statement, lock and idle-in-transaction timeouts are set on the role'
);
select is(
  (select count(*)::int from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'smd_worker'),
  0, 'it is a member of no other role'
);
select ok(not has_schema_privilege('smd_worker', 'app', 'create'), 'it cannot create objects in schema app');

-- ---------------------------------------------------------------------------------------------
-- It writes nothing directly
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and (has_table_privilege('smd_worker', c.oid, 'insert') or has_table_privilege('smd_worker', c.oid, 'update')
           or has_table_privilege('smd_worker', c.oid, 'delete') or has_table_privilege('smd_worker', c.oid, 'truncate')
           or has_table_privilege('smd_worker', c.oid, 'references') or has_table_privilege('smd_worker', c.oid, 'trigger'))),
  0, 'no table, partition or view in schema app can be written by smd_worker'
);
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = 'app' and c.relkind in ('r', 'p')
      and (has_column_privilege('smd_worker', c.oid, a.attnum, 'insert') or has_column_privilege('smd_worker', c.oid, a.attnum, 'update'))),
  0, 'no column of any table can be inserted or updated by smd_worker'
);
select is(
  (select coalesce(array_agg(p.proname::text order by p.proname), '{}')
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app' and has_function_privilege('smd_worker', p.oid, 'execute')),
  array['acquire_evaluator_lease', 'apply_alert_actions', 'release_evaluator_lease'],
  'smd_worker can execute exactly the two lease functions and apply_alert_actions (each later one is granted by its own story)'
);

-- ---------------------------------------------------------------------------------------------
-- It reads what an evaluation needs, and only that
-- ---------------------------------------------------------------------------------------------
select ok(has_table_privilege('smd_worker', 'app.machines', 'select'), 'machines are readable');
select ok(has_table_privilege('smd_worker', 'app.metric_samples_fast', 'select'), 'fast samples are readable');
select ok(has_table_privilege('smd_worker', 'app.metric_samples_slow', 'select'), 'slow samples are readable');
select ok(has_table_privilege('smd_worker', 'app.metric_device_samples', 'select'), 'device samples are readable');
select ok(has_table_privilege('smd_worker', 'app.process_top_snapshots', 'select'), 'top processes are readable (evidence)');
select ok(has_table_privilege('smd_worker', 'app.alert_rules', 'select'), 'rules are readable');
select ok(has_table_privilege('smd_worker', 'app.alerts', 'select'), 'alerts are readable');
select ok(has_table_privilege('smd_worker', 'app.alert_events', 'select'), 'the alert history is readable');
select ok(has_table_privilege('smd_worker', 'app.recommendations', 'select'), 'recommendations are readable');
select ok(has_table_privilege('smd_worker', 'app.effective_agent_config', 'select'), 'the effective configuration is readable');
select ok(not has_table_privilege('smd_worker', 'app.agents', 'select'), 'the agents table as a whole is not readable ...');
select ok(has_column_privilege('smd_worker', 'app.agents', 'status', 'select'), '... but its status is');
select ok(has_column_privilege('smd_worker', 'app.agents', 'last_queue_depth', 'select'), '... and the last queue depth');
select ok(not has_column_privilege('smd_worker', 'app.agents', 'credential_hash', 'select'), 'the credential hash is not');
select ok(not has_column_privilege('smd_worker', 'app.agents', 'next_credential_hash', 'select'), 'nor is the pending credential hash');
select ok(not has_table_privilege('smd_worker', 'app.enrollment_tokens', 'select'), 'enrollment tokens are not readable');
select ok(not has_table_privilege('smd_worker', 'app.audit_log', 'select'), 'the audit log is not readable');
select ok(not has_table_privilege('smd_worker', 'app.profiles', 'select'), 'profiles are not readable');
select ok(not has_table_privilege('smd_worker', 'app.ingest_batches', 'select'), 'the ingest ledger is not readable');
select ok(not has_table_privilege('smd_worker', 'app.evaluator_lease', 'select'), 'the lease row is reached only through its functions');
select ok(not has_table_privilege('smd_worker', 'auth.users', 'select'), 'the Supabase Auth users are not readable');

-- ---------------------------------------------------------------------------------------------
-- Behavior as the role
-- ---------------------------------------------------------------------------------------------
set local role smd_worker;
select is((select count(*)::int from app.machines where ip_address = '10.9.3.1'), 1, 'it reads a machine row (the read policy applies)');
select lives_ok($$select agent_id, status, last_queue_depth from app.agents$$, 'it reads the allowed agent columns');
select lives_ok($$select * from app.effective_agent_config$$, 'it reads the effective configuration');
select throws_ok($$select credential_hash from app.agents$$, '42501', null, 'it cannot read a credential hash');
select throws_ok($$select * from app.agents$$, '42501', null, 'not even with select *');
select throws_ok($$select count(*) from app.audit_log$$, '42501', null, 'it cannot read the audit log');
select throws_ok($$update app.alerts set severity = 'critical'$$, '42501', null, 'it cannot change an alert directly');
select throws_ok($$insert into app.alert_events (alert_id, kind) values (1, 'opened')$$, '42501', null, 'it cannot write the history directly');
select throws_ok($$update app.alert_rules set enabled = false$$, '42501', null, 'it cannot change a rule');
select throws_ok($$delete from app.machines$$, '42501', null, 'it cannot delete a machine');
select throws_ok($$select app.record_security_event('auth.throttled', null, null, null, 1, null)$$, '42501', null, 'it cannot write security events');
select throws_ok($$select app.update_alert_rule('cpu_high', '{}'::jsonb, '00000000-0000-0000-0000-000000000000', null)$$, '42501', null, 'it cannot tune a rule');
select throws_ok($$select app.acknowledge_alert('10.9.3.1', 1, '00000000-0000-0000-0000-000000000000', null)$$, '42501', null, 'it cannot acknowledge an alert');
select is(app.acquire_evaluator_lease('worker-role-test', 45), true, 'it can take the lease');
select is(app.release_evaluator_lease('worker-role-test'), true, 'and release it');
reset role;

select * from finish();
rollback;
