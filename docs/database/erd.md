# Database ERD

> **Status: design approved (Jira SMD-11, story E2-2, completed 2026-12-02; epic SMD-9). Implementation is in progress, one story at a time.** Implemented so far: `machines` and the `machine_status` view (SMD-12, migration `create_machines`). Every other table below is still a design and has no migration. Decisions 1-6, 9 and 10 are approved (2026-12-01 and 2026-12-02) and recorded in `.claude/OPEN_DECISIONS.md` (section L). Decisions 7, 8 and 11 are still open. They do not affect `machines`, but must be approved before the stories that need them: 7 before SMD-79 (database access layer), 8 before SMD-18 and SMD-20 (audit log and retention), 11 before SMD-16 (agent configuration).

See also: [data-dictionary.md](data-dictionary.md).

## Baseline (already approved)

From `.claude/OPEN_DECISIONS.md` (A, C, D, E, J, K):

- `machines.ip_address` (`INET`) is the machine primary key. There is **no `machine_id`**. Every machine-scoped table references `machines.ip_address`.
- Release 1 is a single organization with a global IP-only key. A second claim on an IP held by an active agent is rejected and audited.
- A new IP creates a new machine record. The old record and its history are kept, never migrated or merged. The re-association is audited.
- `agent_id` identifies an agent installation and its credential. It is not machine identity.
- Roles are `admin` and `viewer` in a single team. Enrollment uses admin-issued, one-time, expiring tokens.
- Metrics are wide per-sample rows (typed nullable columns, `NULL` means unavailable), time-partitioned, with 30-day raw retention by dropping partitions and hourly rollups for charts.
- Idempotency is a unique batch id plus `(machine_ip, sampled_at)`.
- One open alert per machine and rule. Alerts are acknowledge-only.
- No `ON UPDATE CASCADE` workaround. Migrations are versioned SQL only (Supabase CLI).

## Entity relationship diagram

```mermaid
erDiagram
  machines ||--o{ agent_ip_history : "has"
  agents ||--o{ agent_ip_history : "assigned to"
  enrollment_tokens }o--o| agents : "used by"
  profiles ||--o{ enrollment_tokens : "created by"
  machines ||--o{ metric_samples_fast : "samples (2s)"
  machines ||--o{ metric_samples_slow : "samples (5s)"
  machines ||--o{ metric_device_samples : "per-device (30s)"
  machines ||--o{ metric_rollups_hourly : "rollups"
  machines ||--o{ process_top_snapshots : "top processes"
  machines ||--o| process_inventory_current : "latest inventory"
  machines ||--o{ process_inventory_history : "rolling inventory"
  machines ||--o| machine_capabilities : "capabilities"
  machines ||--o| agent_config : "overrides"
  machines ||--o{ ingest_batches : "received"
  agents ||--o{ ingest_batches : "sent"
  machines ||--o{ alerts : "raised"
  alert_rules ||--o{ alerts : "defines"
  alerts ||--o{ recommendations : "explained by"
  machines ||--o{ recommendations : "about"
  machines ||--o{ audit_log : "referenced by"
  profiles ||--o{ alerts : "acknowledged by"

  machines {
    inet ip_address PK
    text hostname
    text os_family
    timestamptz last_heartbeat_at
  }
  agents {
    uuid agent_id PK
    text credential_hash
    text status
  }
  agent_ip_history {
    bigint id PK
    uuid agent_id FK
    inet machine_ip FK
    timestamptz assigned_at
    timestamptz ended_at
  }
  metric_samples_fast {
    inet machine_ip PK
    timestamptz sampled_at PK
    real cpu_pct
    bigint mem_used_bytes
  }
  alerts {
    bigint id PK
    inet machine_ip FK
    text rule_key FK
    text status
  }
```

## Relationship rules

| Rule                                  | How the schema enforces it                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| IP is the machine key                 | `machines.ip_address INET PRIMARY KEY`, with checks: IPv4, host address (`/32`), and not this-host, loopback, link-local, multicast or broadcast. |
| One active agent per IP               | Partial unique index on `agent_ip_history(machine_ip) WHERE ended_at IS NULL`.                                                                    |
| One active IP per agent               | Partial unique index on `agent_ip_history(agent_id) WHERE ended_at IS NULL`.                                                                      |
| IP change keeps history               | A new `machines` row is created. The old assignment is closed (`ended_at`). No update of `ip_address`, no cascade.                                |
| Every machine-scoped table references | `machine_ip INET NOT NULL REFERENCES machines(ip_address) ON DELETE RESTRICT` (no `ON UPDATE CASCADE`).                                           |
| Duplicate batches are harmless        | Sample tables are unique on `(machine_ip, sampled_at)`; replays use `ON CONFLICT DO NOTHING`. `ingest_batches` records `batch_id`.                |
| One open alert per machine and rule   | Partial unique index on `alerts(machine_ip, rule_key) WHERE status <> 'cleared'`.                                                                 |
| Viewers cannot write                  | RLS: write policies only for `admin`. Ingestion tables have no `authenticated` write policy.                                                      |
| 30-day raw retention                  | Daily partitions are dropped when their upper bound is older than 30 days (a job, not row deletes).                                               |

## Schema layout

- App tables live in a dedicated schema (for example `app`) that PostgREST does not expose. `public` stays empty.
- RLS is enabled on every table. Express connects with a server-only credential and enforces roles itself. RLS is a backstop for anything that uses the anon or authenticated keys.
- Time columns are `timestamptz` and are always UTC. See the data dictionary for what each timestamp means.

## Open decisions

Decisions 1-5 and 10 are **approved (2026-12-01)**. Decisions 6 and 9 are **approved (2026-12-02)**. Decisions 7, 8 and 11 are **still open**.

### SMD-11 sub-choices: options, recommendation, approval

| Sub-choice            | Options considered                     | Recommendation                     | Approval                                                                              |
| --------------------- | -------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------- |
| Partition granularity | daily, weekly, monthly                 | daily (cheap whole-partition drop) | Approved 2026-12-01: daily                                                            |
| Top-N process count   | 10, 20, 50                             | 20                                 | Approved 2026-12-01: 20                                                               |
| FK delete behavior    | RESTRICT, CASCADE, SET NULL            | RESTRICT (history never deleted)   | Approved 2026-12-01: RESTRICT                                                         |
| Rollup retention      | 90 days, 12 months, 24 months, forever | 12 months                          | Approved 2026-12-02: 12 months; no 5-minute rollup (raw is downsampled on query)      |
| Offline/stale status  | derived view, stored column            | derived view                       | Approved 2026-12-02: derived `machine_status` view; offline at 45 s, stale after 24 h |

1. **Top-N process history. Approved.** Capture stays at 5 s. Storage keeps 5 s resolution for 24 h, then 1 snapshot per minute up to 30 days (about 15 GB). This replaces the earlier 5 s x 30 days shape (about 1.04 billion rows, roughly 100-140 GB).
2. **Metric tables. Approved.** Two wide tables by cadence (`metric_samples_fast` 2 s, `metric_samples_slow` 5 s).
3. **Per-device detail. Approved.** Per-disk, per-NIC and per-GPU rows at 30 s instead of 5 s (about 6x larger).
4. **Partitioning. Approved.** Daily partitions managed by `pg_cron` plus SQL functions. Samples older than the retention window, or too far in the future, are rejected at the API (threshold set in the contracts story).
5. **Delete behavior. Approved.** `ON DELETE RESTRICT` everywhere. Machines are never deleted in release 1.
6. **Rollup retention. Approved (2026-12-02).** Hourly rollups are kept 12 months. No 5-minute rollup. Changed 2026-12-03 (API contract design, `docs/api/contracts.md` section 2.7): chart ranges of 7 days and longer are served from the hourly rollups (plus the incomplete current hour from raw samples), and ranges up to 24 hours are downsampled server-side from raw partitions.
7. **Database access path. Approved (2026-12-05, E7-1).** A direct Postgres connection through the pooler with a dedicated least-privilege role `smd_api`; writes only through SQL functions; no service-role key in the API. See `docs/api/backend-design.md` and `.claude/OPEN_DECISIONS.md` section R.
8. **Audit-log and closed-alert retention.** No value has been approved.
9. **Stale threshold. Approved (2026-12-02).** Status is derived, not stored. Offline at 45 s (three missed heartbeats, decision J), stale after 24 hours without a heartbeat.
10. **Meaning of top-N = 20. Approved.** About 20 rows per snapshot, as a deduplicated union of the top processes by CPU and by memory.
11. **Agent config limits.** Floor and ceiling values for server-driven intervals are not approved. The data dictionary leaves them as placeholders.

## Risks and known limitations

- IP-only identity: private ranges can repeat across networks (unsupported in release 1), DHCP can change addresses, and an old IP may later belong to a different device. These are documented limitations, not a reason to add a hidden machine key.
- Volume estimates are rough (about plus or minus 50%) and must be validated in E2-12 with a 100-agent load test.
- Nothing here has been run against a real database. That needs E2-1 (Supabase CLI, local stack, Docker).
