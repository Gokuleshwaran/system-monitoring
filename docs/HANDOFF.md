# Handoff: where the project stands and where to start (2026-12-06)

This page is for anyone who pulls `main` and continues the work. Read it first, then `CLAUDE.md` (project-wide rules) and `.claude/OPEN_DECISIONS.md` (every approved decision). Jira project `SMD` is the plan; every story has its dependencies and acceptance criteria.

## Status at a glance (2026-12-06, end of day)

- **Development of every epic except the frontend (E8) is on `main`.** E1 to E7 and E9 (analytics, alerts, recommendations) are done; **E10** (packaging and deployment: archives, Windows Service, systemd, Docker agent, Compose stack with TLS, smoke test, upgrade and rollback), **E11** (testing tooling and run books) and **E12** (CI/CD, release, operations, backup, the documentation set) are merged. CI is green on `main`.
- **What "done" means here.** Code and documents are written, reviewed and merged, and CI exercises what CI can. The **consolidated test phase** (running the suites, the real-host runs, load and soak, failure drills) has **not** been done: tests were written with the code and executed only by CI. `docs/testing/test-register.md` lists every case as "Not run" until it is run; `docs/testing/acceptance.md` is the release 1 checklist with the owner's sign-off.
- **E8 (frontend)** belongs to the collaborator; the dashboard user guide waits for it.
- **Start here:** `docs/README.md` (the index), then `docs/cicd/design.md` and `docs/testing/strategy.md` (decisions Y and X).
- **Latest decisions:** W (packaging), X (testing), Y (CI/CD, release, documentation), all in `.claude/OPEN_DECISIONS.md`.

### What is still open (nobody has done it yet)

| Item                                                                                                                                                                                                                                                                                            | Who                | Where                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------ |
| Repository settings: branch protection with the required checks (main has none), push protection, Dependabot and the Dependency graph (then set the repository variable `DEPENDENCY_REVIEW` to `true`), the `dev` and `production` Environments with a required reviewer and their secrets      | Owner              | `docs/cicd/repository-settings.md`, `environments-and-secrets.md`              |
| Run the `release` workflow as a dry run (Actions, release, dry_run true), then the first tag; set GHCR package visibility                                                                                                                                                                       | Owner              | `docs/cicd/release-process.md`                                                 |
| Confirm the Supabase plan, backup retention and point-in-time recovery; choose an uptime service                                                                                                                                                                                                | Owner              | `docs/cicd/backup-and-recovery.md` section 4, `operations.md`                  |
| The Windows agent overhead budget (CPU and memory)                                                                                                                                                                                                                                              | Owner              | `.claude/OPEN_DECISIONS.md` section O                                          |
| The consolidated test phase on the hosts of decision X (Ubuntu 22.04/24.04, Debian 12, Windows 11, Server 2022, an NVIDIA GPU host, a Docker host, a physical machine and a VM): vertical slice, accuracy, failure scenarios, 100 and 200 agent load, soak, security review with a ZAP baseline | Owner and a tester | `docs/testing/*`                                                               |
| Someone other than the author follows each install guide and the server guide, and reviews the deployment checklist (SMD-139)                                                                                                                                                                   | A second person    | `docs/guides/*`                                                                |
| The browser and accessibility audit and the dashboard guide's screen names, after E8                                                                                                                                                                                                            | Frontend owner     | `docs/testing/browser-accessibility.md`, `docs/guides/dashboard-user-guide.md` |
| First administrator creation is SQL only; there is no user management screen in release 1                                                                                                                                                                                                       | Decision           | `docs/guides/server-deployment.md` section 5                                   |
| Ingestion coverage is 53.4% from the unit tests against the 80% target (floor 50%)                                                                                                                                                                                                              | Developer          | `infrastructure/scripts/coverage-gates.json`                                   |
| The libssl3 findings in the distroless base image are excepted until 2027-01-31; refresh the pinned digest when upstream rebuilds, and confirm with `ldd` that Node does not load the system library                                                                                            | Developer          | `security-exceptions.json`                                                     |

### Jira states that differ from "done"

Stories that need real hosts, accounts or the frontend are deliberately **not** Completed: SMD-139, 144, 145, 146, 147, 148, 149, 150, 151, 152, 157, 159, 160, 161, 163, 165, 168, 169, 170, 171. Each carries a comment saying what is not verified.

## 1. What exists today

| Epic                                                             | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1 Foundation, E4 Agent core, E5 Agent reliability and transport | Done and merged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| E2 Database, E3 Contracts                                        | Done; the epics stay open for two owner decisions (see section 7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| E6 Enrollment and security                                       | Done and merged (tokens, enrollment, agent guard, IP policy, rotation, revocation, rate limits, HTTPS, audit view, attack suite, agent credential storage and enrollment client)                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **E7 Backend API**                                               | **Done and merged**, all stories including the ingestion hardening tests (SMD-89), the API suite (SMD-90), the agent `collected_ip` (SMD-173) and the agent runtime in `main` (SMD-174). The database integration tests and the SQL of the dashboard reads ran in CI and passed. **Open:** a real agent-to-API-to-database test (no place for a cross-app test is decided); S5 (tune an alert rule) is a contract endpoint that nothing serves and has no story (pinned in `apps/api/src/route-coverage.test.ts`); `apps/agent/src/main.ts` has no test of its own; no agent integration step in CI |
| **E8 Frontend**                                                  | **In progress.** SMD-92 to SMD-96 are done (design approved, app setup, typed API client and polling, sign-in and session, layout and role-aware navigation), merged in pull request #27. Next: SMD-97 (section 4, Track A)                                                                                                                                                                                                                                                                                                                                                                         |
| E9 Analytics, alerts, recommendations                            | Not started (starts with its design gate E9-1; ingestion from E7 exists)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| E10 Packaging, E11 Testing, E12 CI/CD and docs                   | Not started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

What the API serves now: health, `/me`, the admin routes M1 to M8, the agent routes A1 to A6, the settings S1 to S4, the machine registry D1 and D2, the metric reads D3 and D4, the process explorer D5 and D6, and alerts and recommendations D7 to D12 (acknowledge is admin only). **Not served:** S5.

What the agent does now: collects (E4), keeps the queue, batches, delivers, sends heartbeats and handles clock skew (E5), enrolls and stores its credential (E6), and `main.ts` runs all of it together (SMD-174), including sending queued data of an older IP with `collected_ip` (SMD-173). A real run against the API and database has not been done by hand or by an automated test.

What the dashboard does now: a signed-in user sees an app shell (top bar with the machine in context, a last-updated indicator and a user menu; a sidebar with role-aware navigation) around a placeholder home page. Sign-in, the typed API client with 5 second polling, and the admin-only guard exist. There are **no data pages yet**; those are SMD-97 onward.

## 2. Set up (about ten minutes)

Needs Node 22.15 or newer and pnpm (the exact version is pinned in `package.json`). Docker Desktop (the local database) is **optional**: frontend work does not need it, and CI runs the database tests for anyone without Docker.

```bash
git checkout main && git pull
pnpm install
pnpm build:packages                 # the apps import the built packages; rerun after changing packages/*
pnpm exec supabase start            # only for backend or database work: local Postgres on port 54322 (Docker)
pnpm exec supabase db reset         # applies supabase/migrations and supabase/seed.sql
```

Run the checks before every push (CI runs the same). **Run the whole `pnpm lint`, not only eslint:** it also runs the scans for secrets and for the Supabase service-role key name.

```bash
pnpm format:check && pnpm lint      # lint = eslint + strict check + service-role scan + secret scan + typecheck
pnpm check:contracts                # the API contract baseline (see section 5)
pnpm test                           # unit tests of every workspace
pnpm build && pnpm check:bundle     # the web build, then the scan of the browser bundle for server-only code and secrets
pnpm exec supabase test db          # pgTAP database tests (run on a freshly reset database)
export DATABASE_URL=postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres
pnpm --filter @smd/api test:integration   # API against the real database as the least-privilege role smd_api
```

The development password above is public on purpose (it is in `supabase/seed.sql`); the API refuses it in production.

**Running the dashboard:**

```bash
pnpm --filter @smd/web dev          # http://localhost:3000
pnpm --filter @smd/web test         # unit and component tests (jsdom)
pnpm --filter @smd/web exec playwright test   # smoke tests in a real browser (starts its own dev server)
```

The web app reads `NEXT_PUBLIC_API_BASE_URL` (default `http://localhost:4000`) and, optionally, `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` (the public anon key only; set both or neither, see `apps/web/.env.example`). **Without the Supabase pair every dashboard page shows "sign-in is not configured"**, which is expected. A real browser call to the API also needs the web origin in the API's `WEB_ORIGINS`.

## 3. How we work (keep doing this)

- **One branch and one pull request per epic or batch of stories.** Branch names: `feature/SMD-<epic>-<topic>`. Commit messages start with the story keys (`SMD-82: ...`), one commit per story. **Nobody merges their own pull request**; the owner reviews and merges.
- **CI runs only on an open pull request**, against its latest commit. A closed pull request gets no checks, and "Re-run jobs" re-runs the old commit: after a fix, push to a branch that has an open pull request (reopen it or open a new one).
- **Jira:** assign the story to yourself, move it to **Development In Progress** (transition 31), post a result comment (what was built, how it was verified, what is left), move to **Code Review** (51) when the pull request is open and CI is green, and to **Completed** (61) after the merge. A story that is only partly done says so in its comment.
- **Unresolved design work needs approval first** (`CLAUDE.md` section 13): state the baseline, list the open decisions, give options with a recommendation, and wait for an answer before locking anything into code or a migration. Every "design gate" story (E8-1 is done; E9-1, E10-1, E11-1, E12-1 are next) is exactly this. Record decisions in `.claude/OPEN_DECISIONS.md`.
- **Tests prove behavior, so test the tests:** after writing a security-relevant test, break the code on purpose (a mutation) and check that the test fails, then restore it. Check that the mutation really changed the file: a pattern that does not match changes nothing and the test "passes".
- **Do not install a dependency, run a destructive command or change cloud resources without asking.** Frontend dependencies approved so far (`.claude/OPEN_DECISIONS.md` section U): `@testing-library/react`, `jsdom`, `swr` and `@supabase/supabase-js` (all installed), and `recharts` (install when SMD-100 starts). Use the skills in `.claude/skills/` (`backend-api`, `database-supabase`, `frontend-dashboard`, `monitoring-agent`, `security-review`, `testing-devops`, `architecture`).
- **The pre-push hook** runs the typecheck and every unit suite. A timing-sensitive agent test can time out when the machine is busy (the "long outage" scenario was fixed with its own 30 second timeout). If another one does, give it an explicit timeout; do not use `--no-verify` without asking the owner.

## 4. Where to start

**Recommended split:** one person continues the **frontend (E8)**; the other takes the **backend leftovers and E9** (analytics, alerts, recommendations; its design gate E9-1 comes first). Both can work in parallel because the API already serves everything the dashboard reads except S5.

### Track A: Frontend, E8 (Jira SMD-91)

**Done (pull request #27):**

| Story  | What                                                                     | Where                                                                                           |
| ------ | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| SMD-92 | Design gate, approved by the owner                                       | `docs/frontend/design.md` (sections 1 to 8), decisions in `.claude/OPEN_DECISIONS.md` section U |
| SMD-93 | App setup: theme tokens, global styles, skip link, component test wiring | `apps/web/src/styles`, `apps/web/src/app/layout.tsx`                                            |
| SMD-94 | Typed API client and polling hook                                        | `apps/web/src/lib/api` (design doc section 9)                                                   |
| SMD-95 | Sign-in, session handling, auth guard                                    | `apps/web/src/lib/auth`, `apps/web/src/app/login` (design doc section 10)                       |
| SMD-96 | App shell and role-aware navigation                                      | `apps/web/src/components/app-shell`, `apps/web/src/app/(dashboard)` (design doc section 11)     |

**Decisions you must respect** (approved, `.claude/OPEN_DECISIONS.md` section U): hand-built components with CSS Modules and the CSS variables of `styles/tokens.css` (no UI kit); Recharts for time series and hand-built SVG for sparklines; SWR over the typed client for polling; the Supabase session lives in the browser and its access token goes to the API as a Bearer token; all dashboard data is fetched in the browser from the Express API (no backend-for-frontend); **the URL is the only source of the selected machine** (`/machines/<ip>/...`); the role comes from `GET /api/v1/me` and menus use `roleMatrix()`, while the API is the one that enforces access; light and dark themes follow the operating system.

**How to build a page** (copy the pattern of the shell and the tests):

1. Put the page under `apps/web/src/app/(dashboard)/...`. The route group already wraps it in the auth guard and the shell, so do not add your own `<main>`.
2. Read data with `useApi(contract, { params, query }, { pollMs })` from `src/lib/api` (the contracts are in `@smd/api-contracts`; `LATEST_POLL_MS` is 5000; polling pauses on a hidden tab). A machine path parameter is always `{ ip }` and goes through `encodeIpForPath`. An error is an `ApiProblem` with `code`, `status` and `requestId`; show the request id.
3. Report how fresh the data is with `useReportLastUpdated(date)` so the shell's indicator works.
4. Turn the menu entry on by setting `built: true` in `components/app-shell/nav-items.ts` (the menu never links to a page that does not exist).
5. Show unavailable metrics as unavailable (`available: false` or `null`), never as 0.
6. Test with the contract mocks (`packages/api-contracts/src/mocks.ts`) and `renderSignedIn` from `apps/web/src/testing/signed-in.tsx` (a fake signed-in user with a chosen role); mutation-check anything role dependent.

**Next stories, in order** (one branch per batch, one commit per story):

- Batch 2: **SMD-97** machine inventory (D1; read the stale or offline threshold from the contract fields), **SMD-98** machine selector and IP routing, **SMD-99** machine overview (D2, D3, association history notice).
- Batch 3: **SMD-100** CPU and RAM (install `recharts` here, approved), **SMD-101** GPU (unsupported and permission-denied states), **SMD-102** disk and network, **SMD-103** historical charts (D4, range picker).
- Batch 4: **SMD-104** process explorer (D5, D6), **SMD-105** alerts (D7 to D9, acknowledge for admins only), **SMD-106** recommendations (D10, D11), **SMD-107** agent settings (S1 to S4; alert rules read-only because S5 is not served).
- Batch 5: **SMD-108** enrollment and agent administration (M1 to M8), **SMD-109** loading, empty and error states, **SMD-110** responsive layout and accessibility, **SMD-111** frontend test suite (add a Playwright job to CI here, decision D9).

**Not verified yet:** a real Supabase sign-in and a real browser call to the API. Everything so far is tested with a fake sign-in and a fake `fetch`. Whoever has a Supabase project should set the two `NEXT_PUBLIC_SUPABASE_*` values and `WEB_ORIGINS` and try one real sign-in (section 7).

### Track B: Backend leftovers, then E9

E7 is finished. What is left on the backend:

1. **S5 `PATCH /api/v1/alert-rules/{rule_key}`** (tune an alert rule): in the contract, served by nothing, no Jira story yet. When it is served, remove it from `KNOWN_UNSERVED` in `apps/api/src/route-coverage.test.ts` (the test fails until you do).
2. **A real agent-to-API-to-database test.** Where it lives is undecided because no app imports another today (owner decision, section 7).
3. **E9** starts with its design gate (E9-1): rule-based alerts and recommendations on the stored metrics.

**The pattern for a new endpoint** (copy an existing one, for example `routes/agent-admin.ts` with `repositories/agent-admin.ts` and the migration `20261205150000_agent_lifecycle_functions.sql`):

1. The endpoint's contract already exists in `packages/api-contracts` (a change is additive and needs `pnpm contracts:update`, see section 5).
2. **Writes go through a `security definer` SQL function** in schema `app` (fixed `search_path`, the audit row written in the same transaction, granted to `smd_api` one function at a time). The API role has no insert, update or delete on any table. Add the grant to `supabase/tests/database/api_role.test.sql` (it lists the executable functions on purpose). Reads are plain selects of columns `smd_api` may read (add grants and a read policy for new tables or views).
3. A repository in `apps/api/src/repositories/`, a route in `apps/api/src/routes/` built with `defineRoute({ contract, handler })`, registered in `apps/api/src/compose.ts`. **The contract alone decides the guard** (public, agent, enrollment, viewer, admin); building the app fails if a route lacks its guard. Validate caller input with `parseInput` (a 400), never trust the database or the contract of your own response.
4. Tests in layers: pgTAP for the function, unit tests for the pure logic, **integration tests against the real database as `smd_api`** (`startTestApp`, the helper `freshNet(owner)` for enrolling agents on a network nobody used, the generous limits in `testing/security.ts`), and add the endpoint to the attack suite `security/attacks.integration.test.ts` if it is exposed to agents or admins (it already walks every registered route for authentication and role bypass). `apps/api/src/route-coverage.test.ts` checks that every contract endpoint is served once with the right guard.
5. Update `docs/api/contracts.md` and the "as built" section of `docs/api/backend-design.md`.

### Later epics

E9 (analytics) starts with its design gate (E9-1). E10 (Docker, services, reverse proxy with TLS, build arguments for the `NEXT_PUBLIC_*` values, a strict Content-Security-Policy), E11 (test strategy, load, soak, security review, acceptance) and E12 (CI/CD, documentation) start with their design gates. E11-9 reuses the E6-13 attack suite.

## 5. Rules that bite (read before changing anything)

- **The machine IP is the primary key and the machine identity** (`machines.ip_address`, Postgres `inet`). There is **no `machine_id`**. `agent_id` only authenticates an installation. A new IP creates a new machine record and keeps the old one. Changing this needs a new explicit approval (`CLAUDE.md` section 4).
- **IP parsing exists in one place only**: `@smd/validation` (`parseMachineIp`, `parseBoundCidr`, `parseTrustedProxy`). A test fails if another file parses addresses by hand.
- **Contracts are a public interface.** `pnpm check:contracts` compares every request and response field with `packages/api-contracts/contract-baseline.json`. An additive change (a new optional field or endpoint) is recorded with `pnpm contracts:update` in the same pull request; a breaking change needs a new version path. Fixtures in `packages/api-contracts/src/fixtures` are replayed by the API and agent tests.
- **Errors come from one catalog** (`packages/shared-types/src/errors.ts`, 47 codes, RFC 9457 problem documents with a request id). Add a code there with its status, retry flag and fixed texts; authentication errors have fixed details so nothing about a credential is echoed.
- **Secrets:** tokens (`smdt_`) and credentials (`smdc_`) are 256 bits, stored as SHA-256 only, compared in constant time, shown once, and never logged, audited or echoed. `pnpm check:secrets` fails on a committed value of that shape (tests generate them at run time; fixtures use `fixture_` placeholders). The API holds **no Supabase service-role key** (`pnpm check:service-role`); it connects as `smd_api`. That scan also rejects the plain words for the key name in any file outside `apps/api`, docs and config, even in a comment.
- **The browser holds only the public anon key and the user's access token.** `pnpm check:bundle` scans the web build. `NEXT_PUBLIC_*` values are frozen into the build when it is made, so one built image cannot serve two environments (E10 will pass them as build arguments).
- **Frontend:** the machine in context comes only from the URL; unavailable metrics are never drawn as 0; admin items are hidden with `roleMatrix()` but the API is what enforces roles; no dependency beyond the approved list without asking.
- **Read only product:** never add anything that kills processes, deletes files or changes host settings, and no command execution driven by a payload (`CLAUDE.md` section 8). The agent runs only the programs on its allow-list (`apps/agent/src/collectors/commands.ts`).
- **No WebSockets, SSE or Realtime** in release 1 without a new approval; the dashboard polls.
- Timestamps are UTC; say whether a timestamp is the sample time, the batch time or the ingestion time.

## 6. Local environment notes

- **A date-dependent test failure was fixed on 2026-12-05.** Five tests in `apps/agent/src/runtime/reliability.test.ts` failed everywhere (CI included) once the real date passed 2026-12-05, because the runtime did not give its injected clock to the queue guard, so the 24 h age limit used the real date against samples stamped 2026-12-04. The runtime now passes its clock on, and a regression test covers it. If those five fail again, that is a real regression, not the machine.
- **Security software on the original developer machine breaks three tests** (real PowerShell host tests in `apps/agent`) and skips the loopback TLS end-to-end tests; CI is the reference and is clean. If you see exactly those three failing on your machine too, it is the same cause. The repository's `pre-push` hook runs the whole suite, so on that one machine pushes needed `--no-verify` with the owner's permission, per branch; on a clean machine it should pass.
- **The original developer runs without Docker**, so the database tests (pgTAP and the `*.integration.test.ts` files) were verified only by CI. If you change SQL or an API route, run them locally with Docker if you can, or open the pull request and read the `database` job.
- The Windows `agent-smoke` CI job is occasionally flaky (the Windows PowerShell collectors); a re-run normally passes. A separate story to fix it is suggested in section 7.
- Docker on that machine cannot install npm packages (same interception); do not work around it by switching TLS verification off.
- The local database accumulates data across integration test runs; tests are written not to depend on an empty database, and pgTAP runs in a transaction. `pnpm exec supabase db reset` always gives a clean start.
- Before the API is first connected to the real Supabase dev project, check two things recorded in `docs/api/backend-design.md` (section 11): the pooler's user format for the custom role (`smd_api.<project-ref>`) and whether the project signs tokens with published keys or the legacy shared secret.
- Generated folders (`.next`, `coverage`, `playwright-report`, `test-results`) are not committed. If `tsc` complains about `.next/types` after files move, run `pnpm build` once to regenerate them.

## 7. Waiting on the owner (do not decide these yourself)

- **Jira (changed by the owner):** SMD-92 Completed; SMD-93 to SMD-96 Completed (pull request #27 is merged); SMD-91 Development In Progress. The E7 stories SMD-89, SMD-90, SMD-173 and SMD-174 can be Completed; the epic SMD-76 can close once the open backend items below are decided or have stories.
- Where a **real agent-to-API-to-database test** lives (no app imports another today), and whether to add an agent integration step to CI.
- Open a **story for S5** (tune an alert rule), which is in the contract but not served.
- Whether a **manual theme switch** is wanted (today light and dark follow the operating system, as approved).
- A **Supabase project URL and anon key**, plus `WEB_ORIGINS` on the API, to try a real sign-in and a real dashboard call. A strict Content-Security-Policy is planned for E10 to reduce the risk of keeping the token in browser storage.
- Close the epics **E2 (SMD-9)**, which still has SMD-21 (index and volume validation, the load test part was skipped), and **E3 (SMD-22)**.
- **Windows overhead budget** (`.claude/OPEN_DECISIONS.md` section O).
- Confirm the E5 choices: clock skew thresholds of 60 s and 270 s, the config version kept only in memory, and the age limit per frozen batch.
- (Answered: the flaky Windows collectors are SMD-175, fixed in #43 by a start-up grace for the PowerShell host.) (A clear "re-enrollment required" message now exists in the agent: it logs it when its credential was revoked, SMD-174. Only the dashboard side remains, in E8-17.)
