-- SMD-67 (E6-5): tests for app.claim_agent_ip. Run with `pnpm exec supabase test db`; rolled back.
begin;

select plan(26);

insert into app.machines (ip_address, os_family, hostname) values ('10.60.0.5', 'windows', 'old-host');
insert into app.machines (ip_address, os_family) values ('10.60.0.99', 'linux');
insert into app.agents (agent_id, credential_hash, bound_cidr) values
  ('00000000-0000-0000-0000-00000000ea01', repeat('a', 64), '10.60.0.0/24'),
  ('00000000-0000-0000-0000-00000000ea02', repeat('b', 64), '10.60.0.0/24'),
  ('00000000-0000-0000-0000-00000000ea03', repeat('c', 64), null),
  ('00000000-0000-0000-0000-00000000ea04', repeat('d', 64), '10.60.0.0/24');
insert into app.machines (ip_address, os_family) values ('10.60.0.7', 'linux'), ('10.61.0.1', 'linux');
insert into app.agent_ip_history (agent_id, machine_ip, reason) values
  ('00000000-0000-0000-0000-00000000ea01', '10.60.0.5', 'enrollment'),
  ('00000000-0000-0000-0000-00000000ea02', '10.60.0.7', 'enrollment'),
  ('00000000-0000-0000-0000-00000000ea03', '10.61.0.1', 'enrollment');
update app.agents set status = 'revoked', revoked_at = now() where agent_id = '00000000-0000-0000-0000-00000000ea04';

-- Same IP: nothing happens.
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.5', null) ->> 'outcome', 'same', 'the same IP is a no-op');
select is((select count(*)::int from app.agent_ip_history where agent_id = '00000000-0000-0000-0000-00000000ea01'), 1, 'and writes nothing');

-- A new free IP inside the network: re-association.
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.6', 'req-move-1') ->> 'outcome', 'reassociated', 'a new free IP re-associates the agent');
select is((select os_family from app.machines where ip_address = '10.60.0.6'), 'windows', 'the new machine record copies os_family from the previous one');
select is((select hostname from app.machines where ip_address = '10.60.0.6'), null, 'and nothing else is invented');
select is((select hostname from app.machines where ip_address = '10.60.0.5'), 'old-host', 'the old machine record is untouched');
select ok((select ended_at is not null from app.agent_ip_history where machine_ip = '10.60.0.5' and agent_id = '00000000-0000-0000-0000-00000000ea01'), 'the old association is closed and kept');
select is((select reason from app.agent_ip_history where machine_ip = '10.60.0.6' and ended_at is null), 'ip_change', 'the new association opens with reason ip_change');
select is((select details ->> 'from_ip' || '>' || (details ->> 'to_ip') from app.audit_log where action = 'agent.reassociated' and request_id = 'req-move-1'), '10.60.0.5>10.60.0.6', 'the change is audited');

-- An existing record for the new IP is reused.
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.99', null) ->> 'outcome', 'reassociated', 'moving to an IP that already has a machine record works');
select is((select count(*)::int from app.machines where ip_address = '10.60.0.99'), 1, 'without a second record');
select is((select (details ->> 'new_machine_record')::boolean from app.audit_log where action = 'agent.reassociated' order by id desc limit 1), false, 'the audit says it was reused');

-- Refusals.
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.61.0.50', 'req-out') ->> 'outcome', 'ip_not_allowed', 'an IP outside the bound network is refused');
select is((select count(*)::int from app.machines where ip_address = '10.61.0.50'), 0, 'and no record is created');
select is((select details ->> 'reason' from app.audit_log where action = 'ip_claim.rejected' and request_id = 'req-out'), 'ip_not_allowed', 'the refusal is audited');
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.7', 'req-held') ->> 'outcome', 'ip_already_claimed', 'an IP held by another active agent is refused');
select is((select agent_id::text from app.agent_ip_history where machine_ip = '10.60.0.7' and ended_at is null), '00000000-0000-0000-0000-00000000ea02', 'and the holder keeps it');
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.8', null) ->> 'outcome', 'reassociated', 'a free IP is still available afterwards');
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea03', '10.60.0.30', null) ->> 'outcome', 'ip_not_allowed', 'an agent with no bound network is allowed no IP');
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea04', '10.60.0.31', null) ->> 'outcome', 'revoked', 'a revoked agent claims nothing');
select is(app.claim_agent_ip('00000000-0000-0000-0000-0000000000ff', '10.60.0.31', null) ->> 'outcome', 'revoked', 'an unknown agent claims nothing');

-- Audit volume: repeated refusals of the same kind within a minute write one row.
select app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.61.0.51', null);
select app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.61.0.52', null);
select is((select count(*)::int from app.audit_log where action = 'ip_claim.rejected' and details ->> 'reason' = 'ip_not_allowed' and actor_agent_id = '00000000-0000-0000-0000-00000000ea01'), 1, 'repeated refusals of one kind within a minute are one audit row');

-- Rate limit: 5 changes in 24 hours. Three have happened (.6, .99, .8); two more are allowed, the sixth is not.
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.10', null) ->> 'outcome', 'reassociated', 'the fourth change is allowed');
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.11', null) ->> 'outcome', 'reassociated', 'the fifth change is allowed');
select is(app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.12', 'req-rate') ->> 'outcome', 'rate_limited', 'the sixth change within 24 hours is refused');
select ok((app.claim_agent_ip('00000000-0000-0000-0000-00000000ea01', '10.60.0.12', null) ->> 'retry_after_seconds')::int between 1 and 86400, 'with a bounded retry delay');

select * from finish();
rollback;
