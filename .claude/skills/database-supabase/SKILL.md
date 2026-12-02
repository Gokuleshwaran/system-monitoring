---
name: database-supabase
description: Use when designing Supabase PostgreSQL schemas, migrations, indexes, RLS, retention, or database queries.
---

# Database and Supabase skill

## Non-negotiable identity rule

- `machines.ip_address` is the machine primary key using PostgreSQL `INET` where appropriate.
- No separate `machine_id` column or UUID machine key.
- Every machine-scoped table references `machines.ip_address`.
- Never silently update a machine's primary key when an IP changes. Current policy: new IP -> new machine record; old metrics remain tied to old IP.
- `agent_id` may identify an agent installation and is not machine identity.

## Design procedure

1. Read `CLAUDE.md` and `OPEN_DECISIONS.md`.
2. Present an ERD and data dictionary before writing migrations.
3. IP uniqueness is approved as a global IP-only key for a single organization (overlapping private ranges unsupported). Do not add a composite key without new approval.
4. Store canonical `INET` values; API strings use the canonical IPv4 text form (IPv6 deferred, but keep encoding safe).
5. Define foreign-key delete/update behavior explicitly. Avoid `ON UPDATE CASCADE` as a workaround for IP changes unless explicitly approved.
6. Add indexes for machine + timestamp queries, status lookups, and idempotency constraints.
7. Define UTC timestamp semantics.
8. Design batch idempotency and duplicate handling.
9. Estimate metric and process volume. The 30-day retention target requires cleanup and likely aggregation/partitioning decisions.
10. Separate high-frequency metrics from process snapshots if that improves query/storage behavior.
11. Create versioned SQL migrations; do not make undocumented manual schema edits.
12. Add tests for constraints, foreign keys, RLS, duplicate batches, IP change behavior, and retention jobs.

## Security

- Never expose service-role keys to browser or agent.
- Apply RLS where appropriate, while keeping server-side authorization checks.
- Scope machine visibility to approved user/team/organization ownership.
- Do not assume a globally unique private IP is safe for multi-tenant use.

## Unresolved

Approved model: wide per-sample metric rows (typed nullable columns), time-partitioned, 30-day raw retention via partition drop, hourly rollups; idempotency = unique batch ID + (ip, sample time); top-N process snapshots kept at 5-second resolution for 24 hours, then one per minute until 30 days; full inventory latest-only plus a rolling window (default 24h); two wide metric tables by cadence (2 s and 5 s) plus a 30-second per-device table; daily partitions via pg_cron and SQL functions; `ON DELETE RESTRICT` everywhere; single team with admin/viewer roles. Hourly rollups are kept 12 months, and machine status (offline at 45 s, stale at 24 h) is a derived `machine_status` view, not a stored column (both approved 2026-12-02). Application tables live in the `app` schema, which PostgREST does not expose. See `.claude/OPEN_DECISIONS.md` section L and `docs/database/` (the ERD and data dictionary were approved in SMD-11; tables are implemented one story at a time, starting with `machines` in SMD-12). Still open: the Express database access path, audit and closed-alert retention, and agent interval limits. Do not invent them without approval. Database tests are pgTAP files in `supabase/tests/database/`, run with `pnpm exec supabase test db`.
