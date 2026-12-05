-- SMD-72 and SMD-74 (E6-10, E6-12): app.record_security_event. Rolled back.
begin;

select plan(11);

insert into auth.users (id) values ('00000000-0000-0000-0000-00000000ab01');
insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-00000000ab01', 'viewer');
insert into app.agents (agent_id, credential_hash, bound_cidr) values ('00000000-0000-0000-0000-00000000ab02', repeat('1', 64), '10.80.0.0/24');

select lives_ok($$select app.record_security_event('auth.throttled', '203.0.113.9', null, null, 12, 'req-1')$$, 'an unauthenticated source is recorded');
select is((select actor_type from app.audit_log where request_id = 'req-1'), 'system', 'as a system event');
select is((select (details ->> 'count')::int from app.audit_log where request_id = 'req-1'), 12, 'with its count');
select is((select details ->> 'source_ip' from app.audit_log where request_id = 'req-1'), '203.0.113.9', 'and its source');
select lives_ok($$select app.record_security_event('agent.rate_limited', '10.80.0.5', '00000000-0000-0000-0000-00000000ab02', null, 1, 'req-2')$$, 'a known agent is recorded');
select is((select actor_agent_id::text from app.audit_log where request_id = 'req-2'), '00000000-0000-0000-0000-00000000ab02', 'as that agent');
select lives_ok($$select app.record_security_event('auth.throttled', '203.0.113.9', '00000000-0000-0000-0000-0000000000ff', null, 3, 'req-3')$$, 'a forged agent id does not make the write fail');
select is((select actor_type from app.audit_log where request_id = 'req-3'), 'system', 'it is recorded as a system event');
select lives_ok($$select app.record_security_event('authz.denied', null, null, '00000000-0000-0000-0000-00000000ab01', 2, 'req-4')$$, 'a denied user is recorded');
select throws_ok($$select app.record_security_event('made.up', null, null, null, 1, null)$$, '22023', null, 'the kind list is closed');
select throws_ok($$select app.record_security_event('auth.throttled', null, null, null, 0, null)$$, '22023', null, 'a count below one is refused');

select * from finish();
rollback;
