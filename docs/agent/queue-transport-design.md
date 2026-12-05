# Agent queue and transport design (E5-1, Jira SMD-51, decisions G, C, E)

> **Status: approved 2026-12-04 (all recommendations, "go with all recommendations").** Recorded in `.claude/OPEN_DECISIONS.md`, section P. It follows the format in CLAUDE.md section 13: baseline, open decisions, options, recommendation, approval (section 11).

## 1. Agreed baseline

- The agent buffers unsent data in a **bounded SQLite queue (100 MB or 24 h by default)**. On overflow it drops the **oldest raw samples** and records a **counted gap**. Retry uses **exponential backoff with jitter, capped at 5 minutes**. Heartbeat every 15 s delivers server-driven configuration (decision G).
- A queue entry is deleted **only after the API acknowledges it**. Original sample timestamps are never rewritten. HTTPS only, certificate validation always on. No secrets in logs or in the queue. The agent never connects to Supabase (epic rules, CLAUDE.md sections 3, 7, 8).
- Contract (`docs/api/contracts.md`, merged): `batch_id` UUID per request; `200 already_accepted` for a repeat; a batch is accepted whole or rejected whole (a `400` is not retryable, the agent drops and counts it); 1 MiB body (2 MiB for inventory), 500 samples; `409 agent_ip_mismatch` is retryable after a heartbeat; `401 credential_revoked` is not retryable.
- E4 delivers validated samples to a sink (`apps/agent/src/assemble/assembler.ts`); `queue/index.ts` and `transport/index.ts` are stubs. The config has queue limits but no server URL yet.

## 2. Decisions still open

1. SQLite library (and the minimum Node version it implies).
2. Which IP queued data belongs to when the agent's IP changes. **This section contains a finding: the proposal in the ticket conflicts with contract section 2.11 as merged (section 6).**
3. Collection before enrollment.
4. TLS trust and custom CA handling.
5. What the queue keeps of top-process and inventory snapshots.
6. Smaller details to confirm (section 10).

## 3. SQLite library (open item 1)

Measured, not assumed. A throwaway spike (not committed) used `node:sqlite` on Node 24.21 (SQLite 3.53), WAL mode, `synchronous=NORMAL`, one transaction per 2-second collection tick, and the sample volume of **24 hours offline at the default intervals** (74,880 rows, about 190 bytes each):

| Operation                               | Result                      |
| --------------------------------------- | --------------------------- |
| Write transaction (2 rows)              | 0.06 ms                     |
| 74,880 rows in 37,440 transactions      | 2.3 s in total              |
| Database file after a full 24 h backlog | **14.4 MB** (cap is 100 MB) |
| Build a 500-sample batch (tag + read)   | 3.2 ms                      |
| Acknowledge (delete 500 rows)           | 0.9 ms                      |
| Drop the oldest 5,000 rows (overflow)   | 6.6 ms                      |

So the workload is tiny; the choice is about packaging and stability, not speed. **Not measured:** `better-sqlite3` and a WASM build (installing them needs your approval), and `node:sqlite` on Node 22 (only Node 24 is installed on the development machine; the CI job runs Node 22 and will be the first thing E5-2 checks).

| Option                                | For                                                                                                                               | Against                                                                                                                                                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. `node:sqlite` (built in)**       | No dependency, no native build, nothing extra in the Windows Service or Docker image. Synchronous API fits a single-writer queue. | Marked experimental in Node 22 (prints an `ExperimentalWarning`, the API can change). Needs Node 22.13 or newer (I believe the flag was removed in 22.13; to be confirmed on the CI Node 22 job).                           |
| B. `better-sqlite3` (native addon)    | Mature, stable API, very fast.                                                                                                    | New dependency (approval needed). Prebuilt binaries per OS, CPU and Node ABI, or a compiler on the build machine; complicates the Windows Service installer and the Linux Docker image; every Node upgrade needs a rebuild. |
| C. WASM SQLite (for example `sql.js`) | No native build.                                                                                                                  | Holds the database in memory and writes it out as a whole file, which defeats crash safety and the size bound. Slower. New dependency.                                                                                      |

**Recommendation: A, behind a small `QueueStore` interface** so that B can replace it later without touching the delivery code. Consequences: the agent requires **Node 22.15 or newer** (also needed for the system certificate store, section 8); the `MIN_NODE_MAJOR` check in `lifecycle/node-version.ts` becomes a minimum-version check; the warning is logged once at start-up as a known limitation, not suppressed silently. Fallback if the Node 22 check fails: stop and come back to you with option B.

## 4. Queue storage (E5-2, E5-7)

One file, `queue.db`, opened by one process only (exclusive lock; a second agent on the same file fails fast). Settings: WAL, `synchronous=NORMAL`, `auto_vacuum=INCREMENTAL`, `journal_size_limit` set so the WAL cannot grow past a few MB. File mode 0600 on Linux, directory ACL on Windows (packaging, E10). Location is configuration (`AGENT_QUEUE_DIR`), with the platform default chosen in E10.

```
meta(key PRIMARY KEY, value)          schema_version, dropped_samples_total, rejected_batches_total,
                                      verified_ip, config_version
samples(seq INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT CHECK (kind IN ('fast','slow','devices')),
        sample_time INTEGER NOT NULL, -- epoch ms UTC, exactly as collected, never rewritten
        ip TEXT NOT NULL,             -- the IP detected when the sample was collected (section 6)
        body TEXT NOT NULL,           -- the contract-valid sample, JSON
        bytes INTEGER NOT NULL,
        batch_id TEXT NULL)           -- NULL = pending, set = member of a batch
batches(batch_id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('metrics','top','inventory')),
        ip TEXT NOT NULL, state TEXT CHECK (state IN ('ready','in_flight')),
        sample_count INTEGER, first_sample_time INTEGER, last_sample_time INTEGER,
        attempts INTEGER DEFAULT 0, next_attempt_at INTEGER)
snapshots(seq, kind CHECK (kind IN ('top','inventory')), sample_time, ip, body, bytes, batch_id)
gaps(id PRIMARY KEY, first_sample_time, last_sample_time, dropped_samples, dropped_bytes,
     reason CHECK (reason IN ('size','age','corrupt')), recorded_at)
```

Rules: a sample is written in the same transaction as the collection tick that produced it; a row only ever leaves `samples` by acknowledgement, by the overflow policy (section 7) or by a non-retryable `400` (section 5). No credential, token or header is ever stored. Size is measured as used pages (`page_count - freelist_count`) times the page size, plus the WAL, not the file size, and `incremental_vacuum` runs after drops. With the spike's 14.4 MB for a full day the 100 MB cap leaves about seven times headroom, so the cap is a safety limit, not an everyday event.

## 5. Delivery state machine (E5-3, E5-5, E5-6)

```
 collected ──► PENDING ──(batch builder)──► READY ──(send)──► IN_FLIGHT ──2xx / already_accepted──► ACKNOWLEDGED (rows deleted)
                 ▲                            ▲                  │
                 │                            └─ timeout, 5xx, 429, network error, 409 agent_ip_mismatch (after heartbeat)
                 │                               (same batch_id, same samples, backoff, attempts + 1)
                 │                                                │
                 └── dropped by overflow (section 7)              ├─ 400 (any non-retryable) ──► REJECTED (rows deleted, counted, logged without payload)
                                                                  └─ 401 credential_revoked ──► PAUSED (sending stops, queue kept)
```

- **Batch builder:** every `batch` interval (5 s) it takes the oldest pending samples **of one IP**, up to 500 samples and about 900 KiB serialized (headroom under the 1 MiB limit), in `sample_time` order, writes `batch_id` (a new UUID) onto those rows and inserts the `batches` row, in one transaction. The payload of a batch is therefore **frozen**: a retry, a restart or a crash sends the same `batch_id` with the same samples. Only `sent_at` (transport-only) is regenerated on every attempt. Top snapshots go in their own batch kind (up to 100 per request), inventory one per request, because they have separate endpoints and ledger rows.
- **Order:** oldest first, **one batch in flight at a time** (simple ordering and a natural rate limit). New data keeps arriving during a backlog drain; after an acknowledgement the next batch is sent at once while a backlog exists, subject to `429` (honor `Retry-After`; the rate-limit numbers arrive with E6-10).
- **Response handling:**

| Response                                                                             | Action                                                                                                                         |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `200` (including `already_accepted: true`)                                           | Acknowledge: delete the batch rows. Only after the response body validated against the contract schema.                        |
| `400` (`validation_failed`, `payload_too_large`, `empty_batch`, `top_n_exceeded`, …) | Not retryable: delete, count in `rejected_batches_total`, log the batch id, code and failing indexes, never the payload.       |
| `401 credential_missing` / `credential_invalid`                                      | Pause sending and log; resume when the credential changes (E6). Samples stay queued, bounded by section 7.                     |
| `401 credential_revoked`                                                             | Stop sending (decision C), log once. Keep collecting into the bounded queue so a re-enrollment on the same host loses nothing. |
| `409 agent_ip_mismatch`                                                              | Send a heartbeat (this re-associates), then see section 6.                                                                     |
| `409 ip_already_claimed`                                                             | Pause and log; an admin must act. Data stays queued within the bounds.                                                         |
| `429`                                                                                | Retry after `Retry-After`, never sooner than the backoff.                                                                      |
| `5xx`, timeout, DNS, TLS or socket error                                             | Retry with backoff.                                                                                                            |

- **Backoff (E5-6):** delay = `min(300 s, 1 s * 2^attempts)`, then jitter: a random value between 50% and 100% of that delay; reset to 1 s after any success. Delivery has its own backoff. The **heartbeat** is a single tiny request: it stays on its 15-second interval with plus or minus 10% jitter while failing (so the server's "3 missed heartbeats" offline rule keeps working and 100 agents do not all return at the same second).
- **Crash and shutdown (E5-10):** on start, `in_flight` batches become `ready` again (same `batch_id`); `PRAGMA quick_check` runs and, if the file is corrupt, it is renamed to `queue.db.corrupt-<time>`, a new one is created and a `corrupt` gap is recorded (its counts and times are NULL, because they are unknown; only the newest three corrupt files are kept). A file with a newer schema version is not corrupt: the agent refuses to start instead of resetting it. On shutdown (SIGINT/SIGTERM, service stop) the agent stops collectors, finishes or abandons the one in-flight request within a short deadline, commits, closes the database; an unacknowledged batch is simply resent next start.

## 6. Which IP queued data belongs to (open item 2)

**Finding.** The ticket proposes that each batch records its collection-time IP, the agent never rewrites it, and the backend enforces the rule in E7. The merged contract (section 2.11) says a data request whose `reported_ip` differs from the IP the agent is currently associated with gets `409 agent_ip_mismatch`, and the agent "resends the batch with the new IP". Both cannot hold for a batch collected under the old IP:

- send it with the **old** `reported_ip` after re-association: `409` forever (a retry loop, or after a bound, data loss);
- send it with the **new** `reported_ip`: the server stores samples collected on the old IP under the new machine record. That is exactly the "silent migration of history" that CLAUDE.md section 4 forbids (small, at most 24 h, but real).

Options:

| Option                                                                                                                                                                                                                                                                                                                                                                                                                                         | Effect                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| A. Resend under the new IP (what 2.11 literally says)                                                                                                                                                                                                                                                                                                                                                                                          | Simple, no data loss. Mixes old-IP samples into the new machine's history.                                   |
| B. Drop queued batches of the old IP at the moment of re-association, record a counted gap                                                                                                                                                                                                                                                                                                                                                     | No mixing, no contract change. Loses up to the queued data.                                                  |
| **C. Agent side: batches are single-IP and tagged with the collection IP; batches of a different IP than the current association are held (kept, not sent, still bounded by age/size) until the E7 backend rule exists; E7 then decides, with a small additive contract field (`collected_ip`), whether the server may attribute them to the old record using `agent_ip_history` (the agent was associated with that IP at that sample time)** | No silent migration, no loss within the bounds, the decision stays with the backend where the history lives. |

**Recommendation: C.** It matches the intent of the ticket's proposal and of decision C, costs nothing now (the tag and the hold are small), and leaves the policy to E7 with the proper approval. Until E7 is built nothing is live, so holding is harmless. The additive contract field and its versioning note are then proposed in E7-1. **I need your decision, because option A or B would change what E5-5 builds.**

**As built (E7-15, SMD-173).** Option C is now complete on the agent side; the server rule (decision R, `docs/api/backend-design.md` section 4.1) was built in E7-6 and E7-7. Delivery per stream: the batch of the **current verified IP** goes first; when there is none, the **oldest held batch** (oldest by persisted creation order, `queue.nextHeldBatch`) is sent with `reported_ip` = the current verified IP and `collected_ip` = the batch's own IP. Batches stay single-IP and a batch never changes the IP it carries. `collected_ip` is sent only when it differs from `reported_ip`, so a current-IP request is byte for byte what it was before. A `400 collected_ip_not_held` is a recognized permanent refusal: the batch is dropped and counted (`rejected_batches_total`), logged with its code and request id, and the queue goes on. Held batches are still bounded by the queue's age and size limits and are sent only while the agent has a verified IP.

## 7. Overflow and gaps (E5-7)

- **Triggers:** used size above `queue.max_bytes`, or a sample older than `queue.max_age_hours` (by `sample_time`). Both are checked after each batch build and each collection transaction.
- **Action:** delete the **oldest pending raw samples** (never the in-flight batch, never process snapshots first) in chunks until the queue is at 90% of the byte limit, in one transaction with a `gaps` row (contiguous drops extend the open gap instead of creating thousands) and an increment of `dropped_samples_total`.
- **Reporting:** the heartbeat already carries `queue.dropped_samples_total`, `depth_batches`, `size_bytes` and `oldest_sample_at` (contract A2). The time range of a gap is **not** sent in release 1 (no contract field): the dashboard shows the missing buckets (contract 2.8) and the agent logs one rate-limited warning with the range. A gap-range field can be added later without breaking anything. The counters survive restarts (`meta`).
- A `400` rejection and a corruption reset are counted separately from overflow so that the three causes are distinguishable in diagnostics.

## 8. TLS and the HTTP client (E5-4)

**Correction to the proposal.** "Trust the OS certificate store" is not Node's default: Node 22 uses its **bundled Mozilla roots** unless it is started with `--use-system-ca` (or `NODE_USE_SYSTEM_CA=1`, Node 22.15 and newer), or the certificates are loaded with `tls.getCACertificates('system')` (also 22.15 and newer). The second route needs no process flag, so the packaging cannot forget it. To be confirmed on the CI Node 22 job on both operating systems.

| Option                                                                                                        | For                                                            | Against                                                        |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------- |
| **A. OS store (via `tls.getCACertificates('system')`) plus an optional extra CA file (added, not replacing)** | Works with company CAs deployed by policy and with public CAs. | Needs Node 22.15 or newer (already required by section 3).     |
| B. Bundled Mozilla roots plus the optional CA file                                                            | Same behavior everywhere.                                      | A company CA on the machine is ignored unless the file is set. |
| C. Pin the server certificate or public key                                                                   | Strongest.                                                     | Rotation breaks every agent; a later hardening, not release 1. |

**Recommendation: A.** Always: TLS 1.2 minimum, hostname verification on, **no option to skip verification**; the agent **refuses to start if `NODE_TLS_REJECT_UNAUTHORIZED=0` is set**; `http://` server URLs are rejected at config validation (tests use a local HTTPS server with a test CA through the CA-file option); redirects are not followed (the credential must not follow one); the `Authorization` and `X-Agent-Id` headers are never logged; connect timeout 10 s, request timeout 30 s, response body capped at 1 MiB before parsing. The client is **`node:https`** with a keep-alive agent: the global `fetch` cannot take a custom CA without importing the `undici` package, which would be a new dependency. **No new npm dependency is needed anywhere in E5 under these recommendations.** Config additions: `server.url` (HTTPS only) and `tls.ca_file` (path only; contents are never logged).

## 9. Collection before enrollment (open item 3) and snapshots (open item 5)

**Enrollment gate.** Proposal: no collection or queueing until the agent holds a valid credential and a verified IP. Refinement needed, because a literal "verified at this moment" loses data when a machine reboots while the network is down:

- Agent states: `unenrolled` (nothing collected, nothing queued) → `enrolled` (credential present; collectors may start) → `verified` (a heartbeat has succeeded; `machine_ip` known and stored in `meta.verified_ip`).
- After a restart the agent collects at once if a credential **and a stored `verified_ip`** exist, even while offline. Samples are tagged with the IP detected at collection time. If the detected IP differs from the stored one, sending waits for the heartbeat to re-associate (section 6).
- Enrollment itself is E6; E5 builds the gate and a test double for the credential store.

**Snapshots.** Options: (a) **replace-latest** for both (the queue holds only the newest unsent top snapshot and the newest inventory); (b) a small ring (for example 60 top snapshots, 5 minutes); (c) full replay. A full 24 h of top snapshots is about 17,000 rows of roughly 3 KB each, **about 55 MB**, so (c) would eat over half the queue for little value. **Recommendation: (a), as proposed in the ticket**, accepting that a long outage leaves a hole in the process history, and that the inventory is "current state" (the contract already keeps the newest by `captured_at`). Option (b) is a one-line change if you prefer it.

## 10. Details I chose without an explicit recommendation (please confirm)

1. **Revoked agent keeps collecting into the bounded queue** (section 5) so a re-enrollment on the same host loses nothing; the alternative is to stop collecting until re-enrollment.
2. **One batch in flight at a time**; no parallel delivery.
3. **Full jitter shape:** 50% to 100% of the capped exponential delay.
4. **Clock skew (E5-9) stays a later story**, with this stance: the agent never changes `sample_time`; the heartbeat's `server_time` and `sent_at` give a measured offset; an offset beyond the server's window (5 minutes ahead, 30 days behind) is logged and reported, and batches the server rejects for it are dropped and counted under rule 2.10. The alternative (correct timestamps by the measured offset) contradicts the epic rule.
5. **Queue directory** is configuration (`AGENT_QUEUE_DIR`) with platform defaults decided in E10.
6. **Heartbeat does not share the delivery backoff** (section 5).
7. **Batch sequence (E5-3).** The ticket asks for a per-agent increasing sequence, but contract decision 9 dropped it from the wire (`batch_id` gives idempotency). The agent keeps a persisted local sequence (`batches.seq`, survives deletes and restarts) only to order its own batches; it is not sent.
8. **Batches are built when the delivery loop asks for the next one** (`nextBatch`), not on a timer that fills the queue with batch rows; the 5-second cadence belongs to the loop (E5-5). A frozen batch is returned again until it is acknowledged.

## 11. Approval requested

Please answer, or say "go with all recommendations":

1. **SQLite:** option A (`node:sqlite`, Node 22.15 or newer, behind a `QueueStore` interface). If the Node 22 check fails in CI, I stop and ask before installing anything.
2. **IP change and queued data:** option C (single-IP batches, hold, E7 decides with an additive `collected_ip` field), or A or B.
3. **Collection before enrollment:** the refined gate in section 9.
4. **TLS:** option A (OS store plus optional CA file, `node:https`, no skip-verification).
5. **Snapshots:** replace-latest (a), or the 5-minute ring (b).
6. The details in section 10, in particular item 1.

After approval: I record the decisions in `.claude/OPEN_DECISIONS.md`, move SMD-51 through review, and start E5-2 on this branch.

## 12. As built (E5, stories SMD-52 to SMD-61)

Where the code differs from, or adds to, the text above. Items marked **confirm** are choices made while building that need your confirmation.

| Topic                    | As built                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Modules                  | `queue/` (store, schema, open and recovery, overflow guard), `batching/` (builder, request validation, sink), `transport/` (client, TLS, classification, credential interface), `delivery/` (delivery step, backoff, loop), `heartbeat/` (sender, identity gate), `clock/` (skew, jumps), `runtime/` (wiring, one start and one stop), `config/live-config.ts`            |
| Not wired into `main.ts` | The running agent still logs samples only. Wiring needs the credential store and enrollment (E6-8, E6-9): without a credential nothing may be sent. `createReliabilityRuntime` is the one call that does it.                                                                                                                                                              |
| Queue size               | Logical size: used pages times the page size. The WAL is excluded (its pages are in the page count; SQLite keeps it near `journal_size_limit`, 4 MB). Between two ticks the size can exceed the limit by a few pages; the next tick corrects it.                                                                                                                          |
| Oldest first             | Overflow drops pending samples and batches that are not in flight by age; a batch in flight is never dropped. The age limit is applied to a frozen batch only when its newest sample is too old, so the oldest queued sample can be older than the limit by up to one batch (500 samples, about 17 minutes at default intervals).                                         |
| Gap reporting            | The count goes to the API in the heartbeat (`queue.dropped_samples_total`); the time range is logged (once a minute at most) and stored in `gaps`. No contract field carries the range.                                                                                                                                                                                   |
| Rejected locally         | A stored batch that fails the contract before sending is dropped and counted like an API rejection (it could never be accepted).                                                                                                                                                                                                                                          |
| Revoked                  | The delivery loop stops until `resume()` (after re-enrollment, E6-7). The queue keeps collecting within its limits. A paused state (invalid credential, IP claimed) keeps probing with the normal backoff and recovers by itself.                                                                                                                                         |
| Config version           | The version is kept in memory only: after a restart the agent reports 0 and receives the full configuration. **Confirm.**                                                                                                                                                                                                                                                 |
| Clock thresholds         | Warning at a skew of 60 s; "batches at risk" when the agent clock is 270 s or more ahead (the API rejects samples more than 300 s ahead). **Confirm** both numbers.                                                                                                                                                                                                       |
| Heartbeat                | Interval from the live configuration, plus or minus 10%. The ticket's "last acknowledged sequence" is not sent (no sequence on the wire, section 10 item 7). Host details go out with the first success and when they change.                                                                                                                                             |
| Tests                    | Unit tests per module; `scenarios/` runs the skill's scenarios (offline, retry, duplicate, overflow, IP change, restart, revocation) on a simulated clock; `queue/crash-recovery.test.ts` kills a real writer process; the transport and network scenarios use a real HTTPS server and are skipped (with a warning) only where security software intercepts loopback TLS. |
