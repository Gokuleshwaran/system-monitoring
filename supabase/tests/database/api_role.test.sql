-- SMD-79 (E7-3): tests for the least-privilege role of the API (decision R).
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
-- Rows are filtered by test IPs (10.9.0.x) so seed data never interferes.
begin;

select plan(35);

-- Fixtures, created as the owner. Membership lets the test session `set role smd_api` (rolled back with the rest).
grant smd_api to current_user;
-- The test functions of pgTAP live in a schema the role cannot use; grant it for this transaction only.
do $$
begin
  execute format('grant usage on schema %s to smd_api', (select extnamespace::regnamespace from pg_extension where extname = 'pgtap'));
end
$$;
insert into auth.users (id) values ('00000000-0000-0000-0000-00000000ba01');
insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-00000000ba01', 'admin');
insert into app.machines (ip_address, os_family) values ('10.9.0.1', 'linux');
insert into app.agents (agent_id, credential_hash) values ('00000000-0000-0000-0000-00000000bb01', 'dummy-credential-hash');
insert into app.enrollment_tokens (id, token_hash, created_by, expires_at)
  values ('00000000-0000-0000-0000-00000000bc01', 'dummy-token-hash', '00000000-0000-0000-0000-00000000ba01', now() + interval '1 day');
insert into app.ingest_batches (batch_id, agent_id, machine_ip, sample_count, process_snapshot_count)
  values ('00000000-0000-0000-0000-00000000bd01', '00000000-0000-0000-0000-00000000bb01', '10.9.0.1', 1, 0);

-- ---------------------------------------------------------------------------------------------
-- The role itself.
-- ---------------------------------------------------------------------------------------------
select ok(exists (select 1 from pg_roles where rolname = 'smd_api'), 'the role smd_api exists');
select ok(
  (select rolcanlogin and not rolsuper and not rolcreatedb and not rolcreaterole and not rolreplication
          and not rolbypassrls and not rolinherit
     from pg_roles where rolname = 'smd_api'),
  'it can log in and nothing else: no superuser, createdb, createrole, replication, bypassrls or inherit'
);
select is((select rolconnlimit from pg_roles where rolname = 'smd_api'), 20, 'it is limited to 20 connections');
select ok(
  (select rolconfig @> array['statement_timeout=8s', 'lock_timeout=3s', 'idle_in_transaction_session_timeout=10s']
     from pg_roles where rolname = 'smd_api'),
  'statement, lock and idle-in-transaction timeouts are set on the role'
);
select is(
  (select count(*)::int from pg_auth_members m join pg_roles r on r.oid = m.member where r.rolname = 'smd_api'),
  0,
  'it is a member of no other role (no inherited privileges)'
);

-- ---------------------------------------------------------------------------------------------
-- It can write nothing directly.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and (has_table_privilege('smd_api', c.oid, 'insert') or has_table_privilege('smd_api', c.oid, 'update')
           or has_table_privilege('smd_api', c.oid, 'delete') or has_table_privilege('smd_api', c.oid, 'truncate')
           or has_table_privilege('smd_api', c.oid, 'references') or has_table_privilege('smd_api', c.oid, 'trigger'))),
  0,
  'no table, partition or view in schema app can be written, referenced or given triggers by smd_api'
);
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = 'app' and c.relkind in ('r', 'p')
      and (has_column_privilege('smd_api', c.oid, a.attnum, 'insert') or has_column_privilege('smd_api', c.oid, a.attnum, 'update'))),
  0,
  'no column of any table can be inserted or updated by smd_api'
);
select is(
  (select count(*)::int
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'app' and c.relkind = 'S'
      and case when c.relkind = 'S' then has_sequence_privilege('smd_api', c.oid, 'usage, update') else false end),
  0,
  'no sequence can be advanced by smd_api'
);
select is(
  (select coalesce(array_agg(p.proname::text order by p.proname), '{}')
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'app' and has_function_privilege('smd_api', p.oid, 'execute')),
  array['acknowledge_alert', 'claim_agent_ip', 'ingest_metrics_batch', 'ingest_process_inventory', 'ingest_top_snapshots', 'issue_enrollment_token', 'record_agent_queue', 'record_heartbeat', 'record_security_event', 'redeem_enrollment_token', 'register_next_credential', 'request_rotation', 'revoke_agent', 'revoke_enrollment_token', 'rotate_credential_now', 'settle_pending_credential', 'update_alert_rule', 'update_default_config', 'update_machine_config'],
  'smd_api can execute exactly the write functions granted so far (each later one is granted by its own story)'
);
select is(
  (select count(*)::int from pg_namespace n
    where n.nspname not in ('app') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
      and has_schema_privilege('smd_api', n.oid, 'create')),
  0,
  'smd_api can create objects in no schema'
);
select ok(not has_schema_privilege('smd_api', 'app', 'create'), 'nor in schema app');
select ok(not has_table_privilege('smd_api', 'auth.users', 'select'), 'it cannot read the Supabase Auth users');

-- ---------------------------------------------------------------------------------------------
-- It reads what the API needs, and only that.
-- ---------------------------------------------------------------------------------------------
select ok(has_table_privilege('smd_api', 'app.machines', 'select'), 'machines are readable');
select ok(has_table_privilege('smd_api', 'app.machine_status', 'select'), 'the status view is readable');
select ok(has_table_privilege('smd_api', 'app.metric_samples_fast', 'select'), 'samples are readable (through the partitioned parent)');
select ok(has_table_privilege('smd_api', 'app.audit_log', 'select'), 'the audit log is readable (the admin view)');
select ok(has_column_privilege('smd_api', 'app.agents', 'credential_hash', 'select'), 'the credential hash is readable (authentication)');
select ok(not has_table_privilege('smd_api', 'app.ingest_batches', 'select'), 'the ingest ledger is not readable (functions only)');
select ok(not has_table_privilege('smd_api', 'app.maintenance_log', 'select'), 'the maintenance log is not readable');
select ok(not has_table_privilege('smd_api', 'app.enrollment_tokens', 'select'), 'the whole token table is not readable ...');
select ok(not has_column_privilege('smd_api', 'app.enrollment_tokens', 'token_hash', 'select'), '... in particular not the token hash');
select ok(has_column_privilege('smd_api', 'app.enrollment_tokens', 'expires_at', 'select'), 'while the token list columns are');
select ok(not has_table_privilege('smd_api', 'app.valid_enrollment_tokens', 'select'), 'the valid-token view (it exposes the hash) is not readable');

-- ---------------------------------------------------------------------------------------------
-- Behavior as the role (row level security applies through the role's own read policies).
-- ---------------------------------------------------------------------------------------------
set local role smd_api;
select is((select count(*)::int from app.machines where ip_address = '10.9.0.1'), 1, 'it reads a machine row (the read policy applies)');
select is((select role from app.profiles where user_id = '00000000-0000-0000-0000-00000000ba01'), 'admin', 'it reads a profile role');
select is((select credential_hash from app.agents where agent_id = '00000000-0000-0000-0000-00000000bb01'), 'dummy-credential-hash', 'it reads a credential hash');
select is((select count(*)::int from app.enrollment_tokens where id = '00000000-0000-0000-0000-00000000bc01'), 1, 'it counts tokens by an allowed column');
select lives_ok($$select id, expires_at, used_at, label from app.enrollment_tokens$$, 'it lists tokens without the hash');
select throws_ok($$select token_hash from app.enrollment_tokens$$, '42501', null, 'it cannot read a token hash');
select throws_ok($$select * from app.enrollment_tokens$$, '42501', null, 'not even with select * (the hash column is in it)');
select throws_ok($$select count(*) from app.ingest_batches$$, '42501', null, 'it cannot read the ledger');
select throws_ok($$insert into app.machines (ip_address, os_family) values ('10.9.0.2', 'linux')$$, '42501', null, 'it cannot insert a machine');
select throws_ok($$update app.agents set status = 'revoked', revoked_at = now()$$, '42501', null, 'it cannot revoke an agent directly');
select throws_ok($$delete from app.machines where ip_address = '10.9.0.1'$$, '42501', null, 'it cannot delete a machine');
select throws_ok($$select app.write_audit_event('system', 'api.direct')$$, '42501', null, 'it cannot write the audit log directly');
reset role;

select * from finish();
rollback;
