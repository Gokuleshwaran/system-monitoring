-- SMD-64 (E6-2): tests for app.issue_enrollment_token and app.revoke_enrollment_token and the new columns.
-- Run with `pnpm exec supabase test db`. Everything is rolled back.
begin;

select plan(23);

grant smd_api to current_user;
do $$
begin
  execute format('grant usage on schema %s to smd_api', (select extnamespace::regnamespace from pg_extension where extname = 'pgtap'));
end
$$;

insert into auth.users (id) values
  ('00000000-0000-0000-0000-00000000ca01'),
  ('00000000-0000-0000-0000-00000000ca02'),
  ('00000000-0000-0000-0000-00000000ca03');
insert into app.profiles (user_id, role, disabled_at) values
  ('00000000-0000-0000-0000-00000000ca01', 'admin', null),
  ('00000000-0000-0000-0000-00000000ca02', 'viewer', null),
  ('00000000-0000-0000-0000-00000000ca03', 'admin', now());

-- Column rules.
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at, bound_cidr)
    values ('x', '00000000-0000-0000-0000-00000000ca01', now() + interval '1 day', '0.0.0.0/4')$$,
  '23514', null, 'a bound_cidr wider than /8 is refused by the table');
select throws_ok(
  $$insert into app.enrollment_tokens (token_hash, created_by, expires_at, bound_cidr)
    values ('x', '00000000-0000-0000-0000-00000000ca01', now() + interval '1 day', '2001:db8::/32')$$,
  '23514', null, 'an IPv6 bound_cidr is refused by the table');
select throws_ok(
  $$insert into app.agents (credential_hash, next_credential_hash) values ('a', 'b')$$,
  '23514', null, 'a pending credential hash needs its expiry');
select throws_ok(
  $$insert into app.agents (credential_hash, next_credential_hash, next_credential_expires_at)
    values ('same', 'same', now() + interval '10 minutes')$$,
  '23514', null, 'the pending credential must differ from the current one');

-- Issuing.
create temp table issued on commit drop as
  select * from app.issue_enrollment_token(
    repeat('a', 64), '00000000-0000-0000-0000-00000000ca01', 24, '10.20.0.0/16', 'lab host', 'req-issue-1');
select is((select count(*)::int from issued), 1, 'an admin can issue a token');
select is(
  (select bound_cidr::text from app.enrollment_tokens where token_hash = repeat('a', 64)),
  '10.20.0.0/16', 'the token stores its bound_cidr');
select ok(
  (select expires_at - created_at = interval '24 hours' from app.enrollment_tokens where token_hash = repeat('a', 64)),
  'it expires after the requested hours');
select is(
  (select details ->> 'bound_cidr' from app.audit_log where action = 'enrollment_token.issued' and request_id = 'req-issue-1'),
  '10.20.0.0/16', 'the issue is audited in the same transaction, with the request id');
select ok(
  (select not (details ? 'label') from app.audit_log where action = 'enrollment_token.issued' and request_id = 'req-issue-1'),
  'the label is never written to the audit log');
select throws_ok(
  $$select * from app.issue_enrollment_token(repeat('b', 64), '00000000-0000-0000-0000-00000000ca02', 24, '10.20.0.0/16', null, null)$$,
  '42501', null, 'a viewer cannot issue a token');
select throws_ok(
  $$select * from app.issue_enrollment_token(repeat('b', 64), '00000000-0000-0000-0000-00000000ca03', 24, '10.20.0.0/16', null, null)$$,
  '42501', null, 'a disabled admin cannot issue a token');
select throws_ok(
  $$select * from app.issue_enrollment_token(repeat('b', 64), '00000000-0000-0000-0000-00000000ca01', 0, '10.20.0.0/16', null, null)$$,
  '22023', null, 'zero hours is refused');
select throws_ok(
  $$select * from app.issue_enrollment_token(repeat('b', 64), '00000000-0000-0000-0000-00000000ca01', 169, '10.20.0.0/16', null, null)$$,
  '22023', null, 'more than 168 hours is refused');
select throws_ok(
  $$select * from app.issue_enrollment_token(repeat('b', 64), '00000000-0000-0000-0000-00000000ca01', 24, null, null, null)$$,
  '22023', null, 'a token without bound_cidr is refused');
select throws_ok(
  $$select * from app.issue_enrollment_token('not-a-digest', '00000000-0000-0000-0000-00000000ca01', 24, '10.20.0.0/16', null, null)$$,
  '22023', null, 'only a SHA-256 digest is accepted as the stored hash');

-- Revoking.
-- The token was created in this transaction (same now()); age it so that a revoke can move the expiry to now.
update app.enrollment_tokens set created_at = now() - interval '2 hours', expires_at = now() + interval '22 hours'
 where id = (select id from issued);
select is(
  app.revoke_enrollment_token((select id from issued), '00000000-0000-0000-0000-00000000ca01', 'req-revoke-1'),
  'revoked', 'an unused token can be revoked');
select ok(
  (select expires_at <= now() from app.enrollment_tokens where id = (select id from issued)),
  'revoking sets the expiry to now');
select is(
  app.revoke_enrollment_token((select id from issued), '00000000-0000-0000-0000-00000000ca01', 'req-revoke-2'),
  'already_expired', 'revoking again changes nothing');
select is(
  (select count(*)::int from app.audit_log where action = 'enrollment_token.revoked' and details ->> 'id' = (select id::text from issued)),
  1, 'only the real revocation is audited');
select is(
  app.revoke_enrollment_token('00000000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-00000000ca01', null),
  'not_found', 'an unknown token is not_found');
select throws_ok(
  $$select app.revoke_enrollment_token('00000000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-00000000ca02', null)$$,
  '42501', null, 'a viewer cannot revoke');

-- As the API role.
set local role smd_api;
select lives_ok(
  $$select * from app.issue_enrollment_token(repeat('c', 64), '00000000-0000-0000-0000-00000000ca01', 1, '10.30.0.0/24', null, null)$$,
  'smd_api can call the issue function');
select throws_ok(
  $$select app.require_active_admin('00000000-0000-0000-0000-00000000ca01')$$,
  '42501', null, 'smd_api cannot call the helper directly');
reset role;

select * from finish();
rollback;
