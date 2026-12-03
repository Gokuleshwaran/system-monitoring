-- SMD-21 (E2-12): index review.
-- Machine + time queries (latest sample, time ranges) are served by the primary keys
-- (machine_ip, sampled_at), idempotency by the primary and unique keys, and the one-open-alert and
-- one-active-agent rules by the partial unique indexes from earlier stories.
-- This migration adds what a review of the foreign keys found missing: with ON DELETE RESTRICT every
-- delete or key change on a parent row looks for child rows, which needs an index on the child column.
-- (agent_config_defaults has a single row, so it needs no index.) Partial indexes skip NULLs.
-- It also adds the two lookups the dashboard needs that no key covers: machine status and open alerts.
begin;

-- Status lookups (offline / stale scans by last heartbeat).
create index machines_last_heartbeat_idx on app.machines (last_heartbeat_at);

-- "Open alerts" list, newest first (open and acknowledged alerts).
create index alerts_open_idx on app.alerts (opened_at desc) where status <> 'cleared';

-- Foreign-key support.
create index agents_revoked_by_idx          on app.agents (revoked_by) where revoked_by is not null;
create index alerts_acknowledged_by_idx     on app.alerts (acknowledged_by) where acknowledged_by is not null;
create index agent_config_updated_by_idx    on app.agent_config (updated_by) where updated_by is not null;
create index audit_log_actor_user_idx       on app.audit_log (actor_user_id) where actor_user_id is not null;
create index audit_log_actor_agent_idx      on app.audit_log (actor_agent_id) where actor_agent_id is not null;
create index enrollment_tokens_created_by_idx on app.enrollment_tokens (created_by);
create index enrollment_tokens_used_by_agent_idx on app.enrollment_tokens (used_by_agent_id) where used_by_agent_id is not null;
create index ingest_batches_agent_idx       on app.ingest_batches (agent_id, received_at desc);
create index recommendations_rule_idx       on app.recommendations (rule_key);

commit;
