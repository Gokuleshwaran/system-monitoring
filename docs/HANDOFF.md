# Handoff: where the project stands and where to start (2026-12-05)

This page is for anyone who pulls `main` and continues the work. Read it first, then `CLAUDE.md` (project-wide rules) and `.claude/OPEN_DECISIONS.md` (every approved decision). Jira project `SMD` is the plan; every story has its dependencies and acceptance criteria.

## 1. What exists today

| Epic                                                             | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1 Foundation, E4 Agent core, E5 Agent reliability and transport | Done and merged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| E2 Database, E3 Contracts                                        | Done; the epics stay open for two owner decisions (see section 7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **E6 Enrollment and security**                                   | Backend done and merged (tokens, enrollment, agent guard, IP policy, rotation, revocation, rate limits, HTTPS, audit view, attack suite). Agent side (E6-8 storage, E6-9 enroll client) is in the PR "SMD-70, SMD-71"                                                                                                                                                                                                                                                                                                                                                                   |
| **E7 Backend API**                                               | Foundation, registry, heartbeat and configuration, ingestion (A2 to A5, S1 to S4) and the dashboard reads D1 to D12 are built (E7-2 to E7-12). Agent `collected_ip` (SMD-173) and the agent runtime in `main` (SMD-174) are built and unit tested; the hardening (SMD-89) and API suite (SMD-90) tests are written. **Not run (needs Docker):** every `*.integration.test.ts`, the Batch 1 SQL and the pgTAP. **Open:** the real agent-to-API-to-database test (no cross-app test location decided); S5 (tune an alert rule) has no story yet and is pinned in `route-coverage.test.ts` |
| E8 Frontend                                                      | **Not started.** `apps/web` is a bare Next.js skeleton                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| E9 Analytics, alerts, recommendations                            | Not started (needs ingestion from E7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| E10 Packaging, E11 Testing, E12 CI/CD and docs                   | Not started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

What the API serves now: health, `/me`, the admin routes M1 to M8, the agent routes A1 to A6, the settings S1 to S4, the machine registry D1 and D2, the metric reads D3 and D4, the process explorer D5 and D6, and alerts and recommendations D7 to D12 (acknowledge is admin only). **Not served yet:** S5. The dashboard reads of E7-9 to E7-12 were written and unit tested without a database; their SQL and the migration `20261206090000_acknowledge_alert.sql` still need `pnpm db:test` and the integration run (section 2).

What the agent does now: collects (E4), has the queue, batching, delivery loop, heartbeat sender and clock handling as tested modules (E5), enrolls and stores its credential (E6-8, E6-9). `main.ts` now runs them together (SMD-174, E7-16); a real run against the API and database has not been done.

## 2. Set up (about ten minutes)

Needs Node 22.15 or newer, pnpm (the exact version is pinned in `package.json`) and Docker Desktop (the local database).

```bash
git checkout main && git pull
pnpm install
pnpm build:packages                 # the apps import the built packages; rerun after changing packages/*
pnpm exec supabase start            # local Postgres on port 54322 (Docker)
pnpm exec supabase db reset         # applies supabase/migrations and supabase/seed.sql
```

Run the checks before every push (CI runs the same):

```bash
pnpm format:check && pnpm lint      # lint = eslint + strict check + service-role scan + secret scan + typecheck
pnpm check:contracts                # the API contract baseline (see section 5)
pnpm test                           # unit tests of every workspace
pnpm exec supabase test db          # pgTAP database tests (run on a freshly reset database)
export DATABASE_URL=postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres
pnpm --filter @smd/api test:integration   # API against the real database as the least-privilege role smd_api
```

The development password above is public on purpose (it is in `supabase/seed.sql`); the API refuses it in production.

## 3. How we work (keep doing this)

- **One branch and one pull request per epic or batch of stories.** Branch names: `feature/SMD-<epic>-<topic>`. Commit messages start with the story keys (`SMD-82: ...`). **Nobody merges their own pull request**; the owner reviews and merges.
- **Jira:** assign the story to yourself, move it to **Development In Progress** (transition 31), post a result comment (what was built, how it was verified, what is left), move to **Code Review** (51) when the pull request is open and CI is green, and to **Completed** (61) after the merge. A story that is only partly done says so in its comment.
- **Unresolved design work needs approval first** (`CLAUDE.md` section 13): state the baseline, list the open decisions, give options with a recommendation, and wait for an answer before locking anything into code or a migration. Every "design gate" story (E8-1, E9-1, E10-1, E11-1, E12-1) is exactly this. Record decisions in `.claude/OPEN_DECISIONS.md`.
- **Tests prove behavior, so test the tests:** after writing a security-relevant test, break the code on purpose (a mutation) and check that the test fails, then restore it. Several first versions of tests in E6 passed while the protection was missing.
- **Do not install a dependency, run a destructive command or change cloud resources without asking.** Use the skills in `.claude/skills/` (`backend-api`, `database-supabase`, `frontend-dashboard`, `monitoring-agent`, `security-review`, `testing-devops`, `architecture`).

## 4. Where to start

**Recommended split:** one person continues the **backend (E7)** because the dashboard and the agent both wait for it; the other starts the **frontend (E8)**, which can run in parallel against the contract mocks. Whoever starts E9 needs E7-6 (metrics ingestion) first.

### Track A: Frontend, E8 (Jira SMD-91), a good place for a new person

1. **E8-1 (SMD-92) design gate first.** No UI code before it is approved. Baseline you must respect (`CLAUDE.md` section 9): Next.js with React, **no separate React app**; pages: inventory, machine detail and live view, history charts, process explorer, alerts, recommendations, machine and agent settings; **the selected machine is identified by its IP address everywhere** (routes, API calls), never a hidden id; poll about every 5 seconds for latest data, paused when the tab is hidden; history windows 15m, 1h, 6h, 24h, 7d, 30d with server-side downsampling; **no WebSockets, SSE or Realtime** without a new approval. Open questions to put to the owner: component and chart libraries (each new dependency needs approval), styling approach, the shape of the route tree for IPv6-safe URL encoding (`encodeIpForPath` exists), and how the admin screens (tokens, agents, audit) are laid out.
2. Then **E8-2 (SMD-93)** application setup, **E8-3 (SMD-94)** typed API client and polling layer, **E8-4 (SMD-95)** authentication screens. Authentication is Supabase Auth in the browser; the browser sends the access token as a Bearer token to the Express API, which verifies it and loads the role itself (`GET /api/v1/me`, contract D13). The browser never gets a Supabase service-role key (`pnpm check:bundle` scans the build), and the API allows your origin only through `WEB_ORIGINS`.
3. **What to build against:** the contracts and their Zod schemas in `packages/api-contracts` (the documentation is `docs/api/contracts.md`), and **ready-made mock responses** in `packages/api-contracts/src/mocks.ts` (`mockMachineList`, `mockLatestMetrics`, `mockMetricsHistory`, `mockTopProcesses`, `mockAlerts`, and so on) so every page can be built before the endpoints exist. `apps/web/src/dashboard-mocks.test.ts` shows how they are used. The live routes today are `/me` and the admin routes M1 to M8, so the **enrollment and agent administration screen (E8-17, SMD-108)** can be built against the real API right away.
4. Existing pieces: `apps/web` (layout, a page, env validation, Playwright smoke test in `apps/web/e2e`, `apps/web/AGENTS.md` with notes for agents working in it), `@smd/validation` (IP and pagination schemas shared with the API, browser safe), the role matrix helper in `packages/api-contracts/src/roles.ts` (which role may call what; the API enforces it, the UI uses it to decide what to show).

### Track B: Backend data endpoints, E7 (Jira SMD-76), the critical path

Do these in this order. Each is a SQL function plus a route plus tests, all following one pattern (below).

1. **E7-8 Heartbeat and agent configuration (SMD-84)**: contract A2. Call `claimAgentIp` from `apps/api/src/services/ip-claim.ts` (it maps the database policy to the error catalog: same IP, re-association, `ip_not_allowed`, `ip_already_claimed`, rate limit); return `rotate_credential: true` from `req.agent.rotateCredential` (set by the agent guard); return the configuration only when the agent's `config_version` differs, from the view `effective_agent_config` (**`smd_api` has no select on it yet: add the grant in your migration**); update `agents.last_seen_at`, `machines.last_heartbeat_at` and the capabilities. `required_action: re_enroll` when the agent has no usable enrollment.
2. **E7-6 Metrics ingestion (SMD-82)**: contract A3, the biggest piece. Idempotent by `batch_id`; whole-batch acceptance; the ledger `ingest_batches` needs the `kind` and `response` columns (decision R, `docs/api/backend-design.md`), and ledger rows for top and inventory batches are purged after 6 hours; write only through a `security definer` function; attribute a queued batch taken under an older IP through `agent_ip_history` with the five-minute tolerance (decision R, story **E7-15, SMD-173**, which also changes the agent).
3. **E7-7 Process ingestion (SMD-83)** (A4 top processes, A5 inventory), then **E7-5 Machine registry (SMD-81)** (D1, D2, with the optional `agent_state`), **E7-9 to E7-12** (latest, history, processes, alerts reads), **E7-13** hardening, **E7-14** the integration suite.
4. **SMD-174 (E7-16): the agent runtime assembly in `main`.** Found at the end of E6: the pieces are tested but not wired together. It depends on E7-6 and E7-8 and is best done right after them, because it is the first real end-to-end run of agent against API and database.

**The pattern for a new endpoint** (copy an existing one, for example `routes/agent-admin.ts` with `repositories/agent-admin.ts` and the migration `20261205150000_agent_lifecycle_functions.sql`):

1. The endpoint's contract already exists in `packages/api-contracts` (a change is additive and needs `pnpm contracts:update`, see section 5).
2. **Writes go through a `security definer` SQL function** in schema `app` (fixed `search_path`, the audit row written in the same transaction, granted to `smd_api` one function at a time). The API role has no insert, update or delete on any table. Add the grant to `supabase/tests/database/api_role.test.sql` (it lists the executable functions on purpose). Reads are plain selects of columns `smd_api` may read (add grants and a read policy for new tables or views).
3. A repository in `apps/api/src/repositories/`, a route in `apps/api/src/routes/` built with `defineRoute({ contract, handler })`, registered in `apps/api/src/compose.ts`. **The contract alone decides the guard** (public, agent, enrollment, viewer, admin); building the app fails if a route lacks its guard. Validate caller input with `parseInput` (a 400), never trust the database or the contract of your own response.
4. Tests in layers: pgTAP for the function, unit tests for the pure logic, **integration tests against the real database as `smd_api`** (`startTestApp`, the helper `freshNet(owner)` for enrolling agents on a network nobody used, the generous limits in `testing/security.ts`), and add the endpoint to the attack suite `security/attacks.integration.test.ts` if it is exposed to agents or admins (it already walks every registered route for authentication and role bypass).
5. Update `docs/api/contracts.md` and the "as built" section of `docs/api/backend-design.md`.

### Later epics

E9 (analytics) starts with its design gate (E9-1) and needs ingestion from E7-6. E10 (Docker, services, reverse proxy with TLS), E11 (test strategy, load, soak, security review, acceptance) and E12 (CI/CD, documentation) start with their design gates. E11-9 reuses the E6-13 attack suite.

## 5. Rules that bite (read before changing anything)

- **The machine IP is the primary key and the machine identity** (`machines.ip_address`, Postgres `inet`). There is **no `machine_id`**. `agent_id` only authenticates an installation. A new IP creates a new machine record and keeps the old one. Changing this needs a new explicit approval (`CLAUDE.md` section 4).
- **IP parsing exists in one place only**: `@smd/validation` (`parseMachineIp`, `parseBoundCidr`, `parseTrustedProxy`). A test fails if another file parses addresses by hand.
- **Contracts are a public interface.** `pnpm check:contracts` compares every request and response field with `packages/api-contracts/contract-baseline.json`. An additive change (a new optional field or endpoint) is recorded with `pnpm contracts:update` in the same pull request; a breaking change needs a new version path. Fixtures in `packages/api-contracts/src/fixtures` are replayed by the API and agent tests.
- **Errors come from one catalog** (`packages/shared-types/src/errors.ts`, 47 codes, RFC 9457 problem documents with a request id). Add a code there with its status, retry flag and fixed texts; authentication errors have fixed details so nothing about a credential is echoed.
- **Secrets:** tokens (`smdt_`) and credentials (`smdc_`) are 256 bits, stored as SHA-256 only, compared in constant time, shown once, and never logged, audited or echoed. `pnpm check:secrets` fails on a committed value of that shape (tests generate them at run time; fixtures use `fixture_` placeholders). The API holds **no Supabase service-role key** (`pnpm check:service-role`); it connects as `smd_api`.
- **Read only product:** never add anything that kills processes, deletes files or changes host settings, and no command execution driven by a payload (`CLAUDE.md` section 8). The agent runs only the programs on its allow-list (`apps/agent/src/collectors/commands.ts`).
- **No WebSockets, SSE or Realtime** in release 1 without a new approval; the dashboard polls.
- Timestamps are UTC; say whether a timestamp is the sample time, the batch time or the ingestion time.

## 6. Local environment notes

- **A date-dependent test failure was fixed on 2026-12-05.** Five tests in `apps/agent/src/runtime/reliability.test.ts` failed everywhere (CI included) once the real date passed 2026-12-05, because the runtime did not give its injected clock to the queue guard, so the 24 h age limit used the real date against samples stamped 2026-12-04. The runtime now passes its clock on, and a regression test covers it. If those five fail again, that is a real regression, not the machine.
- **Security software on the original developer machine breaks three tests** (real PowerShell host tests in `apps/agent`) and skips the loopback TLS end-to-end tests; CI is the reference and is clean. If you see exactly those three failing on your machine too, it is the same cause. The repository's `pre-push` hook runs the whole suite, so on that one machine pushes needed `--no-verify` with the owner's permission, per branch; on a clean machine it should pass.
- The Windows `agent-smoke` CI job is occasionally flaky (the Windows PowerShell collectors); a re-run normally passes. A separate story to fix it is suggested in section 7.
- Docker on that machine cannot install npm packages (same interception); do not work around it by switching TLS verification off.
- The local database accumulates data across integration test runs; tests are written not to depend on an empty database, and pgTAP runs in a transaction. `pnpm exec supabase db reset` always gives a clean start.
- Before the API is first connected to the real Supabase dev project, check two things recorded in `docs/api/backend-design.md` (section 11): the pooler's user format for the custom role (`smd_api.<project-ref>`) and whether the project signs tokens with published keys or the legacy shared secret.

## 7. Waiting on the owner (do not decide these yourself)

- Close the epics **E2 (SMD-9)**, which still has SMD-21 (index and volume validation, the load test part was skipped), and **E3 (SMD-22)**.
- **Windows overhead budget** (`.claude/OPEN_DECISIONS.md` section O).
- Confirm the E5 choices: clock skew thresholds of 60 s and 270 s, the config version kept only in memory, and the age limit per frozen batch.
- Whether to open a separate story for the flaky Windows collectors in CI, and one for a clear "re-enrollment required" message in the agent when its credential was revoked (today it stops sending and keeps its data, as built in E5).
