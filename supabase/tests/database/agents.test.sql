-- SMD-13 (E2-4): tests for agents, enrollment tokens and IP association history.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(43);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional; the hashes are dummy strings, never real secrets).
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values
  ('00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-0000000000a2');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-0000000000a1', 'admin'),
  ('00000000-0000-0000-0000-0000000000a2', 'viewer');
insert into app.machines (ip_address, os_family) values
  ('10.2.0.1', 'linux'),
  ('10.2.0.2', 'linux');
insert into app.agents (agent_id, credential_hash) values
  ('00000000-0000-0000-0000-00000000a001', 'dummy-hash-1'),
  ('00000000-0000-0000-0000-00000000a002', 'dummy-hash-2'),
  ('00000000-0000-0000-0000-00000000a003', 'dummy-hash-3');

select has_table('app', 'profiles', 'app.profiles exists');
select has_table('app', 'agents', 'app.agents exists');
select has_table('app', 'agent_ip_history', 'app.agent_ip_history exists');
select has_table('app', 'enrollment_tokens', 'app.enrollment_tokens exists');

-- ---------------------------------------------------------------------------------------------
-- AC1: no plaintext token or credential column exists, only hashes.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int
     from information_schema.columns
    where table_schema = 'app'
      and table_name in ('agents', 'enrollment_tokens', 'agent_ip_history')
      and column_name ~ '(token|credential|secret|password|api_?key)'
      and column_name !~ '_hash$'
      and data_type <> 'timestamp with time zone'),
  0,
  'AC1: every token or credential column is a hash (no plaintext column)'
);
select col_not_null('app', 'agents', 'credential_hash', 'AC1: credential_hash is required');
select col_is_unique('app', 'enrollment_tokens', 'token_hash', 'AC1: token_hash is unique');
select throws_ok(
  $$insert into app.agents (credential_hash) values ('')$$,
  '23514', null, 'AC1: an empty credential hash is rejected'
);
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at)
    values ('', '00000000-0000-0000-0000-0000000000a1', now() + interval '1 hour')$$,
  '23514', null, 'AC1: an empty token hash is rejected'
);
select hasnt_column('app', 'agents', 'machine_ip', 'agent_id is not machine identity: agents has no IP key');
select hasnt_column('app', 'agents', 'machine_id', 'no machine_id anywhere in agents');

-- ---------------------------------------------------------------------------------------------
-- AC2: one active agent per IP; a second active agent on the same IP fails.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a001', '10.2.0.1', 'enrollment')$$,
  'an agent can be associated with a registered IP'
);
select throws_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a002', '10.2.0.1', 'enrollment')$$,
  '23505', null, 'AC2: a second active agent on the same IP is a unique violation'
);
select throws_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a001', '10.2.0.2', 'enrollment')$$,
  '23505', null, 'one active IP per agent: a second open association for the same agent fails'
);
select throws_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a002', '10.99.99.99', 'enrollment')$$,
  '23503', null, 'an association with an unregistered IP is rejected by the foreign key'
);
select throws_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a002', '10.2.0.2', 'moved')$$,
  '23514', null, 'reason must be one of the allowed values'
);

-- ---------------------------------------------------------------------------------------------
-- AC3: a revoked agent frees its IP; a new agent for the same IP succeeds.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$update app.agents set status = 'revoked'
     where agent_id = '00000000-0000-0000-0000-00000000a001'$$,
  '23514', null, 'a revoked agent must have revoked_at set'
);
select lives_ok(
  $$update app.agents
       set status = 'revoked', revoked_at = now(), revoked_by = '00000000-0000-0000-0000-0000000000a1'
     where agent_id = '00000000-0000-0000-0000-00000000a001'$$,
  'an agent can be revoked'
);
select isnt(
  (select ended_at from app.agent_ip_history
    where agent_id = '00000000-0000-0000-0000-00000000a001' and machine_ip = '10.2.0.1'),
  null,
  'AC3: revoking the agent closed its open IP association'
);
select lives_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a002', '10.2.0.1', 'reinstall')$$,
  'AC3: a new agent can take the IP of a revoked agent'
);
select throws_ok(
  $$update app.agents set status = 'active', revoked_at = null
     where agent_id = '00000000-0000-0000-0000-00000000a001'$$,
  '23514', null, 'a revoked agent cannot be reactivated'
);
select throws_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a001', '10.2.0.2', 'manual')$$,
  '23514', null, 'a revoked agent cannot be given a new current IP'
);

-- ---------------------------------------------------------------------------------------------
-- AC4: a used or expired token is not redeemable.
-- ---------------------------------------------------------------------------------------------
insert into app.enrollment_tokens (id, token_hash, created_by, created_at, expires_at, used_at, used_by_agent_id) values
  ('00000000-0000-0000-0000-00000000b001', 'tok-valid',   '00000000-0000-0000-0000-0000000000a1',
     now() - interval '1 minute', now() + interval '1 hour', null, null),
  ('00000000-0000-0000-0000-00000000b002', 'tok-used',    '00000000-0000-0000-0000-0000000000a1',
     now() - interval '30 minutes', now() + interval '1 hour', now() - interval '10 minutes',
     '00000000-0000-0000-0000-00000000a003'),
  ('00000000-0000-0000-0000-00000000b003', 'tok-expired', '00000000-0000-0000-0000-0000000000a1',
     now() - interval '2 hours', now() - interval '1 hour', null, null);

select is(
  (select count(*)::int from app.valid_enrollment_tokens where token_hash = 'tok-valid'),
  1,
  'AC4: an unused, unexpired token is redeemable'
);
select is(
  (select count(*)::int from app.valid_enrollment_tokens where token_hash = 'tok-used'),
  0,
  'AC4: a used token returns no valid token'
);
select is(
  (select count(*)::int from app.valid_enrollment_tokens where token_hash = 'tok-expired'),
  0,
  'AC4: an expired token returns no valid token'
);
select is(
  (select count(*)::int from app.valid_enrollment_tokens where token_hash like 'tok-%'),
  1,
  'AC4: exactly one of the three test tokens is valid'
);
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at)
    values ('tok-valid', '00000000-0000-0000-0000-0000000000a1', now() + interval '1 hour')$$,
  '23505', null, 'a token hash cannot be issued twice'
);
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, created_at, expires_at)
    values ('tok-bad-expiry', '00000000-0000-0000-0000-0000000000a1', now(), now() - interval '1 minute')$$,
  '23514', null, 'a token cannot expire before it was created'
);
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at, used_at)
    values ('tok-used-no-agent', '00000000-0000-0000-0000-0000000000a1', now() + interval '1 hour', now())$$,
  '23514', null, 'a used token must record which agent used it'
);
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at)
    values ('tok-no-creator', '00000000-0000-0000-0000-0000000000ff', now() + interval '1 hour')$$,
  '23503', null, 'a token must be created by an existing profile'
);

-- ---------------------------------------------------------------------------------------------
-- AC5: an agent moving to a new IP adds one history row and keeps the old one.
-- ---------------------------------------------------------------------------------------------
insert into app.agent_ip_history (agent_id, machine_ip, reason)
  values ('00000000-0000-0000-0000-00000000a003', '10.2.0.2', 'enrollment');
create temporary table old_assignment on commit drop as
  select id, agent_id, machine_ip, assigned_at, reason
    from app.agent_ip_history
   where agent_id = '00000000-0000-0000-0000-00000000a003';
insert into app.machines (ip_address, os_family) values ('10.2.0.3', 'linux');
select lives_ok(
  $$update app.agent_ip_history set ended_at = now()
     where agent_id = '00000000-0000-0000-0000-00000000a003' and ended_at is null$$,
  'AC5: the old association is closed (not deleted, not rewritten)'
);
select lives_ok(
  $$insert into app.agent_ip_history (agent_id, machine_ip, reason)
    values ('00000000-0000-0000-0000-00000000a003', '10.2.0.3', 'ip_change')$$,
  'AC5: the new association is recorded as a new row'
);
select is(
  (select count(*)::int from app.agent_ip_history where agent_id = '00000000-0000-0000-0000-00000000a003'),
  2,
  'AC5: the agent now has two history rows'
);
select is(
  (select count(*)::int
     from app.agent_ip_history h join old_assignment o using (id)
    where h.machine_ip = o.machine_ip and h.assigned_at = o.assigned_at and h.reason = o.reason
      and h.ended_at is not null),
  1,
  'AC5: the old row is retained with its original IP, start time and reason'
);
select is(
  (select count(*)::int from app.machines where ip_address in ('10.2.0.2', '10.2.0.3')),
  2,
  'AC5: both machine rows still exist (history is never migrated or merged)'
);

-- ---------------------------------------------------------------------------------------------
-- AC6: no metric or process table references agent_id.
-- ---------------------------------------------------------------------------------------------
select is(
  (select count(*)::int
     from pg_constraint c
     join pg_class t on t.oid = c.conrelid
     join pg_namespace n on n.oid = t.relnamespace
    where c.contype = 'f'
      and c.confrelid = 'app.agents'::regclass
      and n.nspname = 'app'
      and t.relname ~ '^(metric|process)'),
  0,
  'AC6: no metric_* or process_* table has a foreign key to agents'
);
select is(
  (select count(*)::int
     from information_schema.columns
    where table_schema = 'app' and column_name = 'agent_id'
      and table_name ~ '^(metric|process)'),
  0,
  'AC6: no metric_* or process_* table has an agent_id column'
);

-- ---------------------------------------------------------------------------------------------
-- Foreign keys restrict deletes; roles are validated.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$delete from app.agents where agent_id = '00000000-0000-0000-0000-00000000a003'$$,
  '23503', null, 'an agent with history cannot be deleted (RESTRICT)'
);
select throws_ok(
  $$delete from app.profiles where user_id = '00000000-0000-0000-0000-0000000000a1'$$,
  '23503', null, 'a profile that created tokens cannot be deleted (RESTRICT)'
);
select throws_ok(
  $$insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-0000000000a2', 'viewer')$$,
  '23505', null, 'one profile per auth user'
);
select throws_ok(
  $$insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000a3');
    insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-0000000000a3', 'owner')$$,
  '23514', null, 'role must be admin or viewer'
);

-- ---------------------------------------------------------------------------------------------
-- Access: RLS on, and no client role can reach the data.
-- ---------------------------------------------------------------------------------------------
select ok(
  (select bool_and(relrowsecurity) from pg_class
    where oid in ('app.profiles'::regclass, 'app.agents'::regclass,
                  'app.agent_ip_history'::regclass, 'app.enrollment_tokens'::regclass)),
  'row level security is enabled on all four tables'
);
select ok(
  not has_table_privilege('anon', 'app.agents', 'select')
    and not has_table_privilege('anon', 'app.enrollment_tokens', 'select')
    and not has_table_privilege('anon', 'app.agent_ip_history', 'select')
    and not has_table_privilege('anon', 'app.profiles', 'select')
    and not has_column_privilege('authenticated', 'app.agents', 'credential_hash', 'select')
    and not has_column_privilege('authenticated', 'app.enrollment_tokens', 'token_hash', 'select')
    and not has_table_privilege('authenticated', 'app.valid_enrollment_tokens', 'select'),
  'anon reads nothing; signed-in users never read credential_hash, token_hash or the token view (row access is in rls.test.sql)'
);

select * from finish();
rollback;
