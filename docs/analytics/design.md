# Analytics design gate (E9-1, SMD-113): evaluation, alert lifecycle and recommendations

> **Status: approved by the owner on 2026-12-06 (all recommendations).** Recorded in `.claude/OPEN_DECISIONS.md` section V. It follows the format of `CLAUDE.md` section 13: baseline, open decisions, options with a recommendation, consolidated changes, how the stories change, and the approval that was requested (section 9). **Nothing here is built yet:** the schema changes arrive as new migrations with E9-2, and the data dictionary and ERD are updated in that story, when the tables exist.

## 1. Agreed baseline

Decisions already approved (`.claude/OPEN_DECISIONS.md` sections G, I, J, E, `CLAUDE.md` sections 6 and 7):

- Two severities, **warning** and **critical**. CPU and RAM: warning at 85% or more, critical at 95% or more, **sustained 5 minutes**. Disk: warning 85%, critical 95%, **no window**. GPU: warning at 90% **sustained 5 minutes** (NVIDIA only). Offline: **3 missed heartbeats (45 s)**.
- An alert **clears after 5 consecutive points below threshold**. **One open alert per machine and rule**. **15-minute cooldown** after a clear.
- Alerts are **acknowledge only and in-app** (no mute, escalation, email or Slack). Recommendations are **rule-based**, show their evidence, and **nothing is ever remediated automatically**. AI is out of release 1.
- **Missing or unavailable data is never 0**, never fabricated, and never closes an alert by itself. Thresholds are **read from the database**, not hard-coded. Every alert stores the values and window that triggered it. Recommendations show process **names only**, never command lines.

What exists in `main` today (read from the code, 2026-12-06):

| Piece                                                                                                                                                                                                | State                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tables `alert_rules` (five rules seeded with the decision J defaults), `alerts`, `recommendations` (E2-8)                                                                                            | Exist. `alerts` has **no subject** and a unique index on `(machine_ip, rule_key)` among non-cleared rows; it has `cooldown_until` and `evidence`; no history of severity changes |
| Reads D7 to D12 (alerts, recommendations, **alert rules**) and the acknowledge write D9 (E7-12)                                                                                                      | Served, tested. S5 (tune a rule) is in the contract and not served                                                                                                               |
| Samples: `metric_samples_fast` (CPU, RAM, 2 s default), `metric_samples_slow` (GPU, disk and network totals, 5 s), `metric_device_samples` (per disk, NIC, GPU, 30 s), `process_top_snapshots` (5 s) | Stored and retained (30 days; top processes 5 s for 24 h, then one a minute)                                                                                                     |
| `machines.last_heartbeat_at`, `machine_status` (45 s offline, 24 h stale), `agent_ip_history`, `machine_capabilities.gpu_status`                                                                     | Maintained by heartbeat (E7-8). The heartbeat does **not** store the agent's queue depth                                                                                         |
| **Anything that creates, updates or clears an alert or a recommendation**                                                                                                                            | **Does not exist.** So the alerts and recommendations pages of the dashboard (E8-14, E8-15) would always be empty                                                                |
| pg_cron jobs for retention (SQL functions with a `p_now` parameter, logged runner `run_maintenance_job`)                                                                                             | Exist: the precedent for "logic in SQL, tested with a fake clock"                                                                                                                |

## 2. Decisions still open

The ten items of the epic (SMD-112), plus five found while reading the code (A to E):

| #   | Open decision                                           | Recommendation in one line                                                                                                                                |
| --- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | What a "point" is, and how often the engine evaluates   | 15-second buckets evaluated every 15 s; 20 buckets sustained, 5 buckets to clear; a bucket value tolerates slower sampling                                |
| 2   | What "sustained" means                                  | **Every** bucket of the window at or above the threshold; a missing bucket means "not proven", never "0"                                                  |
| 3   | Severity changes: one alert or several                  | One alert per key; severity moves up at once and down by the same 5-bucket rule; each change is recorded in a history                                     |
| 4   | The dedupe key for per-disk and per-GPU alerts          | `(machine IP, rule, subject)` with a `subject` column and a matching unique index                                                                         |
| 5   | Cooldown                                                | A re-breach in the cooldown is noted, not alerted, **unless it is more severe than the cleared alert**; a persisting problem opens when the cooldown ends |
| 6   | Offline                                                 | Critical only; clears after 2 consecutive cycles seen online; not for revoked or replaced records; threshold alerts frozen while offline                  |
| 7   | Where the engine runs                                   | A separate worker process with a database lease, stateless evaluation in pure TypeScript, writes through one SQL function                                 |
| 8   | Acknowledgement and the engine                          | An acknowledged alert stays open; escalation to a higher severity clears the acknowledgement and records it                                               |
| 9   | Recommendation catalog                                  | The five templates of section 3.9; process names only; disk time-to-full only with 24 h of data; agent-health alerts excluded                             |
| 10  | Thresholds read-only in release 1                       | The dashboard stays read-only; the API serves S5 (admin only, audited, versioned) so thresholds are tunable without SQL                                   |
| A   | Late and out-of-order data (queued batches arrive late) | Evaluate a window that ends one bucket before now; late data older than the window is ignored for alerting                                                |
| B   | History of an alert                                     | A new `alert_events` table (opened, escalated, de-escalated, acknowledged, ack reset, cleared, suppressed re-breach)                                      |
| C   | Rule versioning                                         | A `version` on each rule, copied onto the alert and into its evidence                                                                                     |
| D   | Which database identity the worker uses                 | A new least-privilege role `smd_worker`, not `smd_api`                                                                                                    |
| E   | Audit of alert state changes                            | Open, escalate, de-escalate, clear and acknowledgement reset are audited by the system actor, in the same transaction                                     |

## 3. The open decisions

### 3.1 Item 1 and A: the point, the cadence and late data

**What exists.** Samples arrive at different rates: CPU and RAM every 2 s, GPU and disk totals every 5 s, per-disk and per-GPU detail every 30 s. The intervals are configurable per machine within floors and ceilings (CPU and RAM 1 to 30 s, device detail 10 to 300 s). Batches are sent every 5 s but a queued backlog can arrive minutes late, with the original `sampled_at`.

| Option                                                                                    | For                                                           | Against                                                                   |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| **A. 15-second buckets (the average of the samples in the bucket), evaluated every 15 s** | One uniform unit for every metric; cheap; the epic's proposal | Slow sources have fewer than one sample per bucket; needs a rule for that |
| B. Evaluate on every raw sample                                                           | Fastest reaction                                              | Noise; 2-second spikes; five times the work; different meaning per source |
| C. One-minute buckets                                                                     | Smoother                                                      | 5 points to clear would mean 5 minutes; slow to react                     |

**Recommendation: A**, with these exact rules:

- Buckets are aligned to the epoch (`floor(time / 15 s)`), so they are deterministic and the same on every evaluation.
- The value of a bucket is the average of the samples whose `sampled_at` is in it. If a source is slower than the bucket (device detail every 30 s), a bucket without a sample takes the **latest sample no older than 1.5 times that machine's configured interval** for the source (never less than 15 s); older than that, the bucket is **missing**. The limit follows `effective_agent_config`, so a machine configured for 60 s detail is still evaluated correctly.
- **Late data (A):** a cycle at time `T` evaluates the buckets that ended at or before `T` minus 15 s (one bucket of settling time, because batches are sent every 5 s). Evaluation is **stateless**: each cycle recomputes the window from the stored samples, so a batch that arrives after its bucket was first evaluated still counts in the following cycles while its bucket is inside the window. Data older than the window (a backlog drained after an outage) is **not** replayed into alerts: alerts describe the present, and the outage itself is covered by the offline alert.
- Time is the database's `now()`, fetched at the start of each cycle, so the worker host's clock does not matter. Sample times are the agent's clock as stored (already bounded by the ingestion checks).

### 3.2 Item 2: what "sustained" means, and missing data

| Option                                                         | For                                                  | Against                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------ |
| **A. Every bucket of the window is at or above the threshold** | Simple, explainable, no false positives from one dip | A single dip below the threshold resets the run (it is "flapping") |
| B. At least 90% of the buckets are at or above the threshold   | Tolerates a dip                                      | Harder to explain; "sustained" becomes fuzzy                       |

**Recommendation: A.** "At or above" means a value equal to the threshold counts as a breach. The treatment of **missing buckets**, so that data is never fabricated:

- To **open or escalate**, all buckets of the window must exist and be at or above the threshold. A missing bucket means "not proven": nothing opens.
- To **clear or de-escalate**, the last 5 buckets must all exist and be below. A missing bucket does **not** count as below, and it does not reset the run either: it holds the state (a gap while an agent restarts never closes an alert, never opens one, and is not counted toward clearing).
- A machine that stops reporting for longer is the offline alert's job (3.6).

### 3.3 Item 3: severity inside one alert

| Option                                                                                                | For                                                         | Against                                            |
| ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| **A. One alert per key; severity moves up and down inside it; every change is recorded in a history** | One problem is one alert; matches "one open alert per rule" | Needs a history table (B)                          |
| B. A separate alert per severity                                                                      | No history table                                            | Two open alerts for one problem; breaks decision J |

**Recommendation: A.** The rules, with the same 5-bucket hysteresis in both directions:

- The engine computes the highest severity whose threshold held in **all** buckets of the window. If there is no alert and one qualifies, it **opens at that severity**. If an alert is open at a lower severity and a higher one qualifies, it **escalates at once** (the window already proved it).
- An open alert at severity `K` **de-escalates** to the next lower severity when the last 5 buckets are all below `K`'s threshold but still at or above the lower one, and **clears** when the last 5 are all below the lowest threshold. Rules with one level (GPU has only a warning, offline only a critical) simply open and clear.
- Every open, escalation, de-escalation and clear is a row in the history (decision B) with the evidence of that moment.

### 3.4 Item 4: the subject key (a schema change)

Decision J says one open alert per machine and rule, but a machine has several disks and may have several GPUs. Today the unique index is `(machine_ip, rule_key)`, so two full disks on one machine would share one alert, and the disk rule reads only the fullest volume from the 5-second totals.

| Option                                                                       | For                                                                                 | Against                                                                                |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **A. A `subject` column; the key becomes `(machine_ip, rule_key, subject)`** | Each volume and each GPU has its own alert, clear and cooldown; a clean general key | A migration; the contract gains a field                                                |
| B. Keep the key and put the worst volume in the evidence                     | No schema change                                                                    | A second full disk is invisible until the first is fixed; clearing one hides the other |

**Recommendation: A.** `subject` is `''` for machine-wide rules (CPU, RAM, offline), the volume name for disk (`C:` or `/data`, exactly the `device` the agent reports) and the GPU index for GPU. The disk and GPU detectors read `metric_device_samples` (`used_bytes / total_bytes` per volume; `util_pct` per GPU); the scalar totals stay for charts. The change is a **new migration** (an applied migration is never edited): add `subject text not null default ''`, drop and recreate the unique index as `(machine_ip, rule_key, subject) where status <> 'cleared'`, add `subject_kind` to `alert_rules`. The contract gains an optional `subject` on the alert (additive). The E2-2 ERD and the data dictionary are updated in the same change.

### 3.5 Item 5: the cooldown

| Option                                                                                                                                                                                                                                   | For                                                        | Against                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| **A. A re-breach inside the cooldown opens nothing and is recorded as a "suppressed" event; if it persists, a new alert opens when the cooldown ends. A re-breach at a higher severity than the cleared alert's peak is not suppressed** | Flapping does not flood; a worse condition is never hidden | One more rule to explain                                                 |
| B. As A, but suppress everything for the full cooldown                                                                                                                                                                                   | Simplest                                                   | A warning that cleared and then went critical would be silent for 15 min |
| C. Reopen the cleared alert                                                                                                                                                                                                              | One alert id for a flapping problem                        | A cleared alert changes state again; history becomes hard to read        |

**Recommendation: A.** `cooldown_until` already exists on the alert. Suppression is noted once per cooldown in the history (and mentioned in the evidence of the next alert), so the admin can see it happened.

### 3.6 Item 6: offline

- **Critical only.** The condition is `now() - last_heartbeat_at >= 45 s` (the same threshold as `machine_status`), evaluated each cycle.
- **Which machines:** only a machine whose agent is **active and on that IP** (`agent_state = 'active'`). A revoked agent, a record the agent has moved away from, and a machine with **no heartbeat yet** (just enrolled) do not alert (the inventory already shows them).
- **Clearing:** after the machine is seen online (heartbeat age under 45 s) in **2 consecutive cycles**. The heartbeat table keeps only the last timestamp, so this is the **one place with a small persisted counter** (`clear_streak` and `last_evaluated_at` on the alert, advanced at most once per 15 s so a repeated cycle is idempotent). The threshold rules need no counter; they recompute from samples.
- **Freeze:** while a machine is offline (or has an open offline alert) the threshold rules are **not evaluated** for it: they neither clear nor open, because the data is stale. They resume once it is back and its window refills.
- The recommendation for an offline alert shows the last heartbeat time and the queue depth **the agent reported at its last contact**. The heartbeat does not store the queue depth today; this needs two small nullable columns (`last_queue_depth`, `last_queue_oldest_at` on `agents`) set by the existing heartbeat function. If you prefer no schema change in the heartbeat, the offline recommendation shows the last heartbeat time and generic checks only.

### 3.7 Item 7 and D: where the engine runs

| Option                                                                                                                           | For                                                                                                                          | Against                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. A separate worker process: reads the bucketed data, decides in pure TypeScript functions, writes through one SQL function** | The state machine is plain code that unit tests drive with a fake clock (E9-13); SQL stays small; a health endpoint and logs | One more process to run (the E10-7 story already plans a worker image)                                                                                           |
| B. All in SQL, scheduled by pg_cron (the retention jobs' pattern)                                                                | No new process; no lease needed                                                                                              | The lifecycle is complex plpgsql, harder to read and to replay with synthetic series; sub-minute pg_cron schedules need checking on Supabase; no health endpoint |
| C. A worker that only calls one big SQL function                                                                                 | Atomic cycle                                                                                                                 | The same readability problem as B, with a process anyway                                                                                                         |

**Recommendation: A**, with these specifics:

- **Where the code lives:** a second entry point of `apps/api` (`apps/api/src/worker/`, started with its own command), **not** a new app: the approved monorepo layout has no `apps/worker`, and one image with two commands serves E10-7.
- **One cycle every 15 s:** fetch `now()`, acquire or renew the lease, read the enabled rules, the active machines, the buckets of the last (window plus clear points plus settle) steps for all machines in a few set-based queries, the open and recently cleared alerts, and the capabilities; run the pure evaluation; send **one** `apply_alert_actions` call with the decided changes.
- **The lease is a table row, not an advisory lock.** The API reaches the database through the pooler in transaction mode, where session-level advisory locks do not survive. `app.acquire_evaluator_lease(holder, ttl)` takes the single row if it is free or expired (TTL 45 s, renewed each cycle) and the worker does nothing in a cycle where it does not hold it. A second instance therefore idles; a crashed one is replaced within 45 s.
- **Writes are compare-and-set.** Each action carries what the engine observed (`expected_status`, `expected_severity`); `apply_alert_actions` applies it only if the alert is still in that state, inside one transaction with the history rows and the audit rows. A concurrent acknowledge or a repeated cycle therefore cannot corrupt state, and the same cycle applied twice changes nothing (idempotent). The unique index remains the last line of defense against a duplicate open.
- **A new database role `smd_worker`** (D), same pattern as `smd_api` (no superuser, no inherited roles, statement and lock timeouts, a connection limit of 3): `select` on the sample tables, `process_top_snapshots`, `machines`, `agents` (without the credential columns), `agent_ip_history`, `alert_rules`, `alerts`, `alert_events`, `recommendations`, `effective_agent_config`, `machine_capabilities`; `execute` on exactly three functions (`acquire_evaluator_lease`, `apply_alert_actions`, `release_evaluator_lease`) and **no** other write. It is **not** `smd_api`: if the API were compromised it must not be able to forge alerts. One more secret per environment (its password), set like the API's. The role's privileges are asserted by a pgTAP test that lists them, as for `smd_api`.
- **Operations:** structured logs per cycle (duration, machines evaluated, actions applied, lease state), a small health endpoint (unhealthy when no cycle finished for 3 intervals), graceful shutdown (finish the cycle, release the lease).
- **Scale target:** a cycle for 100 machines completes well inside 15 s (target under 2 s at the 95th percentile), checked in E9-13 and E11-7.

### 3.8 Item 8 and C: acknowledgement and rule versions

- **Acknowledgement (8).** The acknowledge action already exists (D9). An acknowledged alert **stays open**; the engine continues to evaluate it. If it **escalates to a higher severity**, the acknowledgement is **cleared** (status returns to `open`, `acknowledged_at` and `acknowledged_by` are emptied), the reset and who had acknowledged are recorded in the history, and both the reset and the escalation are audited. A de-escalation or a clear leaves it as it is.
- **Rule versions (C).** `alert_rules.version` increases on every real change; the alert copies `rule_version` and its **evidence carries the thresholds and window that applied**, so an alert is self-explanatory even after the rule is tuned.

### 3.9 Item 9: recommendation catalog

Rule-based, advisory text rendered from templates in the worker's code (the **rendered** title and detail are stored, so history shows what the user saw). Evidence is a snapshot taken when the alert opens or escalates. Process data is **names, CPU and memory only**, from the `process_top_snapshots` nearest in time (within 60 s); if none exists the detail says it was **not available**, it is never invented.

| Alert       | Title (example)                             | Detail contains                                                                                                                                                                  | Evidence snapshot                                                                     |
| ----------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `cpu_high`  | "High CPU use on 10.0.0.11"                 | Average, minimum and maximum over the window; the top 5 processes by CPU at that time (name and percent); a neutral next step ("check whether these processes are expected")     | Window start and end, observed values, thresholds and rule version, top CPU processes |
| `ram_high`  | "High memory use on 10.0.0.11"              | Used percentage, memory available and in use, swap if reported; the top 5 processes by memory                                                                                    | As above, memory fields                                                               |
| `disk_high` | "Volume C: is 91% full"                     | Used, free and total size; a **time-to-full estimate only when at least 24 hours of data exist** (below), clearly labeled as an estimate; "free space on this volume" next steps | Volume, used, free, total, growth rate and the data span used for the estimate        |
| `gpu_high`  | "GPU 0 is at 93% for 5 minutes"             | GPU utilization, memory used and total, temperature if reported                                                                                                                  | GPU index, window, observed values                                                    |
| `offline`   | "No heartbeat from 10.0.0.11 for 2 minutes" | Last heartbeat time, the queue depth reported at the last contact (if approved in 3.6), generic checks (the machine is powered, the service is running, the network path)        | Last heartbeat, seconds since, last known queue depth                                 |

- **Disk time-to-full:** a straight-line fit of `used_bytes` over the volume's last 24 hours of 30-second samples, evaluated only when the alert opens or escalates (not each cycle). Shown only if at least 24 hours of samples exist, the slope is positive, and the estimate is under one year; otherwise "not growing" or "not enough data". It is labeled an estimate, and never drives an alert.
- **Lifecycle (E9-12):** one recommendation per alert and severity; created when the alert opens, and a **new entry that supersedes** the previous one when the severity changes (`superseded_by` links them); not regenerated every cycle; kept after the alert clears (`resolved_at` set); history is read through the existing D10 and D11 endpoints.
- **Not included unless you approve:** agent-health alerts (clock skew, queue overflow gaps). They would be a separate rule family with their own thresholds.

### 3.10 Item 10: thresholds and S5

| Option                                                                                                                                                   | For                                                                                          | Against                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| **A. Serve S5 (`PATCH /api/v1/alert-rules/{rule_key}`), admin only, validated, versioned and audited; the dashboard shows rules read-only in release 1** | Thresholds are tunable without SQL; closes the contract gap; matches "tunable" in decision J | One more endpoint in E9-2                                                   |
| B. Read-only API too; thresholds change by a migration or by SQL                                                                                         | Smallest scope                                                                               | An operator edits rows by hand, unaudited; false positives are slow to tune |

**Recommendation: A.** The read endpoint (D12) is **already served**, so E9-3 reduces to a review and the additive `subject` and `version` fields. Per-machine overrides stay **not approved** (rules are global in release 1). Validation prevents nonsense (warning below critical, windows and counts within sane bounds, at least one threshold), as the table's constraints already require.

### 3.11 B and E: history and audit

- **History (B):** a new append-only table `alert_events` (`alert_id`, `at`, `kind` in `opened | escalated | deescalated | acknowledged | ack_reset | cleared | suppressed_rebreach`, `from_severity`, `to_severity`, `evidence`). It is the source of truth for "what happened to this alert" and for the cooldown's peak severity. Retained and purged with its alert (`purge_closed_alerts` is extended). A read endpoint for it is **not** part of this design; the alert and its recommendations are what the dashboard needs first (an additive endpoint can follow if E8-14 asks for a timeline).
- **Audit (E):** alert opens, escalations, de-escalations, clears and acknowledgement resets are written to the audit log by the system actor in the same transaction as the change (alerts are rare, so the volume is small); the acknowledgement by an admin is audited as today.

## 4. Worked example

CPU rule: warning 85, critical 95, window 300 s (20 buckets), clear after 5 buckets, cooldown 900 s. Values are the 15-second averages. Times (mm:ss) are when the last bucket used ends, ignoring the 15-second settling time.

| Time           | What the data does              | What the engine sees and does                                                                                                                                                                                                                        |
| -------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 00:00          | 40% for four buckets            | Nothing                                                                                                                                                                                                                                              |
| 01:00 to 04:00 | 88 to 92% for 12 buckets        | A run of 12 buckets at or above 85: **not sustained yet**, nothing opens                                                                                                                                                                             |
| 04:00 to 04:15 | One bucket at 78%               | The run is broken (flapping before opening): nothing opens                                                                                                                                                                                           |
| 04:15 to 09:15 | 89 to 93% for 20 buckets        | At 09:15 all 20 buckets of the window are at or above 85: **opens a warning**; evidence: window 04:15 to 09:15, average 91, min 89, max 93, rule version 1; recommendation created with the top 5 CPU processes                                      |
| 09:30          | One bucket at 80%               | A single bucket below: not 5 in a row, the alert **stays open**                                                                                                                                                                                      |
| 10:00          | An admin acknowledges           | Status `acknowledged`; audited; the alert stays open                                                                                                                                                                                                 |
| 10:15 to 15:15 | 96 to 98% for 20 buckets        | At 15:15 all 20 buckets are at or above 95: **escalates to critical**; the **acknowledgement is cleared** and recorded; history `escalated` and `ack_reset`; a new recommendation supersedes the first                                               |
| 15:15 to 16:30 | 90% for 5 buckets               | Five buckets below 95 and at or above 85: **de-escalates to warning** (history entry)                                                                                                                                                                |
| 17:00 to 17:45 | No samples (the agent restarts) | Missing buckets: **state held**; nothing clears, nothing escalates, the gap is not counted toward clearing                                                                                                                                           |
| 17:45 to 19:00 | 55 to 60% for 5 buckets         | Five buckets with data below 85: **clears** at 19:00; `cooldown_until` 34:00; the recommendation is marked resolved                                                                                                                                  |
| 22:00 to 27:00 | 90% for 20 buckets              | At 27:00 the condition holds again (a warning) but the cooldown runs until 34:00: **no new alert**; one `suppressed_rebreach` event is recorded. A warning is not more severe than the cleared alert's peak (critical), so the bypass does not apply |
| 34:00          | Still 90%                       | The cooldown has ended and the window is satisfied: **opens a new warning** (its evidence notes the suppressed re-breach at 27:00)                                                                                                                   |

**The bypass, in one sentence:** a re-breach inside the cooldown is suppressed unless it is more severe than the **peak** severity of the alert that was cleared (recorded in its history). In this example the cleared alert peaked at critical, so neither a warning nor a critical re-breach would bypass the cooldown. Had it only ever been a warning, a critical re-breach at 22:00 to 27:00 would have opened a new alert at 27:00 at once.

## 5. Consolidated changes if everything is approved

**Database (new migrations, none edits an applied one):** `alerts.subject`, `alerts.rule_version`, `alerts.peak_severity`, `alerts.clear_streak` and `last_evaluated_at`; the unique index recreated on `(machine_ip, rule_key, subject)`; `alert_rules.version`, `subject_kind`, `updated_at`, `updated_by`; table `alert_events`; `recommendations.severity` and `superseded_by`; table `evaluator_lease` with `acquire_evaluator_lease`, `release_evaluator_lease` and `apply_alert_actions` (security definer, compare-and-set, history and audit in one transaction); `agents.last_queue_depth` and `last_queue_oldest_at` set by the heartbeat function (if approved); role `smd_worker` with its grants; `purge_closed_alerts` extended for `alert_events`; S5's write function (versioned, audited). The existing `alert_rules` rows keep their keys; the disk and GPU rules change their source from the scalar totals to the per-device samples.

**Contract (additive, baseline updated in the same change):** optional `subject` on the alert (D7, D8), and `version` on the alert rule (D12, S5); no breaking change.

**Code:** `apps/api/src/worker/` (scheduler, lease, bucket queries, pure evaluation and recommendation functions), a worker health endpoint, an `smd_worker` connection setting, and S5 in `apps/api`. No change to the agent.

**Security:** the worker role cannot write anything but through its three functions and cannot read credential hashes; alerts cannot be forged through the API role; every state change is audited; evidence and recommendation text carry process names only.

**Not changing:** the identity policy (alerts key on the machine IP), the read-only rule (nothing is remediated), the polling dashboard, the ingestion path.

## 6. How the stories change

| Story           | Change                                                                                                                                                                              |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E9-1 (SMD-113)  | This document. Its dependency "approve before E2-8 is built" is moot: E2-8 is built and merged, so the subject key arrives as a **new migration** in E9-2                           |
| E9-2 (SMD-114)  | The migrations above (subject key, versions, history, rules metadata), the rule validation, and **S5**                                                                              |
| E9-3 (SMD-115)  | **Already served** as D12 in E7-12. Reduces to the additive `version` and `subject` fields and a role check test; can be merged into E9-2                                           |
| E9-4 (SMD-116)  | The worker in `apps/api/src/worker/`, `smd_worker`, the lease, the bucket queries, logs, health, graceful shutdown                                                                  |
| E9-5 (SMD-117)  | The pure lifecycle functions and `apply_alert_actions` (open, escalate, de-escalate, clear, cooldown, suppression, history, audit, compare-and-set)                                 |
| E9-6 to E9-9    | CPU and RAM, disk (per volume), GPU (per index), offline, on that lifecycle                                                                                                         |
| E9-10 (SMD-122) | Acknowledged alerts in the engine, reset on escalation, audit                                                                                                                       |
| E9-11, E9-12    | The catalog of 3.9, evidence snapshots, superseding history                                                                                                                         |
| E9-13 (SMD-125) | Scenario library on the pure functions with a fake clock (the example of section 4 is its first scenario), two evaluators, restart mid-alert, false-positive check, 100-machine run |

## 7. Suggested batches

1. **Batch 1 (after approval):** E9-2 and E9-3 (schema and S5), then E9-4 (worker foundation with the lease and health).
2. **Batch 2:** E9-5, E9-6 to E9-9 and E9-10 (the lifecycle and all detectors).
3. **Batch 3:** E9-11, E9-12 (recommendations), then E9-13 (scenarios and performance).

## 8. Not covered, on purpose

Per-machine thresholds, email or chat notifications, mute and escalation policies, agent-health alerts, anomaly detection or AI explanations, a multi-instance evaluator (the lease keeps release 1 to one active evaluator), and a dashboard timeline of alert events (an additive endpoint can follow).

## 9. Approval requested

Please answer, or say "go with all recommendations":

1. **Items 1 to 3 and A:** 15-second buckets evaluated every 15 s with the fallback rule for slower sources; every bucket of the window at or above for sustained; missing data holds the state; one alert with severity moving both ways by the same 5-bucket rule; late data handled by a stateless recompute with one bucket of settling time.
2. **Item 4:** the `subject` column and the `(machine IP, rule, subject)` key, with the disk and GPU rules reading the per-device samples.
3. **Item 5:** the cooldown with the bypass for a higher severity than the cleared alert's peak, and a new alert when the cooldown ends if the problem persists.
4. **Item 6:** offline as described, including the small persisted counter, and **whether the heartbeat should store the queue depth** (two columns on `agents`) for the offline recommendation.
5. **Item 7 and D:** the worker as a second entry of `apps/api`, the lease table, compare-and-set writes, and the new `smd_worker` role (one more secret per environment).
6. **Item 8, B, C and E:** acknowledgement reset on escalation, the `alert_events` history, rule versions, and the audit of state changes.
7. **Item 9:** the recommendation catalog and the time-to-full rule, and that agent-health alerts stay out of release 1.
8. **Item 10:** serve S5 (admin only, audited, versioned) with the dashboard still read-only, or keep the API read-only too.
9. **Batches:** the three batches of section 7.

After approval I record the decisions in `.claude/OPEN_DECISIONS.md` (a new section), update the data dictionary and ERD notes, and start E9-2.
