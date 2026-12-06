# Data dictionary

> **Status: design approved (Jira SMD-11, story E2-2, completed 2026-12-02).** Implemented so far: `machines` and the `machine_status` view (SMD-12). Every other table here is still a design: its columns, types and constraints are the agreed starting point and are finalized by its own story's migration. Decisions 1-6, 9 and 10 in [erd.md](erd.md) are approved; decisions 7, 8 and 11 are still open (see the status note there for which stories they affect).

Conventions:

- `INET` values are canonical IPv4 hosts. API strings use the canonical text form (`host(ip_address)`).
- All timestamps are `timestamptz`, UTC. `NULL` in a metric column means unavailable or unsupported, never zero.
- Foreign keys to `machines(ip_address)` use `ON DELETE RESTRICT` and no `ON UPDATE CASCADE`.
- No command lines, environment variables, user content or secrets are ever stored.

## Why null is allowed (per nullable column)

A nullable column is never a stand-in for zero. Every case below falls into one of four reasons.

| Reason                  | Meaning                                                                | Columns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unavailable/unsupported | The collector could not read it, or the platform or hardware lacks it. | All metric columns in `metric_samples_fast`, `metric_samples_slow`, `metric_device_samples` and `metric_rollups_hourly` (a failed collector must not fabricate a value; `load_avg_1` is also Linux only; GPU columns are null without NVIDIA); `machines`: `hostname`, `os_version`, `arch`, `cpu_model`, `cpu_logical_cores`, `ram_total_bytes`, `is_vm` (unknown); `process_top_snapshots`: `cpu_pct`, `mem_bytes`; `machine_capabilities`: `gpu_vendor`, `gpu_count`, `gpu_driver_version`; `agents`: `agent_version`. |
| Not yet happened        | The event has not occurred.                                            | `machines.last_heartbeat_at`; `agents`: `credential_rotated_at`, `revoked_at`, `revoked_by`, `last_seen_at`; `agent_ip_history.ended_at` (null = current); `enrollment_tokens`: `used_at`, `used_by_agent_id`; `alerts`: `acknowledged_at`, `acknowledged_by`, `cleared_at`, `cooldown_until`; `recommendations`: `alert_id`, `resolved_at`; `profiles.disabled_at`.                                                                                                                                                      |
| Not applicable          | The column belongs to a different kind of row or actor.                | `metric_device_samples` columns that do not apply to the row `kind`; `process_top_snapshots`: `cpu_rank` or `mem_rank` (one may be null, not both); `audit_log`: `actor_user_id`, `actor_agent_id`, `machine_ip`, `request_id`, `details`; `alert_rules`: `warning_threshold`, `critical_threshold` (for example GPU has no critical level).                                                                                                                                                                              |
| Optional/default        | Optional metadata, or "use the default".                               | `profiles.display_name`; `enrollment_tokens.label`; `ingest_batches`: `first_sample_at`, `last_sample_at` (empty batch); `recommendations.detail`; `agent_config`: every interval and `top_n` (null = use `agent_config_defaults`), `network_interface_override`.                                                                                                                                                                                                                                                         |

## Timestamp meanings

| Column         | Meaning                                                                             |
| -------------- | ----------------------------------------------------------------------------------- |
| `sampled_at`   | When the agent took the sample (agent clock, UTC). Preserved when replaying queues. |
| `captured_at`  | When the agent captured a process inventory.                                        |
| `received_at`  | When the API accepted the batch (server clock). Stored on `ingest_batches` only.    |
| `bucket_start` | Start of the hour for a rollup row (UTC, hour-aligned).                             |

Clock skew and out-of-order batches: partitions are chosen by `sampled_at`, so late batches land in the correct day. Samples outside the allowed window (older than retention, or too far in the future) are rejected at the API.

## Identity and access

### machines

**Implemented (SMD-12), as `app.machines`.** All application tables live in the `app` schema, which PostgREST does not expose.

| Column              | Type          | Constraints and notes                                                                                                                                                                                                                                                                                |
| ------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ip_address`        | `inet`        | **Primary key.** Checks: `family = 4`, `masklen = 32`, and not in `0.0.0.0/8`, `127.0.0.0/8` (loopback), `169.254.0.0/16` (link-local) or `224.0.0.0/4` (multicast), and not `255.255.255.255`. `inet` stores one canonical value: `10.0.0.5`, `10.0.0.5/32` and `010.000.000.005` are the same key. |
| `hostname`          | `text`        | Nullable, display metadata only. Never a key.                                                                                                                                                                                                                                                        |
| `os_family`         | `text`        | Check: `windows` or `linux`.                                                                                                                                                                                                                                                                         |
| `os_version`        | `text`        | Nullable.                                                                                                                                                                                                                                                                                            |
| `arch`              | `text`        | Nullable.                                                                                                                                                                                                                                                                                            |
| `cpu_model`         | `text`        | Nullable.                                                                                                                                                                                                                                                                                            |
| `cpu_logical_cores` | `smallint`    | Nullable, check `> 0`.                                                                                                                                                                                                                                                                               |
| `ram_total_bytes`   | `bigint`      | Nullable, check `> 0`.                                                                                                                                                                                                                                                                               |
| `is_vm`             | `boolean`     | Nullable (unknown).                                                                                                                                                                                                                                                                                  |
| `first_seen_at`     | `timestamptz` | Not null, default `now()`.                                                                                                                                                                                                                                                                           |
| `last_heartbeat_at` | `timestamptz` | Nullable. Updated by heartbeats. Heartbeats are not stored as rows.                                                                                                                                                                                                                                  |

No MAC address, serial number or machine GUID is stored (not approved).

**View `machine_status`** (derived, not stored): `online`, `offline` (no heartbeat for 45 s, decision J) or `stale` (no heartbeat for 24 hours, approved 2026-12-02). A machine with `last_heartbeat_at IS NULL` is `offline` until its first heartbeat.

### agents

**Implemented (SMD-13).** Triggers: a revoked agent cannot be reactivated, and revoking an agent closes its open `agent_ip_history` row (so the IP is free for a new agent).

| Column                  | Type          | Constraints and notes                                             |
| ----------------------- | ------------- | ----------------------------------------------------------------- |
| `agent_id`              | `uuid`        | Primary key, default `gen_random_uuid()`. Not a machine identity. |
| `credential_hash`       | `text`        | Not null. Hash or verifier only. Never the token.                 |
| `status`                | `text`        | Check: `active` or `revoked`.                                     |
| `enrolled_at`           | `timestamptz` | Not null, default `now()`.                                        |
| `credential_rotated_at` | `timestamptz` | Nullable.                                                         |
| `revoked_at`            | `timestamptz` | Nullable. Check: not null exactly when `status = 'revoked'`.      |
| `revoked_by`            | `uuid`        | Nullable, references `profiles(user_id)`.                         |
| `agent_version`         | `text`        | Nullable.                                                         |
| `last_seen_at`          | `timestamptz` | Nullable.                                                         |

### agent_ip_history

**Implemented (SMD-13).** Records which agent held which machine IP over time. This is the audit trail for IP changes. The open row (`ended_at IS NULL`) is the agent's current IP; `agents` has no IP column. A revoked agent cannot be given a new open row.

| Column        | Type          | Constraints and notes                                      |
| ------------- | ------------- | ---------------------------------------------------------- |
| `id`          | `bigint`      | Primary key (identity).                                    |
| `agent_id`    | `uuid`        | Not null, references `agents` (RESTRICT).                  |
| `machine_ip`  | `inet`        | Not null, references `machines(ip_address)` (RESTRICT).    |
| `assigned_at` | `timestamptz` | Not null, default `now()`.                                 |
| `ended_at`    | `timestamptz` | Nullable. Check: `ended_at >= assigned_at`.                |
| `reason`      | `text`        | Check: `enrollment`, `ip_change`, `reinstall` or `manual`. |

Indexes: unique partial on `(machine_ip) WHERE ended_at IS NULL` (one active agent per IP) and on `(agent_id) WHERE ended_at IS NULL`.

### enrollment_tokens

**Implemented (SMD-13).** The view `valid_enrollment_tokens` returns only unused, unexpired tokens; redemption must look tokens up there.

| Column             | Type          | Constraints and notes                                                    |
| ------------------ | ------------- | ------------------------------------------------------------------------ |
| `id`               | `uuid`        | Primary key.                                                             |
| `token_hash`       | `text`        | Not null, unique. The token itself is never stored.                      |
| `created_by`       | `uuid`        | Not null, references `profiles(user_id)`.                                |
| `created_at`       | `timestamptz` | Not null, default `now()`.                                               |
| `expires_at`       | `timestamptz` | Not null, check `> created_at`.                                          |
| `used_at`          | `timestamptz` | Nullable. Check: `used_at <= expires_at`.                                |
| `used_by_agent_id` | `uuid`        | Nullable, references `agents`. Check: set exactly when `used_at` is set. |
| `label`            | `text`        | Nullable note for the admin.                                             |

### profiles

**Implemented (SMD-13), with policies since SMD-19.** Everyone reads their own row; admins read every row and may create profiles and change `role`, `display_name` and `disabled_at`. A disabled profile has no role.

| Column         | Type          | Constraints and notes                                |
| -------------- | ------------- | ---------------------------------------------------- |
| `user_id`      | `uuid`        | Primary key, references `auth.users(id)` (RESTRICT). |
| `role`         | `text`        | Not null. Check: `admin` or `viewer`.                |
| `display_name` | `text`        | Nullable.                                            |
| `created_at`   | `timestamptz` | Not null, default `now()`.                           |
| `disabled_at`  | `timestamptz` | Nullable.                                            |

## Ingestion

### ingest_batches

**Implemented (SMD-14).** Jira calls this table `metric_batches`; the approved dictionary name is used.

Idempotency ledger. Kept for about 48 hours, because the agent queue holds at most 24 hours. Duplicate samples are also prevented by the sample tables' own keys.

| Column                   | Type          | Constraints and notes                           |
| ------------------------ | ------------- | ----------------------------------------------- |
| `batch_id`               | `uuid`        | Primary key (generated by the agent).           |
| `agent_id`               | `uuid`        | Not null, references `agents`.                  |
| `machine_ip`             | `inet`        | Not null, references `machines(ip_address)`.    |
| `received_at`            | `timestamptz` | Not null, default `now()`. Indexed for purging. |
| `first_sample_at`        | `timestamptz` | Nullable.                                       |
| `last_sample_at`         | `timestamptz` | Nullable.                                       |
| `sample_count`           | `integer`     | Not null, check `>= 0`.                         |
| `process_snapshot_count` | `integer`     | Not null, check `>= 0`.                         |

## Metrics (partitioned daily by `sampled_at`)

**Implemented (SMD-14):** the three sample tables below. Partitions are named like `metric_samples_fast_p20261201` (UTC days). Primary keys include the partition key. Retention drops whole partitions (SMD-20). `app.create_daily_partitions(table, from, to)` creates partitions idempotently, enables RLS on each and revokes client access; a sample for a day without a partition fails with SQLSTATE 23514. `mem_used_pct` is checked `0..100`, which is how "RAM used above RAM total" is rejected (the total is not stored per sample). The rollup table arrives with SMD-20.

### metric_samples_fast (CPU and RAM, 2 s)

| Column            | Type          | Constraints and notes                        |
| ----------------- | ------------- | -------------------------------------------- |
| `machine_ip`      | `inet`        | PK part 1, references `machines` (RESTRICT). |
| `sampled_at`      | `timestamptz` | PK part 2, partition key.                    |
| `cpu_pct`         | `real`        | Nullable, check `0..100`.                    |
| `cpu_user_pct`    | `real`        | Nullable, check `0..100`.                    |
| `cpu_system_pct`  | `real`        | Nullable, check `0..100`.                    |
| `load_avg_1`      | `real`        | Nullable (Linux only), check `>= 0`.         |
| `mem_used_bytes`  | `bigint`      | Nullable, check `>= 0`.                      |
| `mem_used_pct`    | `real`        | Nullable, check `0..100`.                    |
| `swap_used_bytes` | `bigint`      | Nullable, check `>= 0`.                      |

### metric_samples_slow (GPU, disk and network totals, 5 s)

| Column               | Type          | Constraints and notes                                       |
| -------------------- | ------------- | ----------------------------------------------------------- |
| `machine_ip`         | `inet`        | PK part 1, references `machines`.                           |
| `sampled_at`         | `timestamptz` | PK part 2, partition key.                                   |
| `gpu_util_pct`       | `real`        | Nullable (NULL when unsupported), check `0..100`.           |
| `gpu_mem_used_bytes` | `bigint`      | Nullable, check `>= 0`.                                     |
| `gpu_temp_c`         | `real`        | Nullable, check `-50..150`.                                 |
| `gpu_power_w`        | `real`        | Nullable, check `>= 0`.                                     |
| `disk_read_bps`      | `bigint`      | Nullable, check `>= 0`.                                     |
| `disk_write_bps`     | `bigint`      | Nullable, check `>= 0`.                                     |
| `disk_used_pct_max`  | `real`        | Nullable. Fullest volume, used by the disk alert. `0..100`. |
| `net_rx_bps`         | `bigint`      | Nullable, check `>= 0`.                                     |
| `net_tx_bps`         | `bigint`      | Nullable, check `>= 0`.                                     |

### metric_device_samples (per disk, NIC and GPU, 30 s)

| Column           | Type          | Constraints and notes                                      |
| ---------------- | ------------- | ---------------------------------------------------------- |
| `machine_ip`     | `inet`        | PK part 1, references `machines`.                          |
| `sampled_at`     | `timestamptz` | PK part 2, partition key.                                  |
| `kind`           | `text`        | PK part 3. Check: `disk`, `nic` or `gpu`.                  |
| `device`         | `text`        | PK part 4. Volume, interface or GPU index. Length cap 128. |
| `used_bytes`     | `bigint`      | Nullable. Disk.                                            |
| `total_bytes`    | `bigint`      | Nullable. Disk.                                            |
| `read_bps`       | `bigint`      | Nullable. Disk.                                            |
| `write_bps`      | `bigint`      | Nullable. Disk.                                            |
| `rx_bps`         | `bigint`      | Nullable. NIC.                                             |
| `tx_bps`         | `bigint`      | Nullable. NIC.                                             |
| `util_pct`       | `real`        | Nullable. GPU. `0..100`.                                   |
| `mem_used_bytes` | `bigint`      | Nullable. GPU.                                             |
| `temp_c`         | `real`        | Nullable. GPU.                                             |

### metric_rollups_hourly

**Implemented (SMD-20).** Adds `cpu_min`, `mem_min` and `gpu_min` to the shape below (the acceptance criterion asks for avg, min and max). `sample_count` is the number of raw rows (fast plus slow) used for the hour. Only hours that have raw data get a row, and a metric a machine never reported stays NULL.

Not partitioned (small). Retention 12 months (approved 2026-12-02). Serves chart ranges of 7 days and longer (changed 2026-12-03, see `docs/api/contracts.md` section 2.7: the incomplete current hour is appended from raw samples); ranges up to 24 hours are downsampled from raw samples.

| Column                                    | Type          | Constraints and notes                  |
| ----------------------------------------- | ------------- | -------------------------------------- |
| `machine_ip`                              | `inet`        | PK part 1, references `machines`.      |
| `bucket_start`                            | `timestamptz` | PK part 2. Check: hour-aligned.        |
| `sample_count`                            | `integer`     | Not null, check `> 0`.                 |
| `cpu_avg`, `cpu_max`, `cpu_p95`           | `real`        | Nullable.                              |
| `mem_avg`, `mem_max`                      | `real`        | Nullable.                              |
| `gpu_avg`, `gpu_max`                      | `real`        | Nullable (unsupported GPUs stay null). |
| `disk_used_pct_max`                       | `real`        | Nullable.                              |
| `disk_read_bps_avg`, `disk_write_bps_avg` | `bigint`      | Nullable.                              |
| `net_rx_bps_avg`, `net_tx_bps_avg`        | `bigint`      | Nullable.                              |

The rollup job is idempotent (an upsert per machine and hour).

## Processes

### process_top_snapshots (partitioned daily by `sampled_at`)

**Implemented (SMD-15).** Jira calls this `process_snapshots_top`; the approved dictionary name is used. A trigger rejects a rank above the machine's top-N (`app.top_n_for(ip)`, default 20; SMD-16 makes it per-machine), and a check caps any rank at 50, the largest configurable N.

Top processes by CPU and by memory, as a deduplicated union per snapshot (about 20 rows; see open decision 10).

| Column       | Type          | Constraints and notes                                                     |
| ------------ | ------------- | ------------------------------------------------------------------------- |
| `machine_ip` | `inet`        | PK part 1, references `machines`.                                         |
| `sampled_at` | `timestamptz` | PK part 2, partition key.                                                 |
| `pid`        | `integer`     | PK part 3, check `> 0`.                                                   |
| `name`       | `text`        | Not null, length cap 255. Executable name only, never a command line.     |
| `cpu_pct`    | `real`        | Nullable, check `>= 0`.                                                   |
| `mem_bytes`  | `bigint`      | Nullable, check `>= 0`.                                                   |
| `cpu_rank`   | `smallint`    | Nullable, check `>= 1`.                                                   |
| `mem_rank`   | `smallint`    | Nullable, check `>= 1`. Check: at least one of the two ranks is not null. |

Retention shape (approved 2026-12-01): 5 s resolution for 24 h, then one snapshot per minute until 30 days.

### process_inventory_current

**Implemented (SMD-15).** A trigger keeps the newest inventory: a late or replayed older capture never overwrites it. `app.process_list_is_valid()` allows only the keys `pid`, `name`, `cpu_pct`, `mem_bytes` and `started_at` (so a command line or environment cannot be stored), and `process_count` must equal the array length.

| Column          | Type          | Constraints and notes                                                                    |
| --------------- | ------------- | ---------------------------------------------------------------------------------------- |
| `machine_ip`    | `inet`        | Primary key, references `machines`.                                                      |
| `captured_at`   | `timestamptz` | Not null.                                                                                |
| `process_count` | `integer`     | Not null, check `0..5000`.                                                               |
| `processes`     | `jsonb`       | Not null. Check: JSON array. Items: `pid`, `name`, `cpu_pct`, `mem_bytes`, `started_at`. |

One row per machine, replaced on every inventory (about every 30 s). A process is identified by `(pid, started_at)`, because PIDs are reused.

### process_inventory_history

**Implemented (SMD-15).** The window is `retention_settings.inventory_history_hours` (singleton row, default 24, range 1 to 168); the purge job is SMD-20.

Same columns as `process_inventory_current`, primary key `(machine_ip, captured_at)`, partitioned daily. Default window 24 h (configurable).

## Configuration

### machine_capabilities

**Implemented (SMD-16).** `gpu_supported boolean` was replaced by `gpu_status` (`supported`, `unsupported` or `permission_denied`, default `unsupported`), so an unsupported or unreadable GPU is explicit. A check allows `supported` only for vendor `NVIDIA` with at least one GPU (release 1).

| Column               | Type          | Constraints and notes                              |
| -------------------- | ------------- | -------------------------------------------------- |
| `machine_ip`         | `inet`        | Primary key, references `machines`.                |
| `gpu_supported`      | `boolean`     | Not null, default false. NVIDIA only in release 1. |
| `gpu_vendor`         | `text`        | Nullable.                                          |
| `gpu_count`          | `smallint`    | Nullable, check `>= 0`.                            |
| `gpu_driver_version` | `text`        | Nullable.                                          |
| `has_load_average`   | `boolean`     | Not null, default false.                           |
| `detected_at`        | `timestamptz` | Not null, default `now()`.                         |

### agent_config_defaults (single row) and agent_config (per machine)

**Implemented (SMD-16).** Adds `queue_max_bytes` (default 100 MB) and `queue_max_age_hours` (default 24) per decision G. A view `effective_agent_config` returns each machine's override or default plus `effective_version`. `config_version` and `updated_at` change only on a real change, so the agent can detect it via heartbeat. `app.top_n_for(ip)` reads `top_n` and drives the process rank limit.

| Column                             | Type                  | Notes                                                                                       |
| ---------------------------------- | --------------------- | ------------------------------------------------------------------------------------------- |
| `machine_ip` (`agent_config` only) | `inet`                | Primary key, references `machines`. The defaults table has a boolean singleton key instead. |
| `cpu_mem_interval_s`               | `integer`             | Default 2. Null in `agent_config` means use the default.                                    |
| `slow_interval_s`                  | `integer`             | Default 5.                                                                                  |
| `device_interval_s`                | `integer`             | Approved default 30 (decision 3).                                                           |
| `batch_interval_s`                 | `integer`             | Default 5.                                                                                  |
| `heartbeat_interval_s`             | `integer`             | Default 15.                                                                                 |
| `top_process_interval_s`           | `integer`             | Default 5.                                                                                  |
| `inventory_interval_s`             | `integer`             | Default 30.                                                                                 |
| `top_n`                            | `smallint`            | Approved default 20.                                                                        |
| `network_interface_override`       | `text`                | Nullable. Admin override of the interface used to pick the reported IP.                     |
| `config_version`                   | `integer`             | Not null, default 1. Incremented on change, acknowledged via heartbeat.                     |
| `updated_at`, `updated_by`         | `timestamptz`, `uuid` | `updated_by` references `profiles`.                                                         |

Floors and ceilings (approved 2026-12-03, in seconds): CPU/RAM 1-30, slow 2-60, per-device 10-300, batch 2-60, heartbeat 5-15 (the ceiling is the default because offline is 45 s without a heartbeat), top processes 5-60, inventory 10-300; `top_n` 5-50. The same checks apply to the defaults and the overrides.

## Alerts and recommendations

### alert_rules

**Implemented (SMD-17).** The five default rules are inserted by the migration (every environment needs them). The `offline` rule stores its 45 s threshold as `critical_threshold` (offline is treated as critical). A check requires `warning_threshold < critical_threshold` when both are set.

| Column               | Type       | Notes                                                                    |
| -------------------- | ---------- | ------------------------------------------------------------------------ |
| `rule_key`           | `text`     | Primary key: `cpu_high`, `ram_high`, `disk_high`, `gpu_high`, `offline`. |
| `metric`             | `text`     | Not null.                                                                |
| `warning_threshold`  | `real`     | Nullable.                                                                |
| `critical_threshold` | `real`     | Nullable (GPU has a warning level only).                                 |
| `window_seconds`     | `integer`  | Not null, check `>= 0`.                                                  |
| `clear_points`       | `smallint` | Not null, default 5 (hysteresis).                                        |
| `cooldown_seconds`   | `integer`  | Not null, default 900.                                                   |
| `enabled`            | `boolean`  | Not null, default true.                                                  |

Seed values come from decision J: CPU and RAM 85 and 95 over 300 s; disk 85 and 95 with no window; GPU warning at 90 over 300 s; offline after 3 missed heartbeats (45 s). Thresholds are tunable. Per-machine overrides are not approved.

### alerts

**Implemented (SMD-17).** `acknowledged` is still an open alert: the unique index covers every non-cleared status. Checks keep `status`, `acknowledged_at/by` and `cleared_at` consistent, and `evidence` must be a non-empty JSON object. The 15-minute cooldown after a clear is stored in `cooldown_until` but enforced by the analysis service, not the database (a new alert must be insertable right after a clear).

| Column            | Type          | Constraints and notes                          |
| ----------------- | ------------- | ---------------------------------------------- |
| `id`              | `bigint`      | Primary key (identity).                        |
| `machine_ip`      | `inet`        | Not null, references `machines` (RESTRICT).    |
| `rule_key`        | `text`        | Not null, references `alert_rules`.            |
| `severity`        | `text`        | Check: `warning` or `critical`.                |
| `status`          | `text`        | Check: `open`, `acknowledged` or `cleared`.    |
| `opened_at`       | `timestamptz` | Not null, default `now()`.                     |
| `acknowledged_at` | `timestamptz` | Nullable. Set with `acknowledged_by`.          |
| `acknowledged_by` | `uuid`        | Nullable, references `profiles`.               |
| `cleared_at`      | `timestamptz` | Nullable. Set when `status = 'cleared'`.       |
| `cooldown_until`  | `timestamptz` | Nullable.                                      |
| `evidence`        | `jsonb`       | Not null. The values that triggered the alert. |

Indexes: unique partial on `(machine_ip, rule_key) WHERE status <> 'cleared'` (one open alert per machine and rule); `(machine_ip, opened_at DESC)`.

### recommendations

**Implemented (SMD-17).** `alert_id` is optional; when set, a composite foreign key `(alert_id, machine_ip)` guarantees the alert belongs to the same machine. `rule_key` references `alert_rules`.

| Column        | Type          | Constraints and notes                                          |
| ------------- | ------------- | -------------------------------------------------------------- |
| `id`          | `bigint`      | Primary key (identity).                                        |
| `machine_ip`  | `inet`        | Not null, references `machines` (RESTRICT).                    |
| `alert_id`    | `bigint`      | Nullable, references `alerts`.                                 |
| `rule_key`    | `text`        | Not null.                                                      |
| `title`       | `text`        | Not null.                                                      |
| `detail`      | `text`        | Nullable.                                                      |
| `evidence`    | `jsonb`       | Not null. Recommendations always show the triggering evidence. |
| `created_at`  | `timestamptz` | Not null, default `now()`.                                     |
| `resolved_at` | `timestamptz` | Nullable. Set when the condition clears.                       |

No remediation is ever executed. Recommendations are read-only advice.

## Audit

### audit_log

**Implemented (SMD-18).** Append-only: `UPDATE`, `DELETE` and `TRUNCATE` are blocked by triggers for every role (including the table owner), and the application role `service_role` is granted only `SELECT` and `INSERT`. `app.write_audit_event()` is the one place that writes a row. The actor columns must agree with `actor_type`, `action` must look like `noun.verb`, and `details` must be a JSON object with no secret-looking key (token, credential, password, api key, authorization, cookie, session and similar) at any depth. The check inspects keys, not values, so callers must never put a secret in details. The code that calls the function on enrollment, revocation, rejected IP claims and re-association is E6-12.

| Column           | Type          | Constraints and notes                                                                                                                                     |
| ---------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`             | `bigint`      | Primary key (identity).                                                                                                                                   |
| `occurred_at`    | `timestamptz` | Not null, default `now()`.                                                                                                                                |
| `actor_type`     | `text`        | Check: `user`, `agent` or `system`.                                                                                                                       |
| `actor_user_id`  | `uuid`        | Nullable, references `profiles`.                                                                                                                          |
| `actor_agent_id` | `uuid`        | Nullable, references `agents`.                                                                                                                            |
| `action`         | `text`        | Not null. For example `token.issued`, `agent.enrolled`, `agent.revoked`, `agent.reassociated`, `ip_claim.rejected`, `alert.acknowledged`, `role.changed`. |
| `machine_ip`     | `inet`        | Nullable, references `machines` (RESTRICT).                                                                                                               |
| `request_id`     | `text`        | Nullable. Correlates with API request ids.                                                                                                                |
| `details`        | `jsonb`       | Nullable. Never contains tokens, credentials or other secrets.                                                                                            |

## Retention and jobs

**Implemented (SMD-20)** as SQL functions that return a count and are scheduled with `pg_cron` (UTC) through a logging runner, `app.run_maintenance_job(job, now)`. The runner executes one job inside an exception block: on success it logs `ok` in `app.maintenance_log`; on failure the job's changes are rolled back, the error is logged as `failed`, and nothing is raised, so the next schedule retries (every job is idempotent).

| Job (function)            | Schedule (UTC) | Does                                                                                                                                                                                                              |
| ------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `maintain_partitions`     | daily 00:05    | Creates today and the next 3 days of partitions for all five partitioned tables. Also run once by the migration.                                                                                                  |
| `drop_expired_partitions` | daily 00:20    | Drops daily partitions whose upper bound is older than 30 days (inventory history: the configured window) and deletes inventory rows older than the window.                                                       |
| `thin_top_snapshots`      | hourly :25     | Keeps one top-process snapshot per machine and minute (the first) in the 24-48 hour window.                                                                                                                       |
| `rollup_hourly`           | hourly :05     | Upserts rollups for the completed hours of the last 3 hours (never the current hour).                                                                                                                             |
| `purge_ingest_batches`    | hourly :35     | Deletes batches received more than 48 hours ago.                                                                                                                                                                  |
| `purge_old_rollups`       | daily 00:40    | Deletes rollups older than 12 months.                                                                                                                                                                             |
| `purge_maintenance_log`   | daily 00:45    | Deletes job log rows older than 30 days.                                                                                                                                                                          |
| `purge_closed_alerts`     | daily 00:50    | Deletes the recommendations linked to cleared alerts, then the cleared alerts, whose `cleared_at` is older than `retention_settings.closed_alert_days` (SMD-172). Open and acknowledged alerts are never deleted. |

Machines, agents, alert rules, open or acknowledged alerts and the audit log are never deleted by these jobs. Closed alerts (and the recommendations linked to them) are purged only by `purge_closed_alerts`, after 45 days by default (`retention_settings.closed_alert_days`, 7 to 365). Recommendations that are not linked to an alert are not purged. The audit log is approved at 12 months, but it is append-only for every role, so no purge job exists for it yet.

Jobs are SQL functions scheduled with `pg_cron`. Each takes a `p_now timestamptz` parameter (default `now()`), so tests can fake the clock.

| Job                        | Frequency | Action                                                                          |
| -------------------------- | --------- | ------------------------------------------------------------------------------- |
| Create partitions          | daily     | Create the next few days of partitions for every partitioned table.             |
| Drop raw metric partitions | daily     | Drop partitions whose upper bound is older than 30 days.                        |
| Hourly rollups             | hourly    | Upsert one row per machine for the last completed hour.                         |
| Purge `ingest_batches`     | hourly    | Delete rows older than 48 hours.                                                |
| Purge inventory history    | hourly    | Drop partitions or delete rows older than the configured window (default 24 h). |
| Purge old rollups          | daily     | Delete rollup rows older than 12 months.                                        |

## Row-level security summary

**Implemented (SMD-19).** The table below is what the policies enforce for the `authenticated` role. `app.is_admin()` and `app.is_member()` read the caller's profile (a disabled profile counts as no role). `anon` has no privilege on anything. Signed-in users never get DELETE or TRUNCATE, never read `credential_hash` or `token_hash` (column-level grants), and never write metrics, processes or machines (ingestion uses the server credential). Admins acknowledge alerts (recording themselves), issue and relabel enrollment tokens, revoke agents, tune alert rules, change agent configuration and the retention window, and manage profiles. Viewers also read alert rules and machine capabilities. `service_role` is granted only the audit log (append-only) here; its other privileges depend on decision 7 (E7-3).

| Tables                                                    | `viewer`  | `admin`                      | Notes                                                     |
| --------------------------------------------------------- | --------- | ---------------------------- | --------------------------------------------------------- |
| `machines`, metrics, processes, alerts, recommendations   | read      | read, and acknowledge alerts | Writes by ingestion go through the server credential.     |
| `profiles`, `agents`, `enrollment_tokens`, `agent_config` | no access | read and write               | Token and credential hashes are never exposed to viewers. |
| `audit_log`                                               | no access | read only                    | Append-only for everyone.                                 |
| `ingest_batches`, `agent_ip_history`                      | no access | read only                    | Written by the server only.                               |

Express enforces roles itself. RLS is a backstop, and the app schema is not exposed through PostgREST.

## Indexes (SMD-21)

Machine + time queries are served by the primary keys `(machine_ip, sampled_at)` (latest sample per machine, time ranges, and `ON CONFLICT` replays); idempotency by the primary and unique keys; the one-active-agent and one-open-alert rules by partial unique indexes. SMD-21 added `machines(last_heartbeat_at)` for status lookups, `alerts(opened_at desc) WHERE status <> 'cleared'` for the open-alerts list, and an index under every foreign key that lacked one (`ON DELETE RESTRICT` makes a parent delete look for child rows). A test fails if a new foreign key has no supporting index. The tests are structural; speed against the 100-agent target is not yet measured.

## Volume estimate (100 agents, 30 days, rough)

| Data                                                   | Rows               | Size             |
| ------------------------------------------------------ | ------------------ | ---------------- |
| `metric_samples_fast` (2 s)                            | about 130 M        | about 16 GB      |
| `metric_samples_slow` (5 s)                            | about 52 M         | about 8 GB       |
| `metric_device_samples` (30 s, about 6 devices)        | about 52 M         | about 5 GB       |
| `process_top_snapshots`, as approved (5 s x 20 x 30 d) | about 1.04 billion | about 100-140 GB |
| `process_top_snapshots`, 5 s for 24 h then 1/min       | about 120 M        | about 15 GB      |
| `process_top_snapshots`, 30 s x 20 x 30 d              | about 173 M        | about 22 GB      |
| `process_inventory_history` (24 h)                     | about 288 k        | about 2 GB       |
| `ingest_batches` (48 h)                                | about 3.5 M        | about 0.4 GB     |

Approved design: about 165 GB in total. With the approved top-N change: about 45 GB. Estimates are rough (plus or minus 50%) and must be validated in E2-12.

## Analytics additions (E9-2 and E9-4, migrations 20261206100000 and 20261206110000)

| Table or column                                                             | Notes                                                                                                                                                                                         |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert_rules.version`, `updated_at`, `updated_by`                           | Version is bumped by a trigger on every real change; `updated_by` is set by `app.update_alert_rule`.                                                                                          |
| `alert_rules.subject_kind`                                                  | `machine`, `volume` or `gpu`: what one alert is about. `disk_high` now uses metric `disk_used_pct` per volume.                                                                                |
| `alerts.subject`                                                            | `''` machine-wide; volume name; GPU index. Unique key of a non-cleared alert is `(machine_ip, rule_key, subject)`.                                                                            |
| `alerts.rule_version`, `peak_severity`, `clear_streak`, `last_evaluated_at` | Rule version at opening; highest severity reached (trigger-maintained, used by the cooldown bypass); offline-rule counters.                                                                   |
| `alert_events`                                                              | Append-only history of an alert (`opened`, `escalated`, `deescalated`, `acknowledged`, `ack_reset`, `cleared`, `suppressed_rebreach`), deleted with its alert. No role can write it directly. |
| `recommendations.severity`, `superseded_by`                                 | One per alert and severity; a newer one supersedes the older.                                                                                                                                 |
| `agents.last_queue_depth`, `last_queue_oldest_at`                           | Written by `app.record_agent_queue` from the heartbeat.                                                                                                                                       |
| `evaluator_lease`                                                           | One row; `app.acquire_evaluator_lease` and `app.release_evaluator_lease` are the only ways to change it.                                                                                      |
