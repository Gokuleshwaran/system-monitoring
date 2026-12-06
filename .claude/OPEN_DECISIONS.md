# Architecture and product decisions

This file separates finalized decisions from the small set of items still deferred. Claude must not silently finalize deferred items.

## Finalized baseline

1. Product: centralized dashboard for monitoring authorized physical machines and VMs.
2. OS scope: Windows and Linux.
3. Frontend: Next.js + React + TypeScript.
4. Backend: Node.js + Express + TypeScript.
5. Database: Supabase PostgreSQL.
6. Agent: common TypeScript codebase with platform-specific Windows/Linux collection.
7. Deployment direction: native and Docker options.
8. Agent sends outbound HTTPS data to Express; no direct agent-to-Supabase access.
9. Local offline queue: SQLite.
10. Monitoring includes CPU, RAM, GPU where supported, disk, network, system details, top processes and full process inventory.
11. Detailed metrics retention target: 30 days.
12. Rule-based analysis first; AI may be considered later.
13. First release is read-only.
14. **IP address is the actual machine primary key. No separate machine_id is to be introduced.**
15. When a new IP is reported, a new machine record is created; the old record and its history are preserved. Never silently change the old primary key or migrate history.
16. A separate agent_id exists for agent installation authentication/lifecycle; it is not machine identity.

## Decisions approved on 2026-11-30 (previously open items A-K)

### A. IP identity scope
- Release 1 is a single organization with a **global IP-only primary key** (`machines.ip_address`, INET).
- If an IP is already registered to another active agent, a second claim is **rejected and audited**.
- Overlapping private IP ranges across networks are **unsupported** in release 1 and documented as a known limitation. A composite key would require a new explicit approval.

### B. Reported IP
- The agent reports **one primary IPv4** address taken from the interface holding the default route.
- Loopback, link-local, container, virtual and VPN interfaces are ignored. An admin may override the interface in agent configuration.
- IPv6 is deferred. API routes still canonicalize and URL-encode IP values safely.

### C. Agent lifecycle
- On an IP change, the backend creates a **new machine record**; the same agent_id/credential is re-associated to it. The old record is kept (marked offline/stale), with no history migration.
- Every re-association is audit-logged.
- **One active agent per IP.** Credential loss, reinstall or reimage = an admin revokes the old agent and issues a new enrollment token. Rotation happens on admin request. Revoked credentials are rejected immediately.

### D. Registration and ownership
- Single team with roles **admin** and **viewer**. No multi-tenancy, no per-machine ownership in release 1.
- Registration uses an **admin-issued, one-time, expiring enrollment token**. The machine record is created for the IP the agent reports.

### E. Database design
- Metrics are stored as **wide rows per sample** (typed nullable columns; null = unavailable), time-partitioned, with 30-day raw retention via partition drop and hourly rollups for charts.
- Idempotency: unique batch ID plus (ip, sample time).
- Processes: top-N snapshots as a time series retained for 30 days at a tiered resolution (5-second resolution for 24 hours, then one snapshot per minute; see L, which updated this on 2026-12-01); full inventory keeps the latest snapshot plus a short rolling history (default 24h, configurable). No command lines, environment variables or user content.
- Final tables, columns, indexes and delete behavior are produced by the database stories and reviewed before migrations.

### F. API contracts
- Versioned under `/api/v1`. Machine routes: `/api/v1/machines/{ip}/...` with canonicalized, URL-encoded IP. Agent routes: `/api/v1/agent/*`.
- Errors use RFC 9457 problem+json with request IDs. Cursor pagination with a maximum page size.
- Exact request/response schemas are defined in the contracts stories and live in `packages/api-contracts`.

### G. Agent behavior
- Default intervals: CPU/RAM 2s; GPU/slower metrics 5s; batch send 5s; heartbeat 15s; top processes 5s; full inventory 30s.
- Configuration is server-driven, delivered via heartbeat, with floor/ceiling limits.
- SQLite queue is bounded (default 100 MB or 24h). On overflow the oldest raw samples are dropped and a counted gap is recorded. Retry uses exponential backoff with jitter, capped at 5 minutes.
- Self-update is out of release 1.
- GPU support: **NVIDIA only** (NVML/nvidia-smi). Other vendors report unsupported (null + capability metadata, never zero).

### H. Docker
- Docker agent supported on **Linux hosts only**: read-only /proc and /sys mounts, non-root, no privileged mode, no broad host mounts.
- Windows hosts are monitored with the **native Windows Service**. Windows containers are out of scope.
- Host metrics and container metrics are never conflated. Docker is also used for backend and web images.

### I. Dashboard behavior
- **5-second polling** (paused when the tab is hidden). No SSE/WebSocket/Supabase Realtime in release 1.
- Chart ranges: 15m, 1h, 6h, 24h, 7d, 30d with server-side downsampling.
- Alerts: **acknowledge only**, in-app only. No mute, escalation, email or Slack in release 1.

### J. Analysis and recommendations (defaults, tunable)
- Severities: Warning and Critical.
- CPU and RAM: warning >= 85%, critical >= 95%, sustained 5 minutes. Disk: warning >= 85%, critical >= 95% (no window). GPU: warning >= 90% sustained 5 minutes. Offline: 3 missed heartbeats (45s).
- Hysteresis: alert clears after 5 consecutive points below threshold. One open alert per machine+rule (deduplication); 15-minute cooldown after clear.
- Recommendations are rule-based and show the triggering evidence. No automatic remediation.

### K. Hosting and delivery
- Provider-neutral: release 1 targets **Docker Compose on a single VM/host**; provider chosen later.
- Registry: **GHCR**. CI/CD: GitHub Actions with tagged releases.
- Supabase: separate dev and prod projects. Secrets: GitHub Environments plus host environment variables/Docker secrets.
- Migrations run through the Supabase CLI as a gated pipeline step. Rollback = previous image tag plus forward-fix migrations.

### L. Database design details (approved 2026-12-01)

Approved from the draft ERD and data dictionary in `docs/database/` (still a proposal for the E2-2 design review; no migration is written before that review).

- **Top-N process history:** capture stays every 5 seconds. Storage keeps 5-second resolution for 24 hours, then one snapshot per minute until 30 days. This replaces the earlier "5 s for 30 days" shape, because that shape is about 1 billion rows (roughly 100-140 GB) at 100 agents. A snapshot is a deduplicated union of the top processes by CPU and by memory, about 20 rows (`top_n` default 20).
- **Metric tables:** two wide tables by cadence: fast (CPU/RAM, 2 s) and slow (GPU, disk and network totals, 5 s).
- **Per-device detail:** per-disk, per-NIC and per-GPU rows live in a separate table with a 30-second default interval. Scalar totals stay at 5 seconds.
- **Partitioning:** daily partitions managed by `pg_cron` plus SQL functions. Samples older than the retention window, or too far in the future, are rejected at the API (the threshold is set in the contracts story).
- **Foreign keys:** `ON DELETE RESTRICT` everywhere, no `ON UPDATE CASCADE`. Machines are never deleted in release 1.
- **Rollup retention (approved 2026-12-02, SMD-11):** hourly rollups are kept 12 months. No 5-minute rollup; windows up to 30 days are downsampled server-side from raw partitions.
- **Application schema (approved 2026-12-02, SMD-12):** application tables live in a dedicated `app` schema that PostgREST does not expose; `public` stays empty. RLS is enabled on every table.
- **Machine key validation (approved 2026-12-02, SMD-12):** besides IPv4 and `/32`, `machines.ip_address` also rejects `0.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`, `224.0.0.0/4` and `255.255.255.255`.
- **Machine status (approved 2026-12-02, SMD-11):** offline/stale is a derived `machine_status` view, not a stored column. Offline at 45 s without a heartbeat (decision J); stale after 24 hours.

### M. Epic E2 delivery decisions (approved 2026-12-03, "approve with changes")

- **IP history table name:** `agent_ip_history` (not `agent_ip_assignments`). An agent's current IP is its open history row (`ended_at IS NULL`); `agents` has no IP column.
- **`profiles`:** a minimal `app.profiles` table is created in SMD-13 (tokens and revocations reference it). RLS policies and role helpers are added in SMD-19.
- **Enrollment token validity:** a `valid_enrollment_tokens` view returns only unused, unexpired tokens.
- **Retention (decision 8):** the audit log is kept 12 months (append-only). Closed alerts and their recommendations are kept **45 days** (purged daily by `purge_closed_alerts`, SMD-172; the length is `retention_settings.closed_alert_days`) (changed from the recommended 90). Purge jobs for these two are not part of SMD-20, whose acceptance criteria forbid retention from deleting alerts or the audit log; see the open item below.
- **Agent interval limits (decision 11), floor to ceiling in seconds:** CPU/RAM 1-30 (default 2); slow metrics 2-60 (5); per-device 10-300 (30); batch send 2-60 (5); heartbeat 5-15 (15, because offline is 45 s without a heartbeat); top processes 5-60 (5); full inventory 10-300 (30); `top_n` 5-50 (20).
- **E2 delivery:** one branch (`feature/SMD-9-database-supabase`), one commit per story, one pull request. The 100-agent load test in SMD-21 is skipped for now, so SMD-21 is not completed.

### N. API contract decisions (approved 2026-12-03, "go with all recommendations")

Details, options and the field-to-column map are in `docs/api/contracts.md` (SMD-23, E3-1). Approved:

- **Authentication:** agents send `Authorization: Bearer <credential>` plus `X-Agent-Id`; dashboard users send their Supabase Auth access token. No route carries `machine_id` or an `agent_id` as a machine key; revoke and rotate are `POST /api/v1/machines/{ip}/agent/...`.
- **Idempotency:** `batch_id` (UUID) in the body; a repeated batch returns `200` with `already_accepted: true`. A batch is accepted whole or rejected whole; a `400` is not retried by the agent.
- **Limits:** 1 MiB body (2 MiB for the process inventory), 500 samples per batch, 100 top snapshots per request, 5000 inventory processes, page size 200 (default 50), explicit windows at most 30 days. Samples more than 5 minutes ahead or older than 30 days are rejected; out-of-order batches are accepted.
- **Formats:** RFC 3339 UTC with milliseconds; IPv4 in canonical form with no leading zeros (stricter than the database); IPv6 colons percent-encoded in paths, IPv6 not accepted as a reported IP.
- **Batch shape:** three arrays (`fast`, `slow`, `devices`) matching the three sample tables; `mem_total_bytes` is transport-only and the API derives `mem_used_pct`; no per-agent sequence number; process data has its own endpoints, each recorded in the ledger.
- **Top processes:** two ranked lists (by CPU and by memory), each at most the machine's `top_n`.
- **IP changes:** only enroll and heartbeat re-associate an agent; data endpoints answer `409 agent_ip_mismatch`.
- **Heartbeat configuration:** mirrors all seven intervals, `top_n`, queue limits and the interface override, with the approved floors and ceilings.
- **Rollups serve chart ranges of 7 days and longer** (7 d: 1 h buckets, 30 d: 2 h buckets), with the incomplete current hour from raw samples. **This replaces the 2026-12-02 note that rollups serve only data older than 30 days.**
- **Release 1 includes admin settings contracts** (machine and default agent configuration, alert rule tuning). User/profile management endpoints and retention-setting endpoints are not part of E3.
- **Rotation:** issuing a new credential invalidates the old one immediately; automatic delivery with a grace period is decided in E6-1.

### O. Agent collector approach (approved 2026-12-04, Option 1; details in `docs/agent/collector-approach.md`)
- Linux: `/proc` and `/sys` through `node:fs`; no dependency, no child process.
- Windows: hybrid. `node:os` for CPU and RAM; fixed native executables for network totals and GPU; one lean persistent PowerShell host for processes, disk I/O, per-interface counters and the default route.
- GPU: `nvidia-smi` in loop mode with the fixed query; restart if silent for 15 s. No NVML binding.
- Windows overhead budget raised to **3% of one core and 160 MB** (measured 3.0%, about 196 MB total before the planned reductions); Linux keeps 2% and 100 MB, to be confirmed by measurement.
- **Open (2026-12-04, needs the user's decision):** the implementation measured **3.2% of a core and about 156 MB steady (214 MB peak at start-up)** on Windows, slightly over the 3% / 160 MB budget. Options: raise the Windows budget to 3.5% and 220 MB; lengthen the Windows top-process interval to 10 s; or keep the budget and recycle the host sooner. Also to confirm: the `nvidia-smi` field list is longer than the one approved (added `index`, `name`, `power.draw`, `driver_version`) and `fsutil` is not used.
- External command allow-list as in section 6 of the document (absolute paths, no shell, fixed arguments, timeouts). No new dependencies. Options 2 (native binding) and 3 (compiled helper) rejected for release 1.

### P. Agent queue and transport (approved 2026-12-04, all recommendations; details in `docs/agent/queue-transport-design.md`)
- **SQLite:** `node:sqlite` (built in, no dependency) behind a `QueueStore` interface so `better-sqlite3` can replace it later. The agent requires **Node 22.15 or newer**. If `node:sqlite` fails on the CI Node 22 jobs, stop and ask before installing anything.
- **Queue:** one `queue.db`, WAL, single process (exclusive lock). Samples are stored one per row with the collection-time IP; a batch freezes its rows under one `batch_id`, so a retry, restart or crash resends the same batch. One batch in flight at a time, oldest first.
- **Responses:** `200`/`already_accepted` acknowledges and deletes; any `400` is dropped and counted (never the payload logged); `401 credential_revoked` stops sending but keeps collecting into the bounded queue; other `401`s and `409 ip_already_claimed` pause; `409 agent_ip_mismatch` triggers a heartbeat; `429`, `5xx` and network errors retry with backoff (1 s doubling, cap 300 s, 50% to 100% jitter, reset on success). The heartbeat keeps its 15 s interval with 10% jitter and does not share the delivery backoff.
- **IP change and queued data (option C):** batches are single-IP and tagged with the collection IP, never rewritten. A batch whose IP differs from the current association is **held** (not sent, still bounded by age and size) until E7 decides, with an additive `collected_ip` contract field, whether the server may attribute it to the old record using `agent_ip_history`. **Contract section 2.11 ("resend with the new IP") is not applied to such batches.**
- **Overflow:** drop the oldest pending raw samples down to 90% of the limit, record a counted gap (`size`, `age` or `corrupt`); counters survive restarts and go out in the heartbeat `queue` object. Gap time ranges are logged, not sent (no contract field in release 1).
- **TLS:** OS certificate store through `tls.getCACertificates('system')` plus an optional extra CA file (added, not replacing); TLS 1.2 minimum; no skip-verification option; the agent refuses to start with `NODE_TLS_REJECT_UNAUTHORIZED=0`; `http://` URLs rejected; no redirects. Client is `node:https` with keep-alive. No new npm dependency in E5.
- **Enrollment gate:** `unenrolled` collects nothing; with a credential **and a stored verified IP** the agent collects at once, even offline; sending waits for the heartbeat when the detected IP differs from the stored one.
- **Snapshots:** top-process and inventory are replace-latest in the queue (a 5-minute ring is a one-line alternative).
- **Clock skew (E5-9):** sample times are never changed; the offset measured by the heartbeat is logged and reported; batches the server rejects for skew are dropped and counted.

### Q. Enrollment, credentials and IP claims (approved 2026-12-05, all recommendations; details in `docs/security/enrollment-credentials-design.md`)
- **IP claims:** every enrollment token carries a **required** `bound_cidr` (IPv4, prefix 8 to 32) and the agent inherits it. Enrollment, heartbeat re-association and every IP claim must fall inside it, else `403 ip_not_allowed` (new, not retryable; the agent pauses and probes with backoff). At most **5 IP changes per agent per rolling 24 hours** (`429 rate_limited`, audited). A re-association copies `os_family` from the agent's previous machine record (`machines.os_family` is NOT NULL).
- **IP reuse:** association history is kept and shown (`associations` in the machine detail, a dashboard notice, chart markers); no merge, split or composite key. Enrolling on an IP that already has a machine record is history reason `reinstall`.
- **Secrets:** 32 random bytes, URL-safe Base64, prefixes `smdt_` (token) and `smdc_` (credential); stored as lowercase hex SHA-256 (no slow hash: 256-bit random); credentials looked up by `agent_id` and compared in constant time, with the same work for unknown ids; malformed input fails before any database access. `401 credential_revoked` only for a correct credential of a revoked agent, otherwise `credential_invalid`. Token expiry default 24 h, 1 to 168 h, judged by the server clock. Redemption is one atomic statement in one transaction.
- **Host storage:** Linux 0600 file in a 0700 directory, or systemd `LoadCredential`; Docker secret file; Windows DPAPI (CurrentUser of the service account) through a fixed, encoded one-shot PowerShell script that reads the data from standard input, plus a restricted directory ACL set with a fixed `icacls` call (both added to the command allow-list). If DPAPI is unavailable the agent refuses to start, with no plain-file fallback. The agent refuses a credential or token file that group or others can read. The enrollment token is read from a prompt, a file or standard input, **never a command-line value**.
- **Rotation:** agent-generated, two-phase, 10-minute grace period. New M7 (admin requests rotation), new A6 (agent submits `new_credential_hash`), optional `rotate_credential` in the A2 response; the first successful request with the new credential promotes it. New `agents` columns `next_credential_hash`, `next_credential_expires_at`, `rotation_requested_at`. M6 (immediate rotation, returned once to the admin) stays as the emergency path; revoke and re-enroll is the other. **This replaces the epic's "the server delivers the credential in the heartbeat", which would need plaintext at rest.**
- **Revocation:** no authentication cache in release 1, so it takes effect on the next request. If a cache is ever added its lifetime never exceeds 5 seconds and revoke and rotate clear it.
- **Rate limits (defaults, tuned in E6-10):** per agent 5 requests/s sustained, burst 40; enrollment per source IP 10/min and 100/h, per token hash 5 attempts then 10 minutes; authentication failures per (source IP, `agent_id`) 10/min then 30 s, per source IP 30/min.
- **Audit:** state changes are written in the same transaction (fail closed); high-volume failures are aggregated to at most one event per minute per source and kind, with a count. Labels are free text, never logged or put in `details`.
- **Held for E7-1:** what the API does with queued batches taken under an older IP (the `collected_ip` field of decision P).

### R. Backend design (approved 2026-12-05, all recommendations; details in `docs/api/backend-design.md`)
- **Queued batches under an old IP:** an optional `collected_ip` on the metrics, top-process and inventory requests (default `reported_ip`). `reported_ip` must still equal the agent's current association; `collected_ip` is accepted if it is the current IP **or** `agent_ip_history` shows this agent held it covering the batch's first and last sample time (tolerance 5 minutes either side); otherwise `400 collected_ip_not_held` (not retryable). Ledger and samples are written under `collected_ip`. The agent sends held batches this way (a new story).
- **Database access (changes decision K):** a direct Postgres connection through the Supabase pooler (transaction mode, TLS verification always on, optional CA file) with a least-privilege login role `smd_api`, whose password is set outside the repository. **Writes only through `security definer` SQL functions** in `app` (`ingest_metrics_batch`, `ingest_top_snapshots`, `ingest_process_inventory`, `record_heartbeat`, and the E6 functions): `smd_api` has `execute` on them and no insert, update or delete on any table. **Reads** are parameterized `select`s with a read policy `to smd_api`; credential and token hash columns only for the authentication and enrollment paths. **The API no longer needs the service-role key**: the environment schema drops `SUPABASE_SERVICE_ROLE_KEY` and adds `DATABASE_URL` (secret), optional `DATABASE_CA_FILE`, `WEB_ORIGINS` and `CURSOR_SIGNING_KEY` (at least 32 bytes; signs cursors valid 15 minutes). The ESLint rule that keeps the key out of the web app and the agent stays.
- **Ledger:** `ingest_batches` gains `kind` (`metrics`, `top`, `inventory`) and `response jsonb` (the counts of the first acceptance, so a repeated batch is answered with them). Top and inventory ledger rows are purged after **6 hours**, metrics rows after 48 hours.
- **Dashboard authentication:** Supabase Auth in the browser (anon key, sign-in only), the access token as a Bearer; Express verifies signature (cached published keys), expiry, issuer `<SUPABASE_URL>/auth/v1` and audience `authenticated`, then loads the `profiles` row on **every request** (a disabled profile gets `403 forbidden` at once; no role cache in release 1). `401 session_invalid` for a bad token. Agent credentials are never accepted on dashboard routes and tokens never on agent routes. Routes are declared through one function that requires a contract and a guard; a test fails if a registered route lacks one; an undeclared path is a problem+json `404`. CORS is an exact-origin allowlist, no credentials mode. **To verify in E7-4:** the dev project's signing method (asymmetric keys or the shared secret).
- **Machine status:** unchanged: `online`, `offline`, `stale` as in the `machine_status` view (a new value would break the contract). An optional, additive `agent_state` (`active`, `moved`, `revoked`, `none`) on D1 and D2, derived at read time, never exposing an `agent_id`.
- **Alert acknowledgement:** admins only, unchanged; the acknowledging user is recorded and audited.
- **Performance targets (validated in E11 at 100 agents, about 50 requests a second):** ingestion and heartbeat p95 under 200 ms; latest values, inventory and machine list under 300 ms; history under 500 ms. They are targets, not measurements.
- **New packages approved (installed in the story that first uses each):** `pg` with `@types/pg` (E7-3), `jose` (E7-4), `pino` and `cors` (E7-2). Not approved and not needed: `helmet`, `supertest`, `express-rate-limit` (E6-10 decides).
- **Details:** a caller's `X-Request-Id` is accepted only if it matches `^[A-Za-z0-9._-]{8,64}$`; readiness is `GET /api/v1/ready` (200 or 503, no detail, checks the database) while `GET /api/v1/health` stays `{ "status": "ok" }`; graceful shutdown waits up to 10 seconds; body limit 1 MiB (2 MiB for the inventory) applied after authentication; a database outage during ingestion is `503 storage_unavailable` with `Retry-After`; logs are JSON to standard output with request id, route, status and duration and never a body, header value or credential.

### S. Machine registry API (approved 2026-12-05, "A, B and C as recommended"; story SMD-81)

- **A.** Additive optional contract fields: `agent_state` on D1 and D2; `replaced_by_ip` and `ip_history` (at most 20, IPs and times only, never `agent_id`) on D2.
- **B.** The D1 cursor is bound to its sort and order, unsigned for now (signing stays with E7-13).
- **C.** `q` matches an IP prefix or a hostname substring; LIKE wildcards are escaped.
- The ticket text "bounded" page size is met by the contract's rejection of a `limit` above 200 (`400`), not by clamping.

### T. Agent queue directory (approved 2026-12-06; story SMD-174)

- The queue directory is the optional env var `AGENT_QUEUE_DIR`, with a per-OS default (`/var/lib/smd-agent/queue`, Windows `%ProgramData%\SmdAgent\queue`). It is created owner-only and the agent refuses to start if it cannot be created or opened.

### U. Frontend (approved 2026-12-06, all recommendations; story SMD-92; details in `docs/frontend/design.md`)

- Hand-built components with CSS Modules and CSS variables (D1); Recharts for time series, hand-built SVG for sparklines (D2); SWR over a typed fetch client for polling (D3); `@supabase/supabase-js` client-side session with the token as Bearer, no cookies or BFF (D4); all data fetched in the browser from the Express API (D5); the route tree and URL-as-selected-machine rule (D6, D7); role-based visibility with the API as the enforcer (D8); Playwright CI job added in SMD-111 (D9).
- Dependencies approved, each installed by the story that first needs it: `@testing-library/react` and `jsdom` (SMD-93, installed), `swr` (SMD-94), `@supabase/supabase-js` (SMD-95), `recharts` (SMD-100).

### V. Analytics, alerts and recommendations (approved 2026-12-06, all recommendations; story SMD-113; details in `docs/analytics/design.md`)

- **Points and cadence (1, A):** 15-second epoch-aligned buckets (the average of the samples in the bucket), evaluated every 15 s; a bucket without a sample from a slower source takes the latest sample no older than 1.5 times the machine's configured interval (never under 15 s), else it is missing. A cycle evaluates buckets that ended at least 15 s ago; evaluation is stateless, so late data counts while its bucket is inside the window, and data older than the window (a drained backlog) is not replayed into alerts. Time is the database's `now()`.
- **Sustained and missing data (2):** every bucket of the window at or above the threshold (20 buckets for 5 minutes). A missing bucket means "not proven": it never opens or escalates, never clears, and does not reset the clearing run (the state is held).
- **Severity (3):** one alert per key; it opens at the highest severity proven, escalates at once, de-escalates or clears with 5 consecutive buckets below, each change recorded in a history.
- **Subject key (4):** `(machine IP, rule, subject)` with a `subject` column (`''` machine-wide, the volume name, the GPU index); the disk and GPU rules read the per-device samples. Arrives as a new migration; applied migrations are never edited.
- **Cooldown (5):** a re-breach inside the 15 minutes is recorded as a suppressed event and opens nothing, unless it is more severe than the cleared alert's peak severity; a persisting problem opens a new alert when the cooldown ends.
- **Offline (6):** critical only, 45 s without a heartbeat, only for machines with an active agent on that IP that have heartbeated at least once; clears after 2 consecutive cycles seen online using a small persisted counter (`clear_streak`, `last_evaluated_at`); threshold rules are not evaluated for an offline machine. The heartbeat stores the agent's queue depth (`agents.last_queue_depth`, `last_queue_oldest_at`) for the offline recommendation.
- **Engine (7, D):** a separate worker process, a second entry point of `apps/api` (no new app); a database lease row (`evaluator_lease`, TTL 45 s, renewed each cycle) instead of an advisory lock because of the transaction pooler; pure TypeScript evaluation; one `apply_alert_actions` function with compare-and-set writes, history and audit in one transaction; a new least-privilege role `smd_worker` (select on the sample, machine, agent and alert tables without credential columns; execute on exactly the lease and apply functions); a health endpoint, per-cycle logs, graceful shutdown. Target: a 100-machine cycle under 2 s at p95, checked in E9-13 and E11-7.
- **Acknowledgement, history, versions, audit (8, B, C, E):** an acknowledged alert stays open; escalation clears the acknowledgement and records it; `alert_events` is the append-only history; `alert_rules.version` is copied onto the alert and the thresholds into its evidence; opens, escalations, de-escalations, clears and acknowledgement resets are audited by the system actor in the same transaction.
- **Recommendations (9):** the five templates of the design (CPU, RAM, disk, GPU, offline), rendered text stored, process names only from the nearest top-process snapshot within 60 s (else "not available"), disk time-to-full only with at least 24 hours of samples, labeled an estimate; one recommendation per alert and severity, a new entry supersedes the previous on a severity change, kept after the alert clears. Agent-health alerts (clock skew, queue overflow) are not part of release 1.
- **Thresholds (10):** the API serves S5 (admin only, validated, versioned, audited); the dashboard shows the rules read-only in release 1; per-machine overrides stay not approved. D12 (read) is already served, so E9-3 reduces to the additive `version` and `subject` fields.
- **Contract:** additive only: optional `subject` on the alert (D7, D8) and `version` on the alert rule (D12, S5).
- **Batches:** (1) E9-2, E9-3, E9-4; (2) E9-5 to E9-10; (3) E9-11, E9-12, E9-13.

### W. Packaging and deployment (approved 2026-12-06, all recommendations; story SMD-127; details in `docs/packaging/design.md`)

- **Agent distribution:** versioned archives per OS (`.tar.gz` Linux, `.zip` Windows) with the agent build, a **pinned Node runtime** and install scripts, plus `SHA256SUMS` and a GitHub provenance attestation. **No Authenticode in release 1** (no certificate). Apps are built with `tsc` emit and `pnpm deploy --prod`: no bundler, no new dependency.
- **Windows:** WinSW as the service wrapper, running as the virtual account `NT SERVICE\SmdAgent` (in Performance Monitor Users, not LocalSystem), DPAPI in that account's scope. Fallback after a real-host check: a dedicated local account. Elevation only to install.
- **systemd:** dedicated `smd-agent` user, `StateDirectory`, `LoadCredential`, strict hardening; `ProtectProc`, `ProcSubset`, `MemoryDenyWriteExecute` and `PrivateDevices` deliberately not set (they break process, memory, V8 and GPU monitoring).
- **Docker agent (reviewed elevated set):** host network namespace (required for the real IP); host `/proc` read-only at `/host/proc`; read-only per-path disk mounts chosen by the admin; the host `os-release` file read-only; **no `/sys`, no `pid: host`, never privileged, no Docker socket**; `cap_drop: ALL`, `no-new-privileges`, read-only root, fixed non-root user, limits; state in a named volume; credential as a Docker secret. Agent changes: `AGENT_HOST_PROC`, `AGENT_HOST_OS_RELEASE`, `AGENT_DISK_PATHS` and a refusal to start when misconfigured in a container.
- **GPU in Docker:** opt-in profile with the NVIDIA container toolkit; documented, **unverified** (no GPU host).
- **TLS:** Caddy; **both modes documented**: public domain with automatic certificates, and private network with an internal CA or provided certificates (agents trust it through `AGENT_CA_FILE`). One host name: `/api/*` to the API, the rest to the web app.
- **Web:** `output: 'standalone'`; the public settings are read at **runtime** (one image for every environment), coordinated with the E8 owner; CSP report-only for one release, then enforcing.
- **Compose:** only the proxy publishes ports; web, API and worker on an internal network; non-root, read-only, `cap_drop: ALL`, limits, health checks and ordering; hosted Supabase not in Compose; **migrations never at container start**; separate production and development profiles.
- **Images and secrets:** distroless Node 22 (non-root) pinned by digest, multi-stage, production dependencies only; tags are the commit SHA and the semantic version; Trivy scan, SBOM and attestation in the release job; the `*_FILE` convention for secrets (`DATABASE_URL_FILE`, `WORKER_DATABASE_URL_FILE`, `SUPABASE_JWT_SECRET_FILE`).
- **Verification limits (stated):** images, Compose and the smoke test are verified in CI; the Windows service and the systemd unit need a real-host check; GPU in Docker is not verified.

### X. Testing and quality (approved 2026-12-06, all recommendations; story SMD-141; details in `docs/testing/strategy.md`)

- **Quality gate:** at least 80% line coverage on the critical modules only (validation, ingestion, authentication and the agent guard, the alert engine, the agent queue), as per-path Vitest thresholds in CI; tracked, not gated, elsewhere. The thresholds are switched on in E12-2 after the first full run shows the real numbers.
- **Load and soak environment:** a local Supabase stack plus the real images on one dedicated machine or VM; never production; the cloud dev project is not used for load without approval and a cost check.
- **Load generator:** a purpose-built Node simulator reusing the real contracts and agent transport (no new dependency; k6 not adopted), plus three to five real agents.
- **Hardware matrix (available to the owner):** Ubuntu 24.04 or 22.04, Debian 12, Windows 11, Windows Server 2022, one NVIDIA GPU host, a Docker host, and a physical machine plus a VM (added by the owner the same day). Anything else is reported as not verified.
- **Security testing:** internal review per the security-review skill, the E6-13 attack suite against the full stack, automated scans, an OWASP ZAP baseline scan; no external penetration test unless requested.
- **Acceptance:** a written checklist from the approved scope and decisions, signed off by the product owner.
- **Performance targets (confirmed):** 100 agents at default intervals (about 50 requests per second); ingestion p95 under 200 ms; latest reads p95 under 300 ms; 30-day history reads p95 under 500 ms; evaluation cycle under 5 s; agent overhead under 2% of one core and under 100 MB (the Windows budget still waits for the owner).
- **Defects:** severity S1 to S4 as defined in the strategy page; Bug issues linked "is caused by" to their story; a fix is re-tested by the same case; exit needs no open S1 or S2.

### Y. CI/CD, release, operations and documentation (decided 2026-12-06 on the owner's delegation; story SMD-154; details in `docs/cicd/design.md`)

- **Release:** trunk-based; a release is the tag `vX.Y.Z` (SemVer) on `main`, one product version at first; hotfixes branch from the tag; agent and API contract versions tracked in a compatibility matrix.
- **Pipeline:** pull requests and `main` run all current jobs plus `coverage`; a nightly audit and a short simulator smoke; long load and soak are manual (decision X).
- **Scanning:** fail on high or critical (dependency audit, Trivy on all images, CodeQL, dependency review); exceptions only with a reason and an expiry date that a script enforces; GitHub push protection (owner action).
- **Deployment:** **manual, documented and checked procedure in release 1**; the approval-gated SSH workflow is designed, not built, until the owner has a host and approves the host credential; no self-hosted runner.
- **Migrations:** applied before the new version, additive; forward-fix only; confirmed backup and Environment approval for production; destructive migrations need explicit owner approval; a manual `migrate` workflow only.
- **Rollback:** server by previous image tag; agents never rolled back automatically; the API keeps accepting previous contract versions.
- **Documentation:** Markdown in the repository, reviewed in pull requests; **API reference generated from the contracts by a script with a CI drift check** (no OpenAPI dependency).
- **Backup:** Supabase managed backups (point-in-time recovery depends on the plan: owner to confirm); working targets RPO 24 h and RTO 4 h; restore drill as a run book.
- **Platform monitoring:** our agent on the host, health endpoints, an external uptime check (owner to pick), structured logs.
- **Owner actions (not done by me):** branch protection and required checks, push protection and Dependabot, the `production` Environment reviewer, Supabase plan and backup confirmation, the uptime service.

### Repository and tooling
- Layout as in CLAUDE.md section 11. Node 22 LTS, pnpm workspaces, Zod for runtime validation, Vitest, Playwright, ESLint + Prettier, Husky hooks.
- Trunk-based development with short-lived feature branches and pull-request review.
- Load target to validate: 100 agents at default intervals (decision X).

## Still deferred (not approved; do not assume)

- Database details still open (see `docs/database/erd.md`): the Express database access path (RPC per batch vs a direct Postgres connection, which would add a `DATABASE_URL` secret); how the audit log (approved at 12 months) is purged, since it is append-only for every role and a purge needs a controlled exception; recommendations that are not linked to an alert have no retention yet. (The closed-alert purge, 45 days, is SMD-172: done.)

- Tuning of the J threshold values and the 100-agent load target after measurement.
- IPv6 support.
- AMD and Intel GPU support.
- Email/Slack notifications, alert mute and escalation.
- Agent self-update.
- Windows containers.
- Multi-tenancy, per-machine ownership, or a composite (site + IP) key.
- Production hosting provider selection.
- AI-assisted recommendations (provider, privacy, cost).

## Instruction to Claude

When the user asks to finalize any deferred item:
1. Explain options and implications.
2. Ask for explicit approval if the choice materially changes architecture, security, schema, or cost.
3. After approval, update this file and all affected project instructions.
4. Do not infer approval from a request to explain or compare options.
