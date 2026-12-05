-- SMD-65 (E6-3): tests for app.redeem_enrollment_token. Run with `pnpm exec supabase test db`; rolled back.
begin;

select plan(30);

insert into auth.users (id) values ('00000000-0000-0000-0000-00000000da01');
insert into app.profiles (user_id, role) values ('00000000-0000-0000-0000-00000000da01', 'admin');

-- Tokens: valid in 10.40.0.0/24, valid in 10.41.0.0/24 (used for the IP-held case), expired, used, and legacy (no network).
insert into app.enrollment_tokens (id, token_hash, created_by, created_at, expires_at, bound_cidr) values
  ('00000000-0000-0000-0000-00000000db01', repeat('1', 64), '00000000-0000-0000-0000-00000000da01', now() - interval '1 hour', now() + interval '1 day', '10.40.0.0/24'),
  ('00000000-0000-0000-0000-00000000db02', repeat('2', 64), '00000000-0000-0000-0000-00000000da01', now() - interval '1 hour', now() + interval '1 day', '10.41.0.0/24'),
  ('00000000-0000-0000-0000-00000000db03', repeat('3', 64), '00000000-0000-0000-0000-00000000da01', now() - interval '2 days', now() - interval '1 day', '10.40.0.0/24'),
  ('00000000-0000-0000-0000-00000000db05', repeat('5', 64), '00000000-0000-0000-0000-00000000da01', now() - interval '1 hour', now() + interval '1 day', null),
  ('00000000-0000-0000-0000-00000000db06', repeat('6', 64), '00000000-0000-0000-0000-00000000da01', now() - interval '1 hour', now() + interval '1 day', '10.40.0.0/24');

create temp table r1 on commit drop as
  select app.redeem_enrollment_token(repeat('1', 64), repeat('a', 64), '10.40.0.7', '1.2.3', 'linux',
    '{"hostname":"lab-1","cpu_logical_cores":8,"ram_total_bytes":17179869184,"is_vm":true}', 'req-redeem-1') as j;

select is((select j ->> 'outcome' from r1), 'enrolled', 'a valid token enrolls');
select is((select j ->> 'machine_ip' from r1), '10.40.0.7', 'it returns the machine IP');
select ok((select (j ->> 'agent_id')::uuid is not null from r1), 'it returns the new agent id');
select is((select j #>> '{config,intervals_s,cpu_mem}' from r1), '2', 'it returns the effective configuration');
select ok((select (j ->> 'config_version')::int >= 1 from r1), 'and its version');
select is(
  (select credential_hash from app.agents where agent_id = (select (j ->> 'agent_id')::uuid from r1)),
  repeat('a', 64), 'only the credential hash is stored');
select is(
  (select bound_cidr::text from app.agents where agent_id = (select (j ->> 'agent_id')::uuid from r1)),
  '10.40.0.0/24', 'the agent inherits the token network');
select is(
  (select hostname || '/' || cpu_logical_cores || '/' || is_vm from app.machines where ip_address = '10.40.0.7'),
  'lab-1/8/true', 'the machine record is created with its metadata');
select is(
  (select reason from app.agent_ip_history where machine_ip = '10.40.0.7' and ended_at is null),
  'enrollment', 'the history opens with reason enrollment');
select is(
  (select used_by_agent_id from app.enrollment_tokens where id = '00000000-0000-0000-0000-00000000db01'),
  (select (j ->> 'agent_id')::uuid from r1), 'the token is consumed by that agent');
select is(
  (select details ->> 'history_reason' from app.audit_log where action = 'agent.enrolled' and request_id = 'req-redeem-1'),
  'enrollment', 'enrollment is audited with the request id');
select ok(
  (select not (details::text ~ 'aaaa') from app.audit_log where action = 'agent.enrolled' and request_id = 'req-redeem-1'),
  'no credential material is in the audit row');

-- The same token again.
select is(
  app.redeem_enrollment_token(repeat('1', 64), repeat('b', 64), '10.40.0.8', '1.2.3', 'linux', '{}', null) ->> 'outcome',
  'used', 'a used token is refused');
select is((select count(*)::int from app.machines where ip_address = '10.40.0.8'), 0, 'and nothing is created');
select is((select count(*)::int from app.agents where credential_hash = repeat('b', 64)), 0, 'not even an agent');

-- Unknown, expired.
select is(
  app.redeem_enrollment_token(repeat('9', 64), repeat('c', 64), '10.40.0.9', '1.2.3', 'linux', '{}', null) ->> 'outcome',
  'invalid', 'an unknown token is invalid');
select is(
  app.redeem_enrollment_token(repeat('3', 64), repeat('c', 64), '10.40.0.9', '1.2.3', 'linux', '{}', null) ->> 'outcome',
  'expired', 'an expired token is refused');

-- The network binding.
select is(
  app.redeem_enrollment_token(repeat('6', 64), repeat('d', 64), '10.99.0.1', '1.2.3', 'linux', '{}', 'req-cidr') ->> 'outcome',
  'ip_not_allowed', 'an IP outside the bound network is refused');
select is((select used_at is null from app.enrollment_tokens where id = '00000000-0000-0000-0000-00000000db06'), true,
  'the token is not consumed by a refused IP');
select is((select count(*)::int from app.machines where ip_address = '10.99.0.1'), 0, 'no machine record is created for it');
select is(
  (select details ->> 'reason' from app.audit_log where action = 'ip_claim.rejected' and request_id = 'req-cidr'),
  'ip_not_allowed', 'the refusal is audited');
select is(
  app.redeem_enrollment_token(repeat('5', 64), repeat('d', 64), '10.40.0.20', '1.2.3', 'linux', '{}', null) ->> 'outcome',
  'ip_not_allowed', 'a token without a network allows no IP');
select is(
  app.redeem_enrollment_token(repeat('6', 64), repeat('d', 64), '10.40.1.1', '1.2.3', 'linux', '{}', null) ->> 'outcome',
  'ip_not_allowed', 'an IP just outside the prefix is refused');

-- The same token still works inside the network.
select is(
  app.redeem_enrollment_token(repeat('6', 64), repeat('e', 64), '10.40.0.30', '1.2.3', 'windows', '{}', null) ->> 'outcome',
  'enrolled', 'the same token enrolls an IP inside its network');

-- An IP held by an active agent.
insert into app.enrollment_tokens (id, token_hash, created_by, created_at, expires_at, bound_cidr) values
  ('00000000-0000-0000-0000-00000000db07', repeat('7', 64), '00000000-0000-0000-0000-00000000da01', now() - interval '1 hour', now() + interval '1 day', '10.40.0.0/24');
select is(
  app.redeem_enrollment_token(repeat('7', 64), repeat('f', 64), '10.40.0.7', '1.2.3', 'linux', '{}', 'req-held') ->> 'outcome',
  'ip_already_claimed', 'an IP held by an active agent is refused');
select is((select used_at is null from app.enrollment_tokens where id = '00000000-0000-0000-0000-00000000db07'), true,
  'the token is not consumed');
select is(
  (select details ->> 'reason' from app.audit_log where action = 'ip_claim.rejected' and request_id = 'req-held'),
  'ip_already_claimed', 'the conflict is audited');

-- After the holder is revoked the IP is free; the machine record exists, so it is a reinstall.
update app.agents set status = 'revoked', revoked_at = now() where agent_id = (select (j ->> 'agent_id')::uuid from r1);
select is(
  app.redeem_enrollment_token(repeat('7', 64), repeat('f', 64), '10.40.0.7', '1.2.4', 'windows', '{}', null) ->> 'outcome',
  'enrolled', 'after revocation the IP can be enrolled again');
select is(
  (select reason from app.agent_ip_history where machine_ip = '10.40.0.7' and ended_at is null),
  'reinstall', 'with reason reinstall');
select is((select count(*)::int from app.agent_ip_history where machine_ip = '10.40.0.7'), 2,
  'the old association is kept');

select * from finish();
rollback;
