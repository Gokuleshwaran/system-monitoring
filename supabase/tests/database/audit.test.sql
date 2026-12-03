-- SMD-18 (E2-9): tests for the append-only audit log.
-- Run with `pnpm exec supabase test db`. Everything runs in a transaction that is rolled back.
begin;

select plan(36);

-- ---------------------------------------------------------------------------------------------
-- Fixtures (fictional).
-- ---------------------------------------------------------------------------------------------
insert into auth.users (id) values ('00000000-0000-0000-0000-0000000000f1');
insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-0000000000f1', 'admin');
insert into app.machines (ip_address, os_family) values ('10.7.0.1', 'linux'), ('10.7.0.2', 'linux');
insert into app.agents (agent_id, credential_hash) values ('00000000-0000-0000-0000-00000000f001', 'dummy-hash');

-- ---------------------------------------------------------------------------------------------
-- AC2: each security event writes exactly one row carrying its action name.
-- ---------------------------------------------------------------------------------------------
create temporary table event_ids (action text primary key, id bigint) on commit drop;

insert into event_ids
select 'token.issued', app.write_audit_event('user', 'token.issued',
  p_actor_user_id => '00000000-0000-0000-0000-0000000000f1', p_request_id => 'req-1',
  p_details => '{"label": "new build server", "expires_in_hours": 24}');
insert into event_ids
select 'agent.enrolled', app.write_audit_event('agent', 'agent.enrolled',
  p_actor_agent_id => '00000000-0000-0000-0000-00000000f001', p_machine_ip => '10.7.0.1', p_request_id => 'req-2');
insert into event_ids
select 'agent.revoked', app.write_audit_event('user', 'agent.revoked',
  p_actor_user_id => '00000000-0000-0000-0000-0000000000f1', p_machine_ip => '10.7.0.1', p_request_id => 'req-3',
  p_details => '{"agent_id": "00000000-0000-0000-0000-00000000f001", "reason": "reinstall"}');
insert into event_ids
select 'ip_claim.rejected', app.write_audit_event('system', 'ip_claim.rejected',
  p_machine_ip => '10.7.0.1', p_request_id => 'req-4',
  p_details => '{"claimed_by_agent": "00000000-0000-0000-0000-00000000f001", "held_by": "another active agent"}');
insert into event_ids
select 'agent.reassociated', app.write_audit_event('agent', 'agent.reassociated',
  p_actor_agent_id => '00000000-0000-0000-0000-00000000f001', p_machine_ip => '10.7.0.2', p_request_id => 'req-5',
  p_details => '{"old_ip": "10.7.0.1", "new_ip": "10.7.0.2"}');

select is(
  (select count(*)::int from app.audit_log where request_id in ('req-1', 'req-2', 'req-3', 'req-4', 'req-5')),
  5,
  'AC2: five events wrote exactly five rows'
);
select is(
  (select count(*)::int from event_ids e join app.audit_log a on a.id = e.id and a.action = e.action),
  5,
  'AC2: each row carries the action name of its event (token.issued, agent.enrolled, agent.revoked, ip_claim.rejected, agent.reassociated)'
);
select is(
  (select count(*)::int from app.audit_log where action = 'ip_claim.rejected' and machine_ip = '10.7.0.1' and actor_type = 'system'),
  1,
  'AC2: a rejected IP claim is recorded against the IP, with a system actor'
);
select is(
  (select count(*)::int from app.audit_log where action = 'agent.reassociated' and actor_agent_id is not null and machine_ip = '10.7.0.2'),
  1,
  'AC2: an IP re-association is recorded against the new IP, with the agent as actor'
);
select ok(
  (select occurred_at is not null from app.audit_log where request_id = 'req-1'),
  'every row has an occurred_at time (UTC timestamptz)'
);
select col_type_is('app', 'audit_log', 'occurred_at', 'timestamp with time zone', 'occurred_at is timestamptz');

-- ---------------------------------------------------------------------------------------------
-- AC1: UPDATE, DELETE and TRUNCATE are denied, for the application role and for everyone else.
-- ---------------------------------------------------------------------------------------------
select throws_ok(
  $$update app.audit_log set action = 'tampered.event'$$,
  '42501', null, 'AC1: UPDATE is blocked, even for the table owner (trigger)'
);
select throws_ok(
  $$delete from app.audit_log$$,
  '42501', null, 'AC1: DELETE is blocked, even for the table owner (trigger)'
);
select throws_ok(
  $$truncate app.audit_log$$,
  '42501', null, 'AC1: TRUNCATE is blocked, even for the table owner (trigger)'
);
select throws_ok(
  $$set local role service_role; update app.audit_log set action = 'tampered.event'$$,
  '42501', null, 'AC1: the application role (service_role) cannot UPDATE'
);
select throws_ok(
  $$set local role service_role; delete from app.audit_log$$,
  '42501', null, 'AC1: the application role (service_role) cannot DELETE'
);
select throws_ok(
  $$set local role service_role; truncate app.audit_log$$,
  '42501', null, 'AC1: the application role (service_role) cannot TRUNCATE'
);
select ok(
  not has_table_privilege('service_role', 'app.audit_log', 'update')
    and not has_table_privilege('service_role', 'app.audit_log', 'delete')
    and not has_table_privilege('service_role', 'app.audit_log', 'truncate'),
  'AC1: service_role has no UPDATE, DELETE or TRUNCATE privilege'
);
select ok(
  has_table_privilege('service_role', 'app.audit_log', 'insert')
    and has_table_privilege('service_role', 'app.audit_log', 'select'),
  'the application role can append and read'
);
select lives_ok(
  $$set local role service_role;
    select app.write_audit_event('system', 'retention.started', p_request_id => 'req-sr');
    reset role$$,
  'the application role can append an event'
);
select is(
  (select count(*)::int from app.audit_log where request_id in ('req-1', 'req-2', 'req-3', 'req-4', 'req-5', 'req-sr')),
  6,
  'AC1: after all the blocked changes the rows are still there'
);
select ok(
  not has_table_privilege('authenticated', 'app.audit_log', 'insert')
    and not has_table_privilege('anon', 'app.audit_log', 'insert')
    and not has_table_privilege('anon', 'app.audit_log', 'select'),
  'client roles cannot write the log, and anon cannot read it (admin read access is in rls.test.sql)'
);

-- ---------------------------------------------------------------------------------------------
-- AC3: the details JSON never holds token or credential values.
-- ---------------------------------------------------------------------------------------------
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"token": "abc"}')$$, '23514', null, 'AC3: a "token" key is rejected');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"enrollment_token": "abc"}')$$, '23514', null, 'AC3: an "enrollment_token" key is rejected');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"credential_hash": "abc"}')$$, '23514', null, 'AC3: a "credential_hash" key is rejected');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"Password": "abc"}')$$, '23514', null, 'AC3: a "Password" key is rejected regardless of case');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"nested": {"api_key": "abc"}}')$$, '23514', null, 'AC3: a secret key nested inside an object is rejected');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"items": [{"secret": "abc"}]}')$$, '23514', null, 'AC3: a secret key nested inside an array is rejected');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '{"Authorization": "Bearer abc"}')$$, '23514', null, 'AC3: an "Authorization" key is rejected');
select lives_ok(
  $$select app.write_audit_event('system', 'good.event', p_details => '{"label": "build server", "count": 3, "tags": ["a", "b"]}')$$,
  'AC3: ordinary details are accepted'
);
select lives_ok($$select app.write_audit_event('system', 'good.event2')$$, 'details are optional');
select throws_ok($$select app.write_audit_event('system', 'bad.event', p_details => '["a"]')$$, '23514', null, 'details must be a JSON object');
select is(
  app.jsonb_has_secret_key('{"a": {"b": [{"c": 1}, {"d": {"Token": 2}}]}}'::jsonb), true,
  'the screening function finds a secret key several levels deep'
);
select is(
  app.jsonb_has_secret_key('{"a": {"b": [{"c": 1}]}, "note": "mentions token only in a value"}'::jsonb), false,
  'the screening looks at keys, not values'
);

-- ---------------------------------------------------------------------------------------------
-- Actor consistency, action format and foreign keys.
-- ---------------------------------------------------------------------------------------------
select throws_ok($$select app.write_audit_event('user', 'x.y')$$, '23514', null, 'a user event needs a user actor');
select throws_ok(
  $$select app.write_audit_event('agent', 'x.y', p_actor_user_id => '00000000-0000-0000-0000-0000000000f1', p_actor_agent_id => '00000000-0000-0000-0000-00000000f001')$$,
  '23514', null, 'an actor cannot be both a user and an agent'
);
select throws_ok($$select app.write_audit_event('robot', 'x.y')$$, '23514', null, 'an unknown actor type is rejected');
select throws_ok($$select app.write_audit_event('system', 'NoDots')$$, '23514', null, 'an action must look like noun.verb');
select throws_ok(
  $$select app.write_audit_event('system', 'x.y', p_machine_ip => '10.99.99.99')$$,
  '23503', null, 'an event for an unregistered IP is rejected'
);
select throws_ok(
  $$delete from app.machines where ip_address = '10.7.0.1'$$,
  '23503', null, 'a machine referenced by the audit log cannot be deleted (RESTRICT)'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'app.audit_log'::regclass),
  'row level security is enabled on the audit log'
);

select * from finish();
rollback;
