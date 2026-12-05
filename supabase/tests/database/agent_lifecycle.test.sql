-- SMD-68 and SMD-69 (E6-6, E6-7): revocation and credential rotation functions. Rolled back.
begin;

select plan(37);

insert into auth.users (id) values ('00000000-0000-0000-0000-00000000fa01'), ('00000000-0000-0000-0000-00000000fa02');
insert into app.profiles (user_id, role) values
  ('00000000-0000-0000-0000-00000000fa01', 'admin'),
  ('00000000-0000-0000-0000-00000000fa02', 'viewer');
insert into app.machines (ip_address, os_family) values ('10.70.0.1', 'linux'), ('10.70.0.2', 'linux'), ('10.70.0.3', 'linux');
insert into app.agents (agent_id, credential_hash, bound_cidr) values
  ('00000000-0000-0000-0000-00000000fb01', repeat('1', 64), '10.70.0.0/24'),
  ('00000000-0000-0000-0000-00000000fb02', repeat('2', 64), '10.70.0.0/24'),
  ('00000000-0000-0000-0000-00000000fb03', repeat('3', 64), '10.70.0.0/24');
insert into app.agent_ip_history (agent_id, machine_ip, reason) values
  ('00000000-0000-0000-0000-00000000fb01', '10.70.0.1', 'enrollment'),
  ('00000000-0000-0000-0000-00000000fb02', '10.70.0.2', 'enrollment'),
  ('00000000-0000-0000-0000-00000000fb03', '10.70.0.3', 'enrollment');

-- Revocation (M5).
select throws_ok($$select app.revoke_agent('10.70.0.1', '00000000-0000-0000-0000-00000000fa02', null)$$, '42501', null, 'a viewer cannot revoke');
select is(app.revoke_agent('10.70.0.9', '00000000-0000-0000-0000-00000000fa01', null) ->> 'outcome', 'no_active_agent', 'an IP with no agent has nothing to revoke');
select is(app.revoke_agent('10.70.0.1', '00000000-0000-0000-0000-00000000fa01', 'req-revoke') ->> 'outcome', 'revoked', 'an admin revokes the active agent');
select is((select status from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb01'), 'revoked', 'the agent is revoked');
select is((select revoked_by from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb01'), '00000000-0000-0000-0000-00000000fa01'::uuid, 'by that admin');
select is((select count(*)::int from app.agent_ip_history where machine_ip = '10.70.0.1' and ended_at is null), 0, 'its IP is released');
select is((select count(*)::int from app.agent_ip_history where machine_ip = '10.70.0.1'), 1, 'and the association is kept');
select is((select details ->> 'agent_id' from app.audit_log where action = 'agent.revoked' and request_id = 'req-revoke'), '00000000-0000-0000-0000-00000000fb01', 'the revocation is audited');
select is(app.revoke_agent('10.70.0.1', '00000000-0000-0000-0000-00000000fa01', null) ->> 'outcome', 'no_active_agent', 'a second revoke finds no active agent');

-- Immediate rotation (M6).
select throws_ok($$select app.rotate_credential_now('10.70.0.2', '00000000-0000-0000-0000-00000000fa01', 'not-a-digest', null)$$, '22023', null, 'only a digest is accepted');
select is(app.rotate_credential_now('10.70.0.9', '00000000-0000-0000-0000-00000000fa01', repeat('9', 64), null) ->> 'outcome', 'no_active_agent', 'no agent, nothing rotated');
select is(app.rotate_credential_now('10.70.0.2', '00000000-0000-0000-0000-00000000fa01', repeat('a', 64), 'req-rot-now') ->> 'outcome', 'rotated', 'an admin rotates at once');
select is((select credential_hash from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb02'), repeat('a', 64), 'the old credential is gone immediately');
select ok((select credential_rotated_at is not null from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb02'), 'the rotation time is recorded');
select is((select details ->> 'mode' from app.audit_log where action = 'credential.rotated' and request_id = 'req-rot-now'), 'admin_immediate', 'and audited as admin_immediate');

-- Request (M7) and register (A6).
select is(app.register_next_credential('00000000-0000-0000-0000-00000000fb03', repeat('b', 64), null) ->> 'outcome', 'not_requested', 'an agent cannot rotate unasked');
select is(app.request_rotation('10.70.0.3', '00000000-0000-0000-0000-00000000fa01', 'req-ask') ->> 'rotation', 'requested', 'an admin requests a rotation');
select is(app.request_rotation('10.70.0.3', '00000000-0000-0000-0000-00000000fa01', 'req-ask-2') ->> 'outcome', 'requested', 'asking again is fine');
select is((select count(*)::int from app.audit_log where action = 'credential.rotation_requested' and details ->> 'agent_id' = '00000000-0000-0000-0000-00000000fb03'), 1, 'and audited once');
select is(app.register_next_credential('00000000-0000-0000-0000-00000000fb03', repeat('3', 64), null) ->> 'outcome', 'same_as_current', 'the next credential must differ from the current one');
create temp table reg1 on commit drop as select app.register_next_credential('00000000-0000-0000-0000-00000000fb03', repeat('b', 64), 'req-reg') as j;
select is((select j ->> 'outcome' from reg1), 'registered', 'the agent registers the hash of its new credential');
select ok((select next_credential_expires_at between now() + interval '9 minutes' and now() + interval '11 minutes' from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb03'), 'valid for 10 minutes');
select is((select credential_hash from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb03'), repeat('3', 64), 'the current credential still works meanwhile');
select is(app.register_next_credential('00000000-0000-0000-0000-00000000fb03', repeat('b', 64), null) -> 'rotation_expires_at', (select j -> 'rotation_expires_at' from reg1), 'the same hash again changes nothing');
select is((select count(*)::int from app.audit_log where action = 'credential.rotation_pending' and actor_agent_id = '00000000-0000-0000-0000-00000000fb03'), 1, 'and is not audited again');
select is(app.request_rotation('10.70.0.3', '00000000-0000-0000-0000-00000000fa01', null) ->> 'rotation', 'pending', 'the admin sees it as pending');
select is(app.register_next_credential('00000000-0000-0000-0000-00000000fb03', repeat('c', 64), null) ->> 'outcome', 'registered', 'a different hash replaces the pending one');
select is((select (details ->> 'replaced_pending')::boolean from app.audit_log where action = 'credential.rotation_pending' order by id desc limit 1), true, 'the replacement is audited as such');
select is(app.register_next_credential('00000000-0000-0000-0000-00000000fb01', repeat('d', 64), null) ->> 'outcome', 'revoked', 'a revoked agent registers nothing');

-- Settling.
select is(app.settle_pending_credential('00000000-0000-0000-0000-00000000fb03', repeat('9', 64)), 'none', 'an unknown credential settles nothing');
select is(app.settle_pending_credential('00000000-0000-0000-0000-00000000fb03', repeat('c', 64)), 'ok', 'the first use of the pending credential promotes it');
select is((select credential_hash from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb03'), repeat('c', 64), 'it is now THE credential');
select is((select next_credential_hash from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb03'), null, 'the pending slot is cleared');
select is(app.settle_pending_credential('00000000-0000-0000-0000-00000000fb03', repeat('3', 64)), 'none', 'the old credential is dead from that moment');
select is(app.settle_pending_credential('00000000-0000-0000-0000-00000000fb03', repeat('c', 64)), 'ok', 'a concurrent second request with it is still fine');

-- Expiry: the old credential stays, the pending one is cleared and audited.
select app.request_rotation('10.70.0.3', '00000000-0000-0000-0000-00000000fa01', null);
select app.register_next_credential('00000000-0000-0000-0000-00000000fb03', repeat('e', 64), null);
update app.agents set next_credential_expires_at = now() - interval '1 minute' where agent_id = '00000000-0000-0000-0000-00000000fb03';
select is(app.settle_pending_credential('00000000-0000-0000-0000-00000000fb03', repeat('e', 64)), 'expired', 'an expired pending credential is refused');
select is((select credential_hash from app.agents where agent_id = '00000000-0000-0000-0000-00000000fb03'), repeat('c', 64), 'and the old credential stays valid');

select * from finish();
rollback;
