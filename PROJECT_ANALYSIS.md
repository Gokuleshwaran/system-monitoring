# PROJECT_ANALYSIS.md — System Monitoring Dashboard

Analysis date: 2026-12-06. Branch analysed: `fix/ci-images-worker-race` (HEAD `2ad9610`, working tree clean, one commit ahead of `main`'s E10 batch 3).

## How this was produced, and what is verified

This is a read-only analysis. No code, configuration, schema or dependency was changed, nothing was installed, no migration, build or test run was executed. Test counts quoted below come from `docs/HANDOFF.md`, **not** from a run I did.

- **Verified by reading source:** the root manifests, the API composition (`apps/api/src/{index,compose,app,server}.ts`, `http/routes.ts`), the auth guards, the env schemas, the worker entry/cycle/scheduler, the agent entry (`main.ts`), the agent queue schema, the contract registry, the migration inventory (object names, cron jobs, RLS policies, ingest function header), the Compose file, the CI workflow, the Dockerfile headers and the frontend shell.
- **Not read line by line (treated as "documented, spot-checked"):** the ~11,800 lines of agent source, the bodies of most SQL functions, most repositories, the recommendation templates, most test files and the packaging install scripts. Where I describe their behaviour I rely on file headers, names and the design docs, and I say so.
- **Not verifiable here:** a live Supabase project, a real sign-in, a real agent→API→DB run, Docker image builds. `docs/HANDOFF.md` says the real end-to-end run has never been done.
- **Known drift:** `docs/HANDOFF.md` is dated before E9/E10 merged. Its "E9/E10 not started" rows are stale (git history shows E9 batches 1–3 and E10 batches 1–3 merged). Its "S5 is not served" statement is also stale: `KNOWN_UNSERVED` in `apps/api/src/route-coverage.test.ts:39` is now empty and `apps/api/src/routes/alerts.ts` references S5.

---

## 1. Project overview

### 1.1 What it is

A centralized monitoring platform for **authorized physical computers and VMs** (Windows and Linux). A small agent on each machine collects CPU, memory, disk, network, NVIDIA GPU, system details and processes. It sends them over authenticated HTTPS to an Express API, which stores them in Supabase PostgreSQL. A rule-based analytics worker raises alerts and plain-language recommendations. A Next.js dashboard is meant to display everything.

### 1.2 Problem it solves

One place to see the health of a fleet of machines you administer, without opening each one: current load, history, which processes are the culprits, and when something crosses a threshold. The first release is deliberately **read-only**: it observes and advises and never changes the host (`CLAUDE.md` §6, §8).

### 1.3 Intended users

Two roles in a **single team** (no multi-tenancy): `admin` (issues enrollment tokens, revokes/rotates agents, edits settings, acknowledges alerts) and `viewer` (read-only). Enforced in `apps/api/src/auth/guards.ts` and in RLS policies.

### 1.4 Primary objectives (from `CLAUDE.md`)

Transparent rule-based analysis first (AI later); IP address is the machine identity; secure, least-privilege enrollment and credentials; reliable ingestion that survives outages; read-only, privacy-preserving collection.

### 1.5 Maturity at a glance

| Area                                                                               | State (verified from source/git)                                                                     |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Agent (collectors, queue, delivery, heartbeat, enrollment, credentials, packaging) | Implemented and merged; real run against API+DB not done                                             |
| API (all contract routes)                                                          | Implemented; every contract is served (the `KNOWN_UNSERVED` set is empty)                            |
| Database (migrations, RLS, ingest functions, retention, roles)                     | Implemented, 26 migrations, pgTAP tests in `supabase/tests/database`                                 |
| Analytics worker (alerts, lifecycle, recommendations)                              | Implemented (E9), second entry point of `apps/api`                                                   |
| Packaging (Docker images, Compose stack, native installers)                        | Implemented (E10); deployment checklist not yet reviewed by a second person (its own words)          |
| **Web dashboard**                                                                  | **Shell only.** Login, auth guard, API client, role-aware nav, CSP. **No data pages exist** (see §9) |

---

## 2. Technology stack

| Layer     | Technology                                                                                                                                                                      | Where                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Monorepo  | pnpm workspaces, Node ≥ 22 (`.nvmrc`, `engines`), TypeScript ~5.9                                                                                                               | `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json` |
| Web       | Next.js 16, React 19, SWR, `@supabase/supabase-js` (sign-in only), CSS Modules                                                                                                  | `apps/web`                                                  |
| API       | Express, Zod, `jose` (JWT), `pg` pool (direct pooler connection)                                                                                                                | `apps/api`                                                  |
| Database  | Supabase PostgreSQL, `pg_cron`, RLS, partitioned tables, `SECURITY DEFINER` functions                                                                                           | `supabase/migrations`                                       |
| Agent     | Node 22.15+ (built-in `node:sqlite` for the queue), PowerShell host on Windows, `/proc` on Linux, `nvidia-smi` for GPU                                                          | `apps/agent`                                                |
| Shared    | `@smd/api-contracts` (Zod endpoint contracts, mocks, fixtures), `@smd/validation` (IP, time range, pagination, env), `@smd/shared-types` (error codes, limits, secret prefixes) | `packages/*`                                                |
| Packaging | Docker (distroless Node), Docker Compose, Caddy reverse proxy, systemd unit, Windows service                                                                                    | `infrastructure/`                                           |
| Quality   | Vitest, Playwright, ESLint 10 + Prettier, Husky pre-commit/pre-push, GitHub Actions                                                                                             | `.github/workflows/ci.yml`, `.husky`                        |

Why these (as documented/observable): TypeScript end to end lets contracts be shared as Zod schemas so the API, agent and web validate the same shapes; Supabase gives managed Postgres + Auth; SQLite gives the agent a crash-safe local buffer without a daemon.

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Host["Monitored machine (Windows/Linux, physical or VM)"]
    COL[Collectors<br/>cpu/mem, disk/net, GPU, processes]
    NORM[Normalize + validate]
    Q[(SQLite queue)]
    DEL[Batch + delivery loop<br/>retry/backoff]
    HB[Heartbeat]
    COL --> NORM --> Q --> DEL
  end

  subgraph Server["Docker Compose host"]
    PX[Caddy proxy :80/:443<br/>TLS]
    API[Express API :4000<br/>role smd_api]
    WRK[Analytics worker :4100 health<br/>role smd_worker]
    WEB[Next.js :3000]
    PX -->|/api/*| API
    PX -->|everything else| WEB
  end

  subgraph SB["Supabase (hosted)"]
    AUTH[Supabase Auth]
    PG[(PostgreSQL<br/>SQL functions + RLS + pg_cron)]
  end

  DEL -- "HTTPS, Bearer smdc_… + X-Agent-Id" --> PX
  HB -- HTTPS --> PX
  Browser((Browser)) --> PX
  Browser -- sign-in --> AUTH
  Browser -. "Bearer access token" .-> PX
  API -- "pooler connection, writes only via functions" --> PG
  API -. "verify JWT via JWKS/secret" .-> AUTH
  WRK -- "every 15 s, lease holder" --> PG
```

Key architectural rules (all confirmed in code): the agent never talks to Supabase; the browser never talks to agents; the API holds **no service-role key** (`apps/api/src/config/env.ts` takes only `DATABASE_URL`, an optional JWT secret and the project URL); `smd_api` has no write privilege on tables, only `EXECUTE` on SQL functions (`supabase/migrations/20261205051615_create_api_role.sql` and the header of `…180000_ingest_metrics_batch.sql`).

---

## 4. Folder and file structure

```
apps/
  agent/   TypeScript agent. src/: collectors/{linux,windows,gpu}, normalize, assemble, scheduler,
           queue (sqlite-store.ts, schema.ts), batching, delivery, transport, heartbeat, credentials,
           enrollment, lifecycle, config, clock, network, logging, runtime. spikes/, test-fixtures/
  api/     Express API. src/: app.ts, server.ts, index.ts, compose.ts, http/ (routes registry, errors,
           cursor, cors, request-id), auth/ (guards, agent-guard, enrollment-guard, token-verifier),
           routes/, repositories/, db/, security/ (rate-limit, audit, secrets), worker/ (analytics)
  web/     Next.js app. src/app (login, (dashboard)), lib/{api,auth}, components/app-shell, security/csp.ts,
           proxy.ts (CSP nonce), e2e/ (Playwright)
packages/
  api-contracts/  endpoint contracts (dashboard.ts, enrollment.ts, metrics.ts, processes.ts, settings.ts,
                  heartbeat.ts, audit.ts, health.ts, roles.ts), problem.ts, mocks.ts, surface.ts
  validation/     ip.ts, time-range.ts, pagination.ts, env/
  shared-types/   errors.ts, limits.ts, secrets.ts, agent-config-limits.ts
supabase/
  migrations/ (26 files), seed.sql (local dev only), tests/database (pgTAP), config.jsonc
infrastructure/
  compose/    compose.yml, compose.dev.yml, compose.smoke.yml, Caddyfile.{public,private,smoke}, secrets/, certs/, state/
  docker/     agent.Dockerfile, node-service.Dockerfile (api + worker targets), web.Dockerfile, healthcheck.mjs
  packaging/  package-agent.mjs, agent/{linux,windows} install scripts, node-runtime.json (pinned runtime)
  scripts/    check-*.mjs guards (secrets, service-role key, strict, bundle, compose, contracts), smoke-test.mjs
docs/         per-area design docs (agent, api, analytics, database, frontend, packaging, security, testing), HANDOFF.md
.claude/      OPEN_DECISIONS.md (every approved decision), skills/, commands/ticket.md
.github/      workflows/ci.yml, CODEOWNERS, PR template
```

---

## 5. Functionality list (complete inventory)

**Agent side:** A1 enroll; collection (CPU/RAM, disk, network, GPU, system info, top processes, full inventory); queue; batching; delivery with backoff; heartbeat + live config; clock-skew handling; IP detection and change; credential storage; credential rotation; host-view check for Docker; `diagnostics` and `smoke` commands.

**API (contract ids, all in `packages/api-contracts`):**

| Id      | Method + path                                                            | Guard                | Purpose                                 |
| ------- | ------------------------------------------------------------------------ | -------------------- | --------------------------------------- |
| H1      | `GET /api/v1/health` (+ `/ready`)                                        | public               | liveness / DB readiness                 |
| D13     | `GET /api/v1/me`                                                         | session              | current user and role                   |
| D1, D2  | `GET /machines`, `/machines/{ip}`                                        | viewer               | inventory, machine detail               |
| D3, D4  | `/machines/{ip}/metrics/latest`, `/metrics/history`                      | viewer               | latest and historical metrics           |
| D5, D6  | `/machines/{ip}/processes/top`, `/inventory`                             | viewer               | process explorer                        |
| D7–D9   | `/alerts`, `/machines/{ip}/alerts`, `POST …/{alert_id}/acknowledge`      | viewer / admin (ack) | alerts                                  |
| D10–D12 | `/recommendations`, `/machines/{ip}/recommendations`, `/alert-rules`     | viewer               | advice, rules                           |
| S1–S4   | `/machines/{ip}/config` (GET/PUT), `/admin/config/defaults` (GET/PUT)    | admin                | agent settings                          |
| S5      | `PATCH /alert-rules/{rule_key}`                                          | admin                | tune an alert rule                      |
| M1–M3   | `/admin/enrollment-tokens` (POST/GET), `…/{id}/revoke`                   | admin                | enrollment tokens                       |
| M4      | `GET /admin/agents`                                                      | admin                | agent list and association history      |
| M5–M7   | `/machines/{ip}/agent/revoke`, `/rotate-credential`, `/request-rotation` | admin                | agent lifecycle                         |
| M8      | `GET /admin/audit-events`                                                | admin                | audit view                              |
| A1      | `POST /agent/enroll`                                                     | enrollment token     | register an agent                       |
| A2      | `POST /agent/heartbeat`                                                  | agent                | liveness, config, queue stats, IP claim |
| A3      | `POST /agent/metrics`                                                    | agent                | metric batch ingestion                  |
| A4, A5  | `POST /agent/processes/top`, `/inventory`                                | agent                | process ingestion                       |
| A6      | `POST /agent/credential/rotate`                                          | agent                | agent-generated credential rotation     |

**Server background:** analytics worker (alerts, recommendations); `pg_cron` retention jobs (8 jobs in migrations).
**Dashboard:** sign-in, session handling, app shell, role-aware navigation, typed API client with polling. Nothing else yet.

---

## 6. Functionality, step by step

Each entry gives: purpose, user workflow, backend workflow, DB interaction, API, frontend, dependencies, expected output. SQL function names are taken from the migrations; I did not read every function body.

### 6.1 Enrollment (A1, M1–M3)

- **Purpose:** an agent may only join with an admin-issued, one-time, expiring token carrying a mandatory `bound_cidr`.
- **User workflow:** admin creates a token (M1) → copies it once → on the host runs `agent enroll` (token via file/stdin/prompt, never a command-line value; `apps/agent/src/enrollment/token-input.ts`) → agent stores the returned credential.
- **Backend:** `apps/api/src/routes/enroll.ts`: shape check (`smdt_` prefix) → per-token throttle (5 failures → 10 min block, `security/limits.ts`) → generate `smdc_` credential → `app.redeem_enrollment_token` in one transaction (token consumed, agent + machine + IP history created, audit written). Only SHA-256 digests are stored; the plaintext credential is returned once.
- **DB:** `enrollment_tokens`, `agents`, `machines`, `agent_ip_history`, `audit_log`. Functions: `issue_enrollment_token`, `redeem_enrollment_token`, `revoke_enrollment_token`, `claim_agent_ip`.
- **Frontend:** page "Enrollment tokens" is listed in `nav-items.ts` with `built: false` → **not implemented in the UI**.
- **Output:** `201` with `agent_id` + credential; IP outside `bound_cidr` → `403 ip_not_allowed` and an audit row.

### 6.2 Agent authentication (every agent request)

`apps/api/src/auth/agent-guard.ts`: needs `X-Agent-Id` (UUID) + `Authorization: Bearer smdc_…`. Hashes the presented secret and compares in constant time against both the current and the pending digest (a dummy digest stands in for a missing one, so timing does not reveal whether an agent exists). Failures are rate-limited per (source, agent) and per source (10/min and 30/min → 429 for 30 s). A correct credential of a revoked agent returns `credential_revoked`; a wrong guess gets `credential_invalid`. Authenticated agents have a budget of 5 req/s (burst 40). **No authentication cache**: the agent row is read on every request, so revocation is immediate.

### 6.3 Metric collection → queue → delivery

1. **Collect.** `scheduler/collector-tasks.ts` runs one task per group: `fast` (CPU/RAM, 2 s), `slow` (5 s), `devices` (per-disk/NIC/GPU, 30 s), `top_processes` (5 s), `inventory` (30 s), `system` (once). A collector that misses its deadline yields `unavailable`, never 0 (`collectors/types.ts`).
   - Linux: `/proc` parsers (`collectors/linux/*`). Windows: a persistent PowerShell host (`collectors/windows/powershell-host.ts`). GPU: a long-running `nvidia-smi` stream (`collectors/gpu/nvidia-stream.ts`), NVIDIA only.
2. **Normalize/validate.** `normalize/normalizer.ts`, `normalize/processes.ts` (range checks, rate computation from monotonic time).
3. **Queue.** `queue/sqlite-store.ts` writes validated samples to SQLite (tables `samples`, `snapshots`, `batches`, `gaps`, schema in `queue/schema.ts`). Sample time is epoch-ms UTC as collected and never rewritten. Bounded by size/age; overflow drops oldest pending samples and records a counted gap.
4. **Batch.** `batching/batch-builder.ts` freezes rows into a batch with a stable `batch_id` (a retry or crash resends identical contents).
5. **Deliver.** `delivery/delivery-loop.ts` + `deliverer.ts` send every 5 s with bounded exponential backoff (`delivery/backoff.ts`); a batch is deleted from the queue only after the API acknowledges it.

- **API:** A3/A4/A5. `apps/api/src/routes/metrics.ts` validates the whole batch (schema, size, skew window), then calls `app.ingest_metrics_batch` which writes the ledger row (`ingest_batches`) and all samples atomically. A repeat `batch_id` returns the first response (`already_accepted`).
- **DB:** `metric_samples_fast`, `metric_samples_slow`, `metric_device_samples` (daily partitions), `ingest_batches`, `process_top_snapshots`, `process_inventory_current/history`.
- **Output:** acknowledgement `{batch_id, already_accepted, accepted, duplicate_samples, server_time}`.

### 6.4 Heartbeat and live configuration (A2, S1–S4)

Every 15 s (`heartbeat/heartbeat.ts`): the agent reports its IP, version, capabilities (GPU status, load-average support) and queue counters. The server (`routes/heartbeat.ts`, `record_heartbeat`) updates liveness, may move the agent to a new IP (creating a new machine record), and returns the effective config (intervals within floor/ceiling limits), `rotate_credential` and the server time (for skew). Admins edit per-machine and default config through S2/S4, stored in `agent_config` / `agent_config_defaults`.

### 6.5 IP change handling

Agent detects one primary IPv4 from the default-route interface (`network/primary-ip.ts`; override via `AGENT_NETWORK_INTERFACE`). A new IP creates a **new** machine row, the old row is kept and goes offline/stale, and the association is audited; max 5 changes per 24 h. Queued data collected under an older IP is sent with `collected_ip`, accepted only if `agent_ip_history` shows the agent held it (`ingest_metrics_batch` outcomes `ip_mismatch`, `collected_ip_not_held`).

### 6.6 Credential rotation (A6, M6, M7)

Agent-generated, two phase: the agent registers a pending credential (`register_next_credential`); both are accepted for a 10-minute grace; first use of the new one promotes it (`settle_pending_credential`). `agent/src/credentials/rotation.ts` drives it; M7 asks for a rotation, M6 forces immediate rotation. The server never sees a credential in plaintext at rest.

### 6.7 Revocation (M5)

Admin revokes the agent for a machine; `revoke_agent` closes IP history; reactivation is blocked by a trigger (`agents_block_reactivation`). The agent logs that it was revoked and stops sending; queued data stays queued; recovery is a new token and `agent enroll --replace`.

### 6.8 Machine inventory and detail (D1, D2)

`apps/api/src/repositories/machines.ts`. Status (`online`/`offline`/`stale`) is derived in the `machine_status` view: offline after 45 s without heartbeat, stale after 24 h. Optional `agent_state` (`active|moved|revoked|none`). Selected machine is the IP in the URL. **Frontend: not built** (the Machines nav item is marked built but the home page renders only a heading, `apps/web/src/app/(dashboard)/page.tsx`).

### 6.9 Latest and historical metrics (D3, D4)

`repositories/latest-metrics.ts` and `metrics-history.ts`. Bounded windows (15m, 1h, 6h, 24h, 7d, 30d) with server-side downsampling; hourly rollups (`metric_rollups_hourly`) serve long ranges. Unavailable metrics are returned as unavailable, not zero. **Frontend: not built.**

### 6.10 Process explorer (D5, D6)

Top processes at 5 s resolution for 24 h, then one snapshot/minute to 30 days (`thin_top_snapshots`); the full inventory is the latest list plus history for a configurable number of hours (`retention_settings.inventory_history_hours`). Names, PID, CPU, memory only. **No command lines** (a DB function `jsonb_has_secret_key` and `process_list_is_valid` guard payloads). **Frontend: not built.**

### 6.11 Alerts (D7–D9, S5, worker)

- **Rules** live in `alert_rules` (keys include `cpu_high`, `ram_high`, `disk_high`, `gpu_high` and an offline rule).
- **Worker** (`apps/api/src/worker`): entry `index.ts`; epoch-aligned 15 s tick (`scheduler.ts`); takes a DB lease (`lease.ts`, `evaluator_lease`) so only one instance evaluates; `cycle.ts` reads rules, machines and settled buckets, `evaluate.ts` (pure) decides per-bucket breach, `lifecycle.ts` (pure) plans open/escalate/de-escalate/clear, and one compare-and-set `app.apply_alert_actions` writes everything and audits it. Hysteresis: clears after 5 healthy buckets; one open alert per machine+rule(+subject); 15 min cooldown; missing data neither opens nor clears; threshold rules freeze while a machine is offline.
- **API/DB:** `routes/alerts.ts`, `repositories/alerts.ts`; tables `alerts`, `alert_events` (append-only history), `alert_rules`; acknowledge is admin-only (`app.acknowledge_alert`); an escalation clears the acknowledgement.
- **Frontend: not built** (Alerts nav item `built: false`).

### 6.12 Recommendations (D10, D11)

`worker/recommendation-context.ts` gathers context (nearest top-process snapshot within 60 s, disk time-to-full estimate, RAM/GPU detail, offline queue depth) and `worker/recommendations.ts` renders **template text**, advisory only, stored in `recommendations` with an evidence snapshot. If gathering fails the alert is still applied without advice. No AI is involved. **Frontend: not built.**

### 6.13 Admin: agents, audit, defaults (M4, M8, S3/S4)

`routes/agent-admin.ts`, `routes/audit-events.ts`, `routes/config.ts`. The `audit_log` is append-only (trigger `audit_log_block_changes`), 12-month retention. **Frontend: all four admin pages `built: false`.**

### 6.14 Dashboard authentication and authorization

Browser signs in with Supabase Auth (`apps/web/src/lib/auth/supabase-auth.ts`), the access token goes as a Bearer token. The API (`auth/token-verifier.ts`) verifies signature, expiry, issuer `<SUPABASE_URL>/auth/v1`, audience `authenticated` with algorithms fixed per key type; then `auth/guards.ts` loads the role from `profiles` **on every request** (disabled user loses access at once). The role matrix comes from contracts (`roles.ts`) and drives both server guards and menus.

### 6.15 Retention and maintenance (pg_cron)

Daily partition creation/drop (30-day raw), hourly rollups (kept 12 months), thinning of top snapshots, purge of ingest ledger (48 h), closed alerts (45 days), maintenance log (30 days). Jobs are wrapped by `run_maintenance_job` and logged in `maintenance_log`. Note `CREATE EXTENSION pg_cron` is in the migrations.

### 6.16 Agent commands

`agent diagnostics` (read-only JSON report), `agent smoke [seconds]` (runs collectors, checks them; used in CI), `agent enroll [--token-file|--token-stdin] [--replace]`, default = run.

---

## 7. What the application allows and does not allow

### 7.1 Allows (implemented, API level unless noted)

- Enroll Windows/Linux hosts (native service or Docker on Linux), per-token IP binding.
- Live and historical CPU, RAM, disk, network, NVIDIA GPU, system info, top and full process lists.
- Offline buffering and replay with idempotent ingestion.
- Alerts with severity, hysteresis, cooldown, acknowledge (admin), alert rule tuning (S5), per-machine and default agent settings, credential rotation/revocation, audit view.
- Two roles with server-side enforcement; Supabase Auth sign-in; CORS allow-list; HTTPS enforcement; trusted-proxy list.
- Single-host Compose deployment with Caddy TLS (public or private CA); hosted Supabase for DB/Auth.

### 7.2 Intentionally restricted (decisions in `CLAUDE.md` / `OPEN_DECISIONS.md`)

- Read-only: no process kill, file deletion, remediation or remote commands.
- IP address is the only machine key; no machine UUID; overlapping private ranges unsupported; IPv6 deferred; one active agent per IP; no merge/split of machines.
- NVIDIA GPU only. Single organization, two roles, no multi-tenancy.
- Alerts are acknowledge-only and in-app (no email/Slack/webhook).
- No WebSockets/SSE/Realtime: polling every ~5 s only.
- No process command lines, environment variables or user content collected.
- Agent connects only via the API; never to Supabase. API never gets a service-role key.
- Migrations are never run by Compose; a gated `supabase db push` step.

### 7.3 Not implemented yet (gaps, not policy)

- **Every dashboard data page**: machine inventory/detail, charts, GPU/disk/network views, process explorer, alerts, recommendations, agent settings, enrollment/agent admin, audit and defaults pages (E8 stories SMD-97 to SMD-111; `nav-items.ts` shows them `built: false`). The only way to use most features today is the API.
- `recharts` is approved but not installed (not in `apps/web/package.json`).
- A real agent→API→DB integration test; a Playwright job in CI (`apps/web/e2e/smoke.spec.ts` exists, CI does not run it, per the handoff); a test of `apps/agent/src/main.ts`.
- AI-assisted explanations; non-NVIDIA GPUs; macOS agent.
- A second review of the deployment checklist (stated on `docs/packaging/deployment-checklist.md`).

---

## 8. Advantages, limitations, disadvantages

### 8.1 Advantages (verified unless marked)

- **Security by construction:** route registry is deny-by-default (`http/routes.ts` throws at mount if a route's guard is missing); guards implied by contract `auth`/`roles`; constant-work agent auth; secrets stored only as SHA-256; the API role has no table writes; CI scripts block service-role keys, secrets and server-only code in the browser bundle (`infrastructure/scripts/check-*.mjs`).
- **Data correctness:** unavailable ≠ 0; original sample times preserved; stable `batch_id` idempotency; one-transaction ingestion; contract baseline guard (`pnpm check:contracts`) prevents accidental breaking API changes.
- **Reliability:** SQLite buffer with counted gaps, bounded backoff, clock-skew handling, worker lease so evaluators cannot double-fire, graceful shutdown.
- **Maintainability:** shared Zod contracts, pure evaluation/lifecycle code, thorough tests and design docs, decision log.
- **Operational hardening:** non-root, read-only-filesystem, cap-drop containers; pinned image digests; CI exercises installers on real Linux and Windows runners.
- **Cost/complexity:** one Compose host + hosted Supabase; rule-based analysis is explainable.

### 8.2 Limitations and risks

Severity: Critical / High / Medium / Low. "Verified" = seen in code/docs; "Potential" = inferred risk.

| #   | Sev                             | Issue                                                                                                                                 | Why it matters / impact                                                                                                 | Where                                                   | Possible improvement                                                                       |
| --- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| L1  | **High** (verified)             | The dashboard has no data pages                                                                                                       | The product is not usable by a non-technical user; the main deliverable is missing                                      | `apps/web/src/app/(dashboard)/page.tsx`, `nav-items.ts` | Complete E8 batches 2–5                                                                    |
| L2  | **High** (verified per handoff) | No real end-to-end test (agent → API → DB) and no real Supabase sign-in verified                                                      | Integration seams (headers, IP detection, TLS, JWT) could fail only in production                                       | `docs/HANDOFF.md` §1, §7; `main.ts` untested            | Add a cross-app test (needs a decision on where it lives); do one manual run               |
| L3  | Medium (verified)               | Rate limits are in process memory                                                                                                     | Limits reset on restart and are per instance; scaling the API horizontally weakens abuse protection                     | `apps/api/src/security/rate-limit.ts`, `limits.ts`      | Shared store, or keep the single-instance constraint documented                            |
| L4  | Medium (verified)               | IP-only identity                                                                                                                      | DHCP/VPN/NAT changes produce duplicate machines; reused IPs can inherit history; overlapping private ranges unsupported | `CLAUDE.md` §4, `claim_agent_ip`                        | Already a recorded, approved trade-off; revisit with a site+IP key if multi-site is needed |
| L5  | Medium (verified)               | Single worker lease holder, single API/Compose host                                                                                   | One host is the availability ceiling; Supabase is an external dependency for DB and Auth                                | `compose.yml`, `worker/lease.ts`                        | HA deployment or documented RTO                                                            |
| L6  | Medium (verified in docs)       | Windows agent slightly over its resource budget (3.2% CPU, ~156 MB vs 3%/160 MB) — marked open                                        | Resource overhead on monitored hosts                                                                                    | `OPEN_DECISIONS.md` line ~129                           | Owner decision: raise budget, lengthen interval or recycle host                            |
| L7  | Medium (verified)               | Audit-log and un-linked recommendations have no purge path                                                                            | Unbounded growth over years                                                                                             | `OPEN_DECISIONS.md` line ~216                           | Controlled purge function with a documented exception                                      |
| L8  | Low (verified)                  | HANDOFF and some docs are stale after E9/E10                                                                                          | New contributors get wrong status                                                                                       | `docs/HANDOFF.md`                                       | Refresh (E12 documentation epic)                                                           |
| L9  | Low (verified)                  | `.env.example` files duplicate `SUPABASE_JWT_SECRET` lines                                                                            | Cosmetic, confusing                                                                                                     | `apps/api/.env.example`, root `.env.example`            | Deduplicate                                                                                |
| L10 | Low (potential)                 | Agent CSP/Caddy cap of 10 MB and API body cap 1–2 MiB; large inventories on very busy hosts could hit limits                          | Rare rejected inventory batches                                                                                         | `Caddyfile.public`, `http/body.js`                      | Monitor 413s                                                                               |
| L11 | Potential                       | Hosted Supabase pooler outage makes ingestion return 503; agents buffer, but queue limits (size/age) could drop data in a long outage | Data gaps (counted, not hidden)                                                                                         | `queue/sqlite-store.ts`                                 | Sizing guidance (partly in docs)                                                           |
| L12 | Potential                       | Version pins in `package.json` (Next 16, Vitest 5, ESLint 10, `pnpm@12`, Node types 26) are newer than I can independently verify     | Install may fail if a version does not exist in your registry                                                           | `package.json`                                          | Run `pnpm install --frozen-lockfile` and CI to confirm                                     |

No **Critical** issue was found in the code I read. I did not perform a penetration test and did not read every SQL function, so this is not a security clearance.

### 8.3 Architectural decisions that could cause problems later

- **IP as primary key** propagates into every table and URL; changing it later is a migration across all machine-scoped tables.
- **`SECURITY DEFINER` SQL functions as the only write path** put business logic in SQL (powerful and safe, but harder to test and version than app code; mitigated by pgTAP tests).
- **Contract-first, no BFF**: the browser calls the API directly, so CORS, CSP `connect-src` and `NEXT_PUBLIC_API_BASE_URL` must be right in every environment.
- **Polling at 5 s** scales with the number of open dashboards × machines.
- **Rule-based thresholds** are simple and explainable but will not detect anomalies.

---

## 9. Configuration and setup guide

### 9.1 Prerequisites

Node 22.15+ (`.nvmrc`), pnpm (version pinned in `package.json` `packageManager`), Docker Desktop (optional: local Supabase and image builds), a Supabase project (for real auth/DB), PowerShell on Windows hosts, `nvidia-smi` if GPU monitoring is wanted.

### 9.2 Local development (from `docs/HANDOFF.md` §2, not run by me)

```
pnpm install
pnpm build:packages          # apps import built packages; re-run after changing packages/*
pnpm exec supabase start     # local Postgres on 54322 (Docker)
pnpm exec supabase db reset  # migrations + seed.sql (local only)
pnpm --filter @smd/web dev   # http://localhost:3000
pnpm --filter @smd/api build && node apps/api/dist/index.js   # API on :4000 (see apps/api/package.json for exact scripts)
node apps/api/dist/worker/index.js                             # analytics worker
```

Checks CI runs: `pnpm format:check`, `pnpm lint` (eslint + strict + service-role + secret scans + typecheck), `pnpm test`, `pnpm check:contracts`, `pnpm build && pnpm check:bundle`, `supabase test db`, API integration tests.

### 9.3 Environment variables (placeholders only)

**API (`apps/api/src/config/env.ts`)**

| Variable                                | Req.              | Purpose                                                                                                     | Example                                                       |
| --------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `SUPABASE_URL`                          | Yes               | Project URL; derives the token issuer and JWKS URL                                                          | `https://<project>.supabase.co`                               |
| `DATABASE_URL` (or `DATABASE_URL_FILE`) | Yes, secret       | Pooler connection as role `smd_api`                                                                         | `postgresql://smd_api:<password>@<pooler-host>:6543/postgres` |
| `SUPABASE_JWT_SECRET` (or `_FILE`)      | No, secret        | Only for legacy HS256 projects; ≥32 chars                                                                   | `<32+ chars>`                                                 |
| `NODE_ENV`                              | No                | `development`/`test`/`production`; production forbids `REQUIRE_HTTPS=false` and the development DB password | `production`                                                  |
| `API_PORT`                              | No (4000)         | Listen port                                                                                                 | `4000`                                                        |
| `LOG_LEVEL`                             | No (info)         | fatal…silent                                                                                                | `info`                                                        |
| `WEB_ORIGINS`                           | No (empty = none) | Exact allowed browser origins (CORS)                                                                        | `https://monitoring.example.com`                              |
| `TRUSTED_PROXIES`                       | No (none)         | IPv4/CIDR (≤ /16... see schema) whose `X-Forwarded-*` are trusted                                           | `172.30.0.0/24`                                               |
| `REQUIRE_HTTPS`                         | No                | Default true in production                                                                                  | `true`                                                        |
| `DATABASE_CA_FILE`                      | No                | PEM CA for the pooler cert (verification never disabled)                                                    | `/run/secrets/database_ca`                                    |
| `DATABASE_POOL_MAX`                     | No (10)           | Pool size 1–20                                                                                              | `10`                                                          |

**Worker (`apps/api/src/worker/env.ts`):** `WORKER_DATABASE_URL` (or `_FILE`, required, secret, role `smd_worker`), `WORKER_DATABASE_POOL_MAX` (2, ≤5), `WORKER_HEALTH_PORT` (4100), plus `NODE_ENV`, `LOG_LEVEL`, `DATABASE_CA_FILE`.

**Web (`apps/web/.env.example`, `src/config/env.ts`, `src/proxy.ts`):** `NEXT_PUBLIC_API_BASE_URL` (API origin; default `http://localhost:4000`), `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (public anon key only; set both or neither; without them sign-in shows "not configured"), `CSP_MODE` (`report-only` or `enforce`). Read at request time by `proxy.ts`, so one image serves all environments.

**Agent (`apps/agent/src/config/env.ts` and others):** `API_BASE_URL` (required, must be `https://`), `AGENT_CA_FILE` (extra private CA), `AGENT_QUEUE_DIR`, `AGENT_CREDENTIAL_DIR` / `AGENT_CREDENTIAL_FILE`, `LOG_LEVEL`, `AGENT_LOG_DIR`, `AGENT_LOG_MAX_FILE_BYTES`, `AGENT_LOG_MAX_FILES`, `AGENT_CONFIG_FILE`, `AGENT_INTERVAL_{CPU_MEM,SLOW,DEVICE,BATCH,HEARTBEAT,TOP_PROCESS,INVENTORY}_S`, `AGENT_TOP_N`, `AGENT_NETWORK_INTERFACE`, `AGENT_QUEUE_MAX_BYTES`, `AGENT_QUEUE_MAX_AGE_HOURS`. Docker only: `AGENT_RUNTIME=docker` (set in the image), `AGENT_HOST_PROC`, `AGENT_DISK_PATHS`, `AGENT_HOST_OS_RELEASE` (supplied by the admin with the mounts; the agent refuses to start without the host view).

**Compose (`infrastructure/compose/.env.example`):** `SMD_IMAGE_OWNER`, `SMD_VERSION`, `SMD_DOMAIN`, `SMD_CADDYFILE`, `SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `CSP_MODE`, optional `SMD_NODE_ENV`. Three Docker secrets as files under `infrastructure/compose/secrets/`: `database_url`, `worker_database_url`, `supabase_jwt_secret`.

### 9.4 Authentication and authorization setup

Create a Supabase project; apply migrations with the gated `supabase db push` (never from Compose); set the database passwords of roles `smd_api` and `smd_worker` (the repository contains a development-only password for local use that the API and worker refuse in production); create users in Supabase Auth and insert matching `profiles` rows with role `admin` or `viewer`. No profile means 403.

### 9.5 Docker and deployment

- Images: `infrastructure/docker/node-service.Dockerfile` (targets `api`, `worker`), `web.Dockerfile`, `agent.Dockerfile` (distroless, user 65532).
- Server: `docker compose --env-file .env up -d` in `infrastructure/compose`. Only Caddy publishes ports 80/443; Caddy sends `/api/*` to the API and the rest to the web app. Every service: read-only root, no capabilities, no-new-privileges, CPU/memory/pid limits, log rotation, healthchecks.
- Agent Docker: needs host network, host `/proc` read-only, listed disk mounts; details in `docs/packaging/docker-agent.md`. Native: `infrastructure/packaging/agent/{linux,windows}` install scripts, systemd unit and a Windows service (`NT SERVICE\SmdAgent`).
- Smoke test: `infrastructure/scripts/smoke-test.mjs` with `compose.smoke.yml`.

### 9.6 CI/CD (`.github/workflows/ci.yml`)

Runs on pull requests and pushes to `main`, no secrets. Jobs: `format`, `lint`, `typecheck`, `test` (+ contract baseline), `build` (+ bundle scan + packaging unit tests), `agent-smoke` (Ubuntu and Windows, 60 s of real collectors), `database` (local Supabase, `db reset`, pgTAP, API integration tests as `smd_api`/`smd_worker`), `agent-package` (build archive on each OS, install/uninstall, systemd unit under sandbox, Windows service), `images` (build, non-root, no baked secrets, refuse missing config, run read-only, web applies CSP at run time). The current branch's last commit adjusts the `images` step so the worker health check accepts 200 or 503. There is **no deploy job**; release/publish is not automated.

---

## 10. End-to-end application flow

### 10.1 Startup

- **API:** `index.ts` → `loadEnv()` (exit 1 on invalid) → lazy DB pool (API starts even if DB is down; `/ready` reports 503) → repositories → token verifier → rate limits + security audit → `compose()` builds routes + guards → `createApp()` (request id, security headers, request log, optional HTTPS-only, routes, 404, error handler) → `startServer()` with 10 s graceful shutdown and request/header timeouts.
- **Worker:** `worker/index.ts` → env → DB as `smd_worker` → health server → scheduler (epoch-aligned 15 s) → lease → cycle.
- **Agent:** `main.ts` → logger → (Linux container) host-view check → platform adapter → config (defaults → file → env) → credential store (refuses to start unenrolled, exit 3) → `TransportClient` → rotation recovery → reliability runtime (queue, delivery, heartbeat) → collection starts.
- **Web:** `next start`; `proxy.ts` sets a nonce-based CSP per request; `app/layout.tsx` → `(dashboard)/layout.tsx` wraps pages in auth guard + shell; `/login` is public.

### 10.2 Sequence: a metric from host to (future) dashboard

```mermaid
sequenceDiagram
  participant C as Collectors
  participant Q as SQLite queue
  participant A as Agent delivery
  participant P as Caddy
  participant API as Express API
  participant DB as PostgreSQL
  participant W as Worker
  participant UI as Dashboard (browser)

  C->>Q: validated sample (sample_time = collection time)
  A->>Q: freeze rows into batch (batch_id)
  A->>P: POST /api/v1/agent/metrics (Bearer smdc_…, X-Agent-Id)
  P->>API: forward (X-Forwarded-* from trusted proxy)
  API->>API: agent guard (hash, constant-time compare, rate limit)
  API->>API: validate batch (schema, size, skew)
  API->>DB: app.ingest_metrics_batch(...) one transaction
  DB-->>API: outcome ok / already accepted
  API-->>A: 200 ack
  A->>Q: delete acknowledged batch
  W->>DB: every 15 s read buckets, apply_alert_actions
  UI->>P: GET /api/v1/machines/{ip}/metrics/latest (Bearer Supabase token) every ~5 s
  P->>API: forward
  API->>API: verify JWT, load profile role
  API->>DB: read via repository
  API-->>UI: JSON validated by contract schema
```

The dashboard half of this sequence is designed (contracts, client, auth) but the pages that would issue these calls are not built.

### 10.3 Errors

Everything in the API ends in RFC 9457 `application/problem+json` with a request id (`http/errors.ts`, `packages/shared-types/src/errors.ts`, `packages/api-contracts/src/problem.ts`). DB outage → `503 storage_unavailable` with `Retry-After`. The web client wraps failures as `ApiProblem` (code, status, requestId) and calls `onUnauthorized` once on a 401 `session_invalid`. The agent classifies failures (`transport/classify.ts`) into retry, re-enroll or revoked.

### 10.4 Build and deploy

`pnpm build` (packages, then apps via tsc/next build) → Docker images → pushed under `ghcr.io/<owner>/smd-*:<version>` (publishing is not automated here) → Compose pull/up; migrations through a separate gated `supabase db push`; agent distributed as a checksummed archive built by `infrastructure/packaging/package-agent.mjs` with a pinned Node runtime (`node-runtime.json`).

---

## 11. Important files and code references

| File                                                                | Why it exists                                                                         | What happens if it changes or is removed                                   |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `CLAUDE.md`, `.claude/OPEN_DECISIONS.md`                            | Project rules and every approved decision                                             | Loses the source of truth the team and Claude Code follow                  |
| `packages/api-contracts/src/*.ts`                                   | Single definition of every endpoint (path, method, auth, roles, Zod request/response) | API, agent, web and menus lose their shared truth; `check:contracts` fails |
| `packages/api-contracts/contract-baseline.json`                     | Committed API surface for breaking-change detection                                   | CI cannot detect breaking changes                                          |
| `apps/api/src/http/routes.ts`                                       | Deny-by-default registry; derives the guard from the contract                         | An unguarded route could be served                                         |
| `apps/api/src/compose.ts`                                           | Assembles routes and guards, shared by production and attack tests                    | Tests would stop testing what is deployed                                  |
| `apps/api/src/auth/agent-guard.ts`                                  | Agent authentication, rotation grace, revocation, rate limit                          | Agent auth breaks or weakens                                               |
| `apps/api/src/auth/guards.ts`, `token-verifier.ts`                  | Dashboard auth and role check on every request                                        | Dashboard auth breaks                                                      |
| `apps/api/src/routes/{enroll,heartbeat,metrics,processes}.ts`       | Agent-facing endpoints                                                                | Ingestion stops                                                            |
| `apps/api/src/repositories/*`                                       | The only code that runs SQL                                                           | Reads/writes break                                                         |
| `apps/api/src/worker/{cycle,evaluate,lifecycle,recommendations}.ts` | Alert and advice engine                                                               | No alerts or recommendations                                               |
| `supabase/migrations/*`                                             | The schema, RLS, functions, cron, roles                                               | Database is not reproducible                                               |
| `apps/agent/src/main.ts`                                            | Wires the whole agent                                                                 | Agent does not run                                                         |
| `apps/agent/src/queue/sqlite-store.ts`, `schema.ts`                 | Durable buffer                                                                        | Data loss in outages                                                       |
| `apps/agent/src/delivery/*`, `transport/*`                          | Send, retry, TLS                                                                      | No delivery                                                                |
| `apps/agent/src/credentials/*`, `enrollment/*`                      | Secure credential lifecycle                                                           | Cannot enroll or rotate                                                    |
| `apps/agent/src/collectors/**`                                      | Platform data sources                                                                 | Missing or wrong metrics                                                   |
| `apps/web/src/lib/api/client.ts`, `use-api.ts`                      | Typed client and polling                                                              | Pages cannot fetch                                                         |
| `apps/web/src/proxy.ts`, `security/csp.ts`                          | Per-request CSP nonce                                                                 | CSP silently absent                                                        |
| `apps/web/src/components/app-shell/nav-items.ts`                    | Role-aware menu, `built` flags                                                        | Menu shows nonexistent pages                                               |
| `infrastructure/compose/compose.yml`, `Caddyfile.*`                 | Server deployment                                                                     | No server stack                                                            |
| `.github/workflows/ci.yml`                                          | All automated checks                                                                  | No automated quality gate                                                  |

### A beginner-friendly look at three tricky flows

1. **Why a batch is safe to resend:** the batch gets a UUID when frozen in SQLite. The API records that UUID in `ingest_batches` in the same transaction as the samples. If the network drops after the commit but before the reply, the agent resends the same batch, the function sees the UUID, writes nothing again and returns the stored counts. The agent then deletes it.
2. **Why the credential check does the same work for unknown agents:** if "agent not found" returned instantly, an attacker could time responses to learn valid agent ids. The guard always hashes and compares against a dummy digest instead.
3. **Why alerts do not flap:** an alert opens only when every 15-second bucket in the window (20 buckets for 5 minutes) is over the threshold, and clears only after 5 consecutive buckets below it; missing data holds the state instead of clearing it; after clearing there is a 15-minute cooldown.

---

## 12. Technical assessment

### 12.1 Completed / partial / missing

- **Completed (merged, per git and docs):** monorepo tooling, database, contracts, agent core and reliability, enrollment/credentials/security, backend API, analytics worker, packaging and Compose stack.
- **Partial:** frontend (foundation only), deployment docs (unreviewed), CI (no Playwright job, no deploy job).
- **Missing:** dashboard data pages, end-to-end cross-app test, release automation, audit-log purge, notification channels.

### 12.2 Findings by severity

| Severity  | Finding                                                                                                                                                      | Status                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| Critical  | None found in the code I read                                                                                                                                | Verified within scope only |
| High      | L1 no data pages; L2 no real end-to-end verification                                                                                                         | Verified                   |
| Medium    | In-memory rate limits (L3); single-host availability (L5); Windows resource budget over (L6); audit-log retention gap (L7); IP-only identity trade-offs (L4) | Verified / documented      |
| Low       | Stale handoff doc (L8); duplicated `.env.example` lines (L9)                                                                                                 | Verified                   |
| Potential | Dependency versions I cannot verify (L12); long-outage data loss bounds (L11); body-size limits (L10)                                                        | Not verified               |

### 12.3 Security observations (verified positives)

Deny-by-default routing; constant-work, constant-time agent auth; hashed secrets with typed prefixes; role loaded per request; strict JWT algorithm lists; least-privilege DB roles; HTTPS enforcement and trusted-proxy allow-list; security headers on the API and a nonce CSP on the web app; secret and service-role-key scanners in CI; hardened containers; no command lines collected; append-only audit log.

### 12.4 Performance observations

Ingestion is one DB function call per batch (efficient); partitioned time-series tables with 30-day drop; hourly rollups for long ranges; downsampling server-side. Concerns: polling load grows with users × machines; Windows agent overhead slightly above budget; pooler connection counts (API pool max 10, worker 2) bound concurrency.

### 12.5 Architecture quality

Strong separation (agent / API / worker / DB / web), contract-first, pure testable cores, documented decisions. Main risks are the breadth of unproven integration (L2) and the unfinished UI (L1).

---

## 13. Recommended future improvements (suggestions only)

1. Finish E8 (SMD-97 → SMD-111): inventory, machine detail, charts, process explorer, alerts, recommendations, settings, admin pages; add the Playwright job to CI.
2. Perform and automate one real agent → API → Postgres run (and one real Supabase sign-in); decide where cross-app tests live.
3. Decide the Windows agent resource budget and the audit-log purge mechanism.
4. Refresh `docs/HANDOFF.md` and `.env.example` files; have someone else review `docs/packaging/deployment-checklist.md`.
5. Add alert notification channels (email/webhook) when "in-app only" stops being enough.
6. If more than one API instance is planned, move rate limiting to shared state.
7. Add release automation (publish images, sign agent archives) and a deploy job with an approval gate.
8. Revisit the identity decision before supporting multiple sites or overlapping private ranges.
