# Backend design (E7-1, Jira SMD-77, decisions A, C, D, E, J, K)

> **Status: approved 2026-12-05 (all recommendations, "go with all recommendations").** Recorded in `.claude/OPEN_DECISIONS.md` section R; CLAUDE.md section 10, the backend-api skill, `docs/database/erd.md` and `docs/database/migrations.md` are updated. It follows the format in CLAUDE.md section 13: baseline, open decisions, options, recommendation, approval (section 10). Nothing is implemented yet. The enrollment and credential rules of E6-1 (section Q) are taken as given.

## 1. Agreed baseline

- **Role of the API (CLAUDE.md sections 3 and 10).** Express is the trusted boundary between agents, dashboard users and the database. Agents and the browser never talk to Supabase and never hold the service-role key.
- **Contract (`docs/api/contracts.md`, merged).** `/api/v1`, agent endpoints A1 to A5, dashboard endpoints D1 to D13, settings S1 to S5, administration M1 to M6 (plus M7 and A6 from E6-1), RFC 9457 `application/problem+json` with `X-Request-Id`, cursor pagination, whole-batch acceptance, `batch_id` idempotency, the limits of section 2.9. Roles: `viewer` reads, `admin` also manages and acknowledges alerts (D9). The API enforces them itself; RLS is a second layer.
- **Identity (A, C, E6-1).** The IP is the machine key; one active agent per IP; only enroll and heartbeat can create a machine record or re-associate an agent; a data request that claims another IP gets `409 agent_ip_mismatch`; `agent_id` authenticates, never identifies a machine.
- **Status (decision J).** Offline after three missed 15-second heartbeats (45 s), stale after 24 hours (approved 2026-12-02).
- **Dashboard (decision I).** Polling every 5 seconds, no push channel; alerts are acknowledge-only.

## 2. What exists today (facts that shape the choices)

| Fact                                                                                                                                                                                                                                      | Where                                                     | Consequence                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api` has `express` 5 and `zod`, a validated environment (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`), and **no route, no database client, no JWT library**                                                                         | `apps/api/package.json`, `src/config/env.ts`              | Every choice below that needs a package needs your approval first                                                                  |
| All tables are in schema `app`, which **PostgREST does not expose** (`supabase/config.jsonc` exposes only `public` and `graphql_public`)                                                                                                  | migration `create_machines`                               | A Supabase client (`supabase-js`) cannot reach any table or function in `app` as it is                                             |
| CI and the local test workflow run a **database-only** stack (`supabase start -x gotrue,…,postgrest,kong,…`); it has the `anon`, `authenticated` and `service_role` roles but **no PostgREST or Auth container**                          | `docs/database/migrations.md`, `.github/workflows/ci.yml` | API tests through the Supabase client would need the full stack in CI; tests through a direct connection run on what exists        |
| `service_role` currently has only `audit_log` (select, insert) and execute on the audit function; "its other privileges depend on decision 7 (E7-3)"                                                                                      | `docs/database/data-dictionary.md`                        | The access approach decides which grants exist                                                                                     |
| `ingest_batches` keeps `batch_id`, `agent_id`, `machine_ip`, `received_at`, first and last sample time, `sample_count`, `process_snapshot_count`. It does **not** keep the per-kind counts or the duplicate count of the first acceptance | data dictionary                                           | A repeated batch cannot be answered "with the counts of the first acceptance" (contract 2.10) without a schema change (finding F1) |
| `machine_status` already derives `online`, `offline`, `stale`                                                                                                                                                                             | migration `create_machines`                               | Item 4 is mostly settled; one proposal in the epic would break the contract                                                        |
| `machines.os_family` is `NOT NULL`; heartbeats do not carry it                                                                                                                                                                            | migration, contract A2                                    | A re-association must copy it from the previous machine record (already in E6-1)                                                   |
| `app.write_audit_event()` is the only writer of the append-only audit log                                                                                                                                                                 | migration `create_audit_log`                              | Security state changes call it in the same transaction as the change                                                               |

## 3. Decisions still open

1. IP attribution of queued batches (carried from E5-1).
2. How the API reaches the database.
3. Dashboard authentication.
4. The machine status rule.
5. Who may acknowledge an alert.
6. Performance targets.
7. New packages (section 6) and a few smaller choices (section 8).

## 4. The open decisions

### 4.1 Item 1: IP attribution of queued batches

The agent holds batches taken under an older IP (E5: nothing is rewritten, nothing is sent under the wrong address). The API needs a rule for whether it ever accepts them, and under which machine record.

| Option                                                                                                                                      | For                                                                                                                                       | Against                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Accept only batches for the agent's **current** IP                                                                                       | Simplest; no schema or contract change                                                                                                    | Everything queued before an IP change stays on the agent until its age limit and is then lost: a gap in the old machine's history for no reason |
| **B. Accept a batch under its collection-time IP only if `agent_ip_history` shows this agent held that IP during the batch's sample times** | The data goes where it belongs; the check uses facts the server already has; another agent that now holds the old IP can never receive it | Needs one optional field on the wire and an agent change; clock skew near the change needs a tolerance                                          |
| C. Quarantine for admin review                                                                                                              | No wrong attribution                                                                                                                      | A new table, an admin screen and a manual step for what is a routine event                                                                      |

**Recommendation: B.**

- The metrics, top-process and inventory requests gain an optional `collected_ip` (default: `reported_ip`). `reported_ip` stays the claim of contract 2.11 and must still equal the agent's current association. `collected_ip` says which machine record the **samples** belong to.
- Rule: `collected_ip` equals the current association (normal case), **or** `agent_ip_history` has a row for (this agent, `collected_ip`) that covers the batch's first and last sample time, with a tolerance of 5 minutes either side (the skew window of contract 2.9, because the agent's clock is not the server's). Otherwise `400 collected_ip_not_held` (new code, not retryable: the agent drops and counts the batch, as for any recognized 400).
- The ledger and the samples are written under `collected_ip`.
- **Agent change** (a small story added to this epic): when the current IP batches are done, send held batches with `reported_ip` = current IP and `collected_ip` = their own IP, oldest first.

API and database impact: contract additive (`collected_ip` on A3 to A5, error code `collected_ip_not_held`); no new table; the check is part of the ingestion function (4.2).

### 4.2 Item 2: database access approach

Facts: `app` is not exposed to PostgREST; CI has no PostgREST; no database package is installed; ingestion at 100 agents is about 50 requests a second.

| Option                                                                                                                       | For                                                                                                                                                                                                                | Against                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. Postgres functions called through `supabase-js` (`rpc`) with the service-role key (the epic's recommendation)             | Atomic writes in one call                                                                                                                                                                                          | Needs functions in an **exposed** schema (a change of the PostgREST configuration on every project, or `public` wrappers); a new package; the service-role key (bypasses RLS, can call anything exposed) stays in the API process; one more HTTP hop; API tests need PostgREST in CI |
| **B. A direct Postgres connection through the pooler with a dedicated least-privilege role; one SQL function per hot write** | One round trip for an ingest (a function) and plain parameterized reads; the API process can only do what its role is granted; tests run on the database-only stack CI already has; PostgREST is not needed at all | A new secret (`DATABASE_URL`), a package (`pg`), a change of the environment schema, and logic that lives partly in SQL (tested with pgTAP)                                                                                                                                          |
| C. `supabase-js` table calls only                                                                                            | No SQL functions                                                                                                                                                                                                   | Cannot reach `app`; no multi-statement transaction, so no atomic ledger plus samples. Rejected                                                                                                                                                                                       |

**Recommendation: B.** Detail:

- A login role `smd_api` created by a migration (the password is set outside the repository: an administrator runs `alter role` once per environment; local development uses a known development password). Connection through the Supabase pooler in transaction mode, TLS with certificate verification always on (a CA file can be configured; there is no option to skip verification).
- **Writes only through functions** in schema `app` (`security definer`, fixed `search_path`, owned by the migration owner): `ingest_metrics_batch`, `ingest_top_snapshots`, `ingest_process_inventory`, `record_heartbeat` (re-association from E6-5, capabilities, last seen), and later the E6 enrollment, revocation and rotation functions. `smd_api` gets `execute` on exactly these and **no** insert, update or delete on any table.
- **Reads** are parameterized `select`s on tables and views; `smd_api` gets `select` on what the dashboard endpoints need and a read policy `to smd_api` (the tables have RLS enabled with policies only for `authenticated`, and on a hosted Postgres a non-superuser cannot create a role with `bypassrls`). Credential and token hash columns are readable only by the authentication and enrollment code paths (column grants).
- The **service-role key is no longer needed by the API**. The environment schema changes from `SUPABASE_SERVICE_ROLE_KEY` to `DATABASE_URL` (secret) plus `SUPABASE_URL` (for verifying sign-in tokens, item 3). Decision K ("service-role key only in `apps/api`") becomes stricter: it is in no runtime. The ESLint rule that keeps the key out of the web app and the agent stays.
- Why functions for the hot paths: with the API on a host and the database in a cloud region, a round trip is 10 to 40 ms. An ingest written as five statements in application code would spend 50 to 200 ms in round trips alone, against a 200 ms target. One function call is one round trip, and the ledger, the samples and the counts commit together.
- Ingest function outline: insert the ledger row `on conflict (batch_id) do nothing returning`; on a conflict return the stored counts and `already_accepted`; otherwise insert samples `on conflict do nothing`, count inserts and duplicates, store the counts in the ledger row, commit, return the counts.
- **Finding F1 (schema):** the ledger needs `kind` (`metrics`, `top`, `inventory`) and a `response jsonb` holding the counts of the first acceptance, so that a repeated batch is answered with them. One migration.
- **Ledger volume:** recording every request (decision 10 of the contract) is about three times the estimate in the data dictionary: roughly 10 million rows and 1.2 GB over 48 hours at 100 agents. Top and inventory replays are harmless without the ledger (their own keys ignore a duplicate and the inventory keeps the newest). Recommendation: purge **top and inventory ledger rows after 6 hours** and metrics rows after 48 hours (a change to `purge_ingest_batches`).

API and database impact: migrations (the role and grants, the functions, the ledger columns, the purge change); the environment schema and `docs/database/migrations.md`; one new package, `pg` (section 6); ingest and heartbeat logic is tested twice (pgTAP for the functions, vitest for the API against the local database).

### 4.3 Item 3: dashboard authentication

| Option                                                                                                                                                                | For                                                                                    | Against                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **A. The browser signs in with Supabase Auth (public anon key, sign-in only) and calls Express with the access token as a Bearer; Express verifies the token itself** | No password ever reaches Express; offline verification adds no per-request network hop | Needs a JWT library (section 6); the signing method of the dev project must be checked |
| B. Express proxies sign-in                                                                                                                                            | One origin for the browser                                                             | Express handles passwords; a bigger attack surface; re-implements session refresh      |
| C. Express calls the Auth service for every request (`GET /auth/v1/user`)                                                                                             | Reflects a sign-out at once                                                            | A network hop on every request and a dependency on Auth being up                       |

**Recommendation: A.**

- Verification: signature against the project's published keys (cached; no request per call), expiry, issuer `<SUPABASE_URL>/auth/v1`, audience `authenticated`. Recent Supabase projects can sign tokens with asymmetric keys (published at a JWKS endpoint); older ones use a shared secret (HS256). **To be verified against the dev project in E7-4**; the library supports both, and the shared secret would be one more server-only secret.
- Role: after the token is verified, the API loads the user's `profiles` row by `sub` on **every request** (a primary-key read; a dashboard polls every 5 seconds, so the load is negligible). A disabled profile has no role: `403 forbidden` at once, even though the token is still valid. No role cache in release 1.
- Errors: a missing, malformed, expired or wrongly signed token is `401 session_invalid`; a valid token without a role for the route is `403 forbidden`. **Agent credentials are never accepted on dashboard routes and tokens are never accepted on agent routes** (separate route groups, never inferred from the header).
- **Deny by default:** routes are declared through one function that requires a contract and a guard (`public`, `agent`, `viewer`, `admin`); a test lists every registered route and fails if one lacks a guard; an undeclared path is a problem+json `404`.
- **CORS:** an allowlist from an environment variable (`WEB_ORIGINS`, exact origins, no wildcard, no credentials mode because the token is a header); allowed headers `Authorization`, `Content-Type`, `X-Request-Id`; exposed headers `X-Request-Id`, `Retry-After`; preflight cached 10 minutes. Agent routes send no CORS headers.
- Where the browser keeps the session (local storage or cookies) is a web-app decision for E8; the API needs only the Bearer header.

### 4.4 Item 4: machine status

The epic proposes "online under 45 s, otherwise offline; replaced or stale for records whose agent moved or was revoked". The contract already has three statuses (`online`, `offline`, `stale`) derived exactly as in the `machine_status` view, and adding a value to a response enumeration is a **breaking change** by the versioning policy.

**Recommendation:** keep the three statuses and the view unchanged. A record whose agent moved or was revoked simply stops receiving heartbeats, so it goes `offline` after 45 seconds and `stale` after 24 hours, as decision C says ("kept, marked offline/stale"). To tell the admin **why**, add an optional, additive `agent_state` to D1 and D2: `active` (an open history row exists and the agent is active), `moved` (its agent now holds another IP), `revoked`, or `none` (no agent was ever enrolled). It exposes no `agent_id`. Derived at read time; no column.

### 4.5 Item 5: acknowledging alerts

D9 is admin-only in the approved contract and the RLS policies agree. **Recommendation: unchanged**: admins acknowledge, viewers read. The acknowledging user is recorded (`acknowledged_by`) and the action is audited. Confirming only.

### 4.6 Item 6: performance targets

Load model: 100 agents at default intervals send about 0.5 requests a second each (about 50 a second), plus dashboards (10 users polling about 3 requests every 5 seconds is about 6 a second).

| Operation                            | Target (p95) | Budget (rough)                                                                                                                |
| ------------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Ingestion (A3 to A5)                 | under 200 ms | TLS and parsing 20 ms, validation 10 ms, authentication 5 ms, one database function 40 ms, headroom                           |
| Heartbeat (A2)                       | under 200 ms | one function call                                                                                                             |
| Latest values and inventory (D3, D6) | under 300 ms | primary-key reads                                                                                                             |
| Machine list (D1)                    | under 300 ms | one query per page with latest-per-machine lookups                                                                            |
| History (D4)                         | under 500 ms | up to 1,800 raw rows for 1 hour, 43,200 for 24 hours (grouped into 300-second buckets), hourly rollups for 7 days and 30 days |

Pool of 10 connections: 50 requests a second at about 10 ms of database time is about 0.5 busy connections on average. **These are targets, not measurements.** The load test that would measure them (E2-12, SMD-21) was skipped and the structural index checks are not speed tests; E11 runs the 100-agent test, and a failure there becomes a story, not a surprise.

## 5. Ingestion request sequence (A3; A4 and A5 differ only in the function and the body)

```
Agent                     Express                                   Postgres (smd_api)
  | POST /api/v1/agent/metrics (TLS)                                      |
  |-------------------------->| 1 request id (X-Request-Id, validated or new)
  |                           | 2 HTTPS-only, size limit by header (E6-11)
  |                           | 3 rate limit by source address (E6-10)
  |                           | 4 authenticate: X-Agent-Id + Bearer, constant time (E6-4)   [headers only]
  |                           | 5 per-agent rate limit
  |                           | 6 content type, read body up to 1 MiB, parse JSON
  |                           | 7 validate: schema, count, ranges (contracts)
  |                           | 8 sample times within the skew window (-30 d, +5 min)
  |                           | 9 IP: reported_ip = association, inside bound_cidr; collected_ip rule (4.1)
  |                           | 10 select app.ingest_metrics_batch(agent, collected_ip, batch)
  |                           |----------------------------------------->| ledger insert on conflict
  |                           |                                          | samples insert on conflict do nothing
  |                           |                                          | counts into ledger, commit
  |                           |<-----------------------------------------| counts, already_accepted
  | 200 { batch_id, already_accepted, accepted, duplicate_samples, server_time }
  |<--------------------------|        (sent only after the commit)
```

Failure mapping: 1 to 5 as in the error catalog (`401`, `429`); 6 `unsupported_media_type`, `payload_too_large`, `invalid_json`; 7 and 8 `validation_failed`, `sample_in_future`, `sample_too_old` (the whole batch, nothing written); 9 `agent_ip_mismatch`, `ip_not_allowed`, `ip_already_claimed`, `collected_ip_not_held`; 10 a database error is a `503 storage_unavailable` with `Retry-After` (retryable; nothing was committed). The body is read **after** authentication, so an unauthenticated caller can never make the API read or parse a large body.

## 6. New packages needing approval (nothing is installed until you approve)

| Package                     | For                                                                      | Why not without it                                                                                                                           | Alternative                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `pg` (and `@types/pg`, dev) | Item 2, option B                                                         | A Postgres client is needed; writing the wire protocol is not reasonable                                                                     | `postgres` (porsager) is similar; `supabase-js` is option A                                                           |
| `jose`                      | Item 3                                                                   | Verifies tokens and keys; **security-critical code is better not hand-written** (algorithm confusion, key rotation)                          | Node's `crypto` plus about 100 lines of our own: possible, not recommended                                            |
| `pino`                      | Structured JSON logs with built-in redaction (E7-2, CLAUDE.md section 8) | The agent has its own logger; the API needs the same guarantees, and a well-audited logger is safer than a second copy of the redaction code | A small logger on `console` reusing the agent's redaction (the patterns would move to `@smd/shared-types` either way) |
| `cors`                      | The allowlist                                                            | A tiny, widely used package                                                                                                                  | About 30 lines of our own; acceptable if you prefer no package                                                        |

Not needed: `helmet` (E6-11 sets the few headers directly), `supertest` (tests start the app on an ephemeral port and use Node's `fetch`), `express-rate-limit` (E6-10 decides; a small in-memory limiter is enough for one instance). Express 5 and Zod are already installed.

## 7. Consolidated changes if everything is approved

**Migrations (E7-3 and E7-6, one concern each):** role `smd_api` and grants; read policies for it; the ingest, heartbeat and later enrollment functions; `ingest_batches.kind` and `response`; `purge_ingest_batches` by kind. All with pgTAP tests.

**Contract (additive; the breaking-change baseline is updated in the same story):** optional `collected_ip` on A3 to A5; `collected_ip_not_held` (400); optional `agent_state` on D1 and D2.

**Environment:** `SUPABASE_SERVICE_ROLE_KEY` removed from the API; `DATABASE_URL`, optional `DATABASE_CA_FILE`, `WEB_ORIGINS`, `CURSOR_SIGNING_KEY` (at least 32 bytes; signs pagination cursors, valid 15 minutes) added; `docs/database/migrations.md` and `.env.example` follow.

**Agent:** send held batches with `collected_ip` (a small story).

**Not changing:** the three machine statuses, admin-only acknowledgement, the identity policy, the error format.

## 8. Details chosen without an explicit recommendation (please confirm)

1. `X-Request-Id` from a caller is accepted only if it matches `^[A-Za-z0-9._-]{8,64}$`; otherwise a new one is generated (prevents log injection).
2. Readiness is `GET /api/v1/ready` (200 or 503 with no detail; it checks the database). The public `GET /api/v1/health` stays `{ "status": "ok" }` with no dependency detail (contract H1). `ready` is for the deployment's health check (E10) and is not part of the dashboard contract.
3. Graceful shutdown: stop accepting, let requests in flight finish for up to 10 seconds, close the pool, exit.
4. Body limit 1 MiB (2 MiB for the inventory), applied after authentication.
5. Pagination cursors are signed with `CURSOR_SIGNING_KEY` and expire after 15 minutes (`cursor_invalid`, `cursor_expired`).
6. A database outage during ingestion is `503 storage_unavailable` with `Retry-After`, never an acknowledgement.
7. Logs are JSON to standard output with request id, route, status and duration; never a body, a header value or a credential.

## 9. How the stories change

| Story                        | Change                                                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E7-2 (SMD-78)                | Express foundation as written; uses `pino` and `cors` if approved; `ready` endpoint                                                                                  |
| E7-3 (SMD-79)                | Becomes the `pg` pool, the `smd_api` role, the grants and policies, the transaction-free function calls, the test database setup on the existing database-only stack |
| E7-4 (SMD-80)                | `jose`, the `profiles` read on every request, deny-by-default registry                                                                                               |
| E7-6 to E7-8                 | One function call each; `collected_ip`; ledger `kind` and `response`                                                                                                 |
| E7-9 to E7-11                | As written; `agent_state` on the machine list and detail                                                                                                             |
| E7-13 (SMD-89)               | Concurrency tests for the ledger conflict path; ledger retention by kind                                                                                             |
| New small story              | Agent: send held batches with `collected_ip`                                                                                                                         |
| E6-2 to E6-7, E6-10 to E6-13 | Unblocked once E7-2 to E7-4 exist; the E6 functions follow the same pattern                                                                                          |

## 10. Approval requested

Please answer, or say "go with all recommendations":

1. **Item 1:** option B: `collected_ip`, accepted only if `agent_ip_history` shows the agent held that IP during the batch (5-minute tolerance); the agent sends held batches that way.
2. **Item 2:** option B: a direct pooler connection with the `smd_api` role, writes only through SQL functions, reads by `select`, no service-role key in the API; the ledger columns of finding F1; top and inventory ledger rows purged after 6 hours. **This is a change to decision K and to the environment schema.**
3. **Item 3:** option A: Supabase Auth in the browser, Bearer token verified in Express, role loaded from `profiles` on every request, deny-by-default registry, CORS allowlist.
4. **Item 4:** keep the three statuses; add the optional `agent_state`.
5. **Item 5:** admins acknowledge; unchanged.
6. **Item 6:** the targets of section 4.6, validated in E11.
7. **Packages:** `pg` (with `@types/pg`), `jose`, `pino`, `cors`, as listed in section 6, or say which you prefer to avoid.
8. The details of section 8.

After approval: I record the decisions in `.claude/OPEN_DECISIONS.md` (section R), update the backend-api skill, and move to E7-2.

## 11. As built (E7-2 to E7-4, stories SMD-78 to SMD-80)

Where the code differs from, or adds to, the text above.

| Topic           | As built                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Structure       | `apps/api/src`: `app.ts` (the Express app from injected parts), `server.ts` (listen, graceful shutdown, signals), `http/` (request id, errors, JSON bodies, route registry, CORS, validation), `logging/` (pino with the shared redaction), `db/` (pool configuration, typed errors, the `Database` handle), `repositories/` (machines, agents, profiles), `auth/` (token verifier, guards), `routes/` (health, ready, `me`)                                                                                                                                                                                                                       |
| Shared code     | The credential patterns and the redaction functions moved from the agent to `@smd/shared-types` (one definition for the agent and the API); the `smdt_` and `smdc_` prefixes are redacted everywhere                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Error catalog   | Two codes added: `route_not_found` (404) and `method_not_allowed` (405, with `Allow`). The catalog has 42 codes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Deny by default | A route is declared from a contract and the contract decides its guard (`none` public, `agent`, `enrollment_token`, `session` with its roles). Building the app throws when a declared route needs a guard that is not configured. The agent and enrollment guards arrive with E6, so no agent route exists yet                                                                                                                                                                                                                                                                                                                                    |
| Errors          | `RequestValidationError` (from `parseInput`) is the caller's fault: `400 validation_failed`. A plain schema failure (a response or a row that breaks its own contract) is `500 internal_error`, logged with field paths only. A database that is unreachable or timed out is `503 storage_unavailable` with `Retry-After: 5`; any other database error is a fixed `500`                                                                                                                                                                                                                                                                            |
| Database        | Migration `create_api_role`: login role `smd_api` (no superuser, no bypassrls, no inherited roles, 20 connections, `statement_timeout` 8 s, `lock_timeout` 3 s, idle-in-transaction 10 s), `select` on the read tables and views, the token table without the hash column, a read policy per table, **no write privilege and no function execute** (each write function is granted by the story that adds it). 35 pgTAP assertions check this. `DATABASE_URL` is validated: only user `smd_api` (or `smd_api.<ref>` behind the pooler), TLS with verification for every non-loopback host, no `sslmode` that weakens it, no loopback in production |
| Authentication  | `jose` verifies signature, expiry, not-before, issuer, audience and a UUID subject; algorithms are fixed per key type; the legacy HS256 secret is an optional second mode (`SUPABASE_JWT_SECRET`). Keys that cannot be fetched are `503`, not `401`. The profile is read on every request. `GET /api/v1/me` (D13) is the first dashboard route                                                                                                                                                                                                                                                                                                     |
| Tests           | 193 unit tests and 22 integration tests that run as the real `smd_api` against the local database; CI runs them in the `database` job after the pgTAP tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Seed            | The development seed users, agents and tokens use version 4 shaped UUIDs, because the contracts validate `uuid` strictly; the seed sets a development password for `smd_api` (never run on dev or prod)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| To verify       | The dev project's token signing method (asymmetric keys or the shared secret) and the pooler's user format for a custom role (`smd_api.<project-ref>`), both when the API is first connected to the dev project                                                                                                                                                                                                                                                                                                                                                                                                                                    |
