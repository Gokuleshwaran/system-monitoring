# Test strategy, quality gates and defect workflow (E11-1, SMD-141)

Status: **approved 2026-12-06, all recommendations** (decision X in `.claude/OPEN_DECISIONS.md`). Item 4: the owner can use Ubuntu 24.04 or 22.04, Debian 12, Windows 11, Windows Server 2022, one NVIDIA GPU host, a Docker host, and a physical machine plus a VM (the last two added by the owner after the first answer).

## 1. Baseline (what exists today)

| Level                      | Where                                                                                                      | Owner epic | Runs in CI today                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------- | ---------------------------------- |
| Unit                       | `*.test.ts` in `apps/*` and `packages/*` (Vitest); `*.test.mjs` for infrastructure scripts (`node --test`) | each epic  | `test`, `build`                    |
| API and repository         | `apps/api/src/routes/api-suite.integration.test.ts` and route tests                                        | E7         | `database` (real Postgres)         |
| Database                   | `supabase/tests/database/*.test.sql` (27 files, pgTAP)                                                     | E2, E6, E9 | `database`                         |
| Security attacks (API)     | `apps/api/src/security/attacks.integration.test.ts` (the E6-13 suite), rate-limit tests                    | E6         | `database`                         |
| Scenario and load (worker) | `scenarios.test.ts` (20 scenarios), `worker.load.test.ts` (100 and 500 machines)                           | E9         | scenarios yes; load on demand only |
| Agent on real OS           | `agent-smoke` (Linux and Windows runners), `agent-package`, `docker-agent`                                 | E4, E10    | yes                                |
| End to end (server stack)  | `smoke` job: real images behind the real proxy, a real agent enrolls, API answers                          | E10        | yes                                |
| Static checks              | lint, typecheck, strict, secret and service-role scans, `check-compose`, dependency audit, Prettier        | E1, E10    | yes                                |
| Frontend                   | Vitest component and unit tests (E8, collaborator)                                                         | E8         | `test`                             |
| Coverage                   | `@vitest/coverage-v8` is configured; `pnpm test:coverage` exists; **no thresholds, not run in CI**         | E1         | no                                 |
| Test register              | `docs/testing/test-register.md` (every case written since E9, all "Not run")                               | process    | n/a                                |

Project rule (from the owner): **tests are written with the code but the suites are executed only in the consolidated testing phase after all epics are developed.** CI is the exception, because it runs automatically on every pull request. E11 is that consolidated phase plus the tooling it needs.

## 2. What each E11 story is (code, or only a run)

| Story                                 | Produces                                                                                                     | Needs people or hardware        | Can be built before the E8 frontend is done |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------- | ------------------------------------------- |
| E11-1 strategy (this page)            | Document, severity scale, Bug convention, exit criteria                                                      | Owner approval                  | yes                                         |
| E11-2 environments and synthetic data | A seeded synthetic dataset generator (no real hostnames, users or addresses) and a documented local stack    | A dedicated machine or VM       | yes                                         |
| E11-3 simulator and load generator    | A Node program that runs N simulated agents through the real contracts and transport, with a few real agents | none                            | yes                                         |
| E11-4 vertical slice on real hosts    | Run book and report                                                                                          | Real Windows and Linux hosts    | needs the dashboard for the last step       |
| E11-5 failure and recovery            | Scripted scenarios (API down, DB down, worker killed, network loss, clock skew, queue full)                  | the test stack                  | yes                                         |
| E11-6 data integrity and accuracy     | A comparison tool (agent values against OS tools on the same host) and replay and idempotency checks         | Real hosts                      | yes                                         |
| E11-7 performance and load            | Reports against the targets in item 7                                                                        | The test stack, simulator       | yes                                         |
| E11-8 soak                            | A multi-day run and a report                                                                                 | The test stack for several days | yes                                         |
| E11-9 security testing and review     | Reuses the E6-13 attack suite; adds a system review, automated scans and a ZAP baseline                      | none                            | frontend parts need E8                      |
| E11-10 hardware matrix                | Report per OS, distribution and GPU                                                                          | The machines in item 4          | yes                                         |
| E11-11 browser and accessibility      | Playwright and an accessibility scan, responsive checks                                                      | none                            | **no, needs E8**                            |
| E11-12 acceptance and sign-off        | Written acceptance checklist and the sign-off record                                                         | Owner                           | at the end                                  |

## 3. Open items (the seven from the epic) with options and a recommendation

### Item 1. Quality gates

- **A (recommended).** At least **80% line coverage on the critical modules only**: validation (`packages/validation`), ingestion (`apps/api/src/ingest`), authentication and authorization (`apps/api/src/auth`, the agent guard), the alert engine (`apps/api/src/worker`), and the agent queue (`apps/agent/src/queue`). Enforced as per-path thresholds in the Vitest configuration and run in CI by a `coverage` job once the suites are run; tracked and reported but **not gated** elsewhere. Every pull request must also be green on all existing jobs.
- B. A global threshold (for example 70%). Simple, but it pushes work into low-value code (UI glue, wiring) and invites tests written for the number.
- C. No numeric gate. Nothing stops a critical module from losing its tests.

Recommendation: **A.** The thresholds are switched on in E12-2 (PR validation), after the first full run shows the real numbers, so the gate starts at what is true and ratchets up. Not before, to avoid fabricating a pass.

### Item 2. Where the load and soak tests run

- **A (recommended).** A **local Supabase stack** (`supabase start`) on one dedicated machine or VM, with the real API, worker and web images from E10 in Compose beside it (`compose.smoke.yml` is the starting point). Never production. No cloud cost.
- B. The cloud Supabase dev project. Closest to production network behaviour but costs money, has pooler limits, and a soak would load a shared project.
- C. A local database only in CI for short load runs, plus A for soak.

Recommendation: **A for load and soak, with C added** as a short (a few minutes) load smoke in CI later (E12). The cloud project is not used for load without your explicit approval and a cost check.

### Item 3. Load generator

- **A (recommended).** A **purpose-built Node simulator** in `tools/loadtest/` (or `infrastructure/loadtest/`) that reuses `packages/api-contracts`, the real agent transport, queue and credential code, and generates plausible metrics from a seeded model. **No new dependency.** Plus **three to five real agents** on real hosts running at the same time, so results are not only simulated.
- B. k6. Mature reporting, but a new tool and a second description of the API that can drift from the contracts. Needs your approval as a new dependency.

Recommendation: **A.**

### Item 4. Hardware and OS matrix (needs your input)

CI covers only `ubuntu-latest` and `windows-latest` runners (no GPU, no physical hardware). A proposed minimum for release 1:

| Target                               | Why                                       |
| ------------------------------------ | ----------------------------------------- |
| Ubuntu 24.04 LTS (and 22.04 if kept) | Main Linux target                         |
| Debian 12                            | Second family, different systemd defaults |
| Windows 11                           | Desktop, Performance Counters, DPAPI      |
| Windows Server 2022                  | Service account and counters, no UI       |
| One NVIDIA GPU host (either OS)      | The only GPU path in release 1            |
| One Docker host                      | The Docker agent on a real host           |
| One physical machine and one VM      | Host-versus-container and VM behaviour    |

Question for you: which of these can you actually use? Anything missing is recorded as **not verified** in the release notes rather than assumed.

### Item 5. Security test depth

- **A (recommended).** Internal review per the security-review skill; the existing E6-13 attack suite re-run against the full stack; automated scans (dependency audit, image scan in E12-3, the secret and service-role scans we already have); an **OWASP ZAP baseline scan** (the official Docker image, passive, against the local stack; no repository dependency); a manual review of the identity, enrollment and IP rules against `CLAUDE.md` sections 4 and 5. No external penetration test.
- B. A, plus an external penetration test. Only if you ask; it has a cost and needs a scope and authorization.

Recommendation: **A.**

### Item 6. Release 1 acceptance

A **written checklist** derived from the approved scope (`CLAUDE.md` section 6) and the decisions in `.claude/OPEN_DECISIONS.md`, one line per requirement with its evidence (test id, report, or manual step) and a result. **Signed off by you as product owner.** Items not verified are listed with the reason, not hidden.

### Item 7. Performance targets (confirm)

| Measure                | Target                                                         | What exists                                                                 |
| ---------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Load                   | 100 agents at default intervals (about 50 requests per second) | none end to end yet (the simulator is E11-3)                                |
| Ingestion latency      | p95 under 200 ms                                               | no end-to-end measurement                                                   |
| Latest-metrics reads   | p95 under 300 ms                                               |                                                                             |
| 30-day history reads   | p95 under 500 ms                                               |                                                                             |
| Alert evaluation cycle | under 5 seconds                                                | E9 measured: 100 machines under 500 ms, 500 under 2.5 s (a unit-level test) |
| Agent overhead         | under 2% of one CPU core, under 100 MB RAM                     | the **Windows budget is still waiting for your decision** (handoff page)    |

Recommendation: **confirm as proposed**, and measure each at 100 agents and again at 200 (headroom). Results are reported with the percentile, the environment and the commit.

## 4. Defect severity, priority and the Bug workflow

| Severity    | Meaning                                                                                                                       |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| S1 Critical | Security hole; wrong machine identity; data loss or silent data corruption; a service that cannot start; a credential exposed |
| S2 Major    | A main flow fails or reports wrong values; no workaround; alerts missing or false at scale                                    |
| S3 Minor    | A flow works with a workaround, a wrong message, a cosmetic fault in a non-main screen                                        |
| S4 Trivial  | Text, spacing, a documentation slip                                                                                           |

Priority is set by the owner and may differ from severity (a minor fault in a demo path can be urgent). Convention: Jira issue type **Bug**; link **is caused by** to the story it belongs to; the first line gives the commit, environment (host, OS, versions) and the test id; steps, expected, actual; logs with no secrets or real names. A fixed defect is **re-tested by the same case** and the register row is updated; a defect is never closed on a code reading.

## 5. Execution order of the consolidated phase

Unit, API and backend integration, database, agent, frontend, end to end, security, performance (as agreed), then soak (it runs over days, started early and read at the end). After each stage: results recorded in the register, defects raised, fixes, **re-run of the affected stage**. Exit from a stage needs no open S1 or S2.

## 6. Test report (every run)

Commit, date, environment (host or runner, OS, versions, database), command, the **exact** counts (passed, failed, skipped, not run) and the failed case ids. A case that was not run is "Not run" with a reason. No result is written from memory.

## 7. Release 1 exit criteria

- Every acceptance line has a result; no line is silently missing.
- **No open S1 or S2.** Open S3 and S4 are listed with a decision (fix, waive, defer).
- Critical-module coverage at or above the item 1 threshold, measured in the final run.
- The security stage is complete, with no open S1 or S2 and every accepted risk written down.
- The performance targets are met or the gap is recorded with the owner's decision.
- Real-host results for the hardware actually available; every other target stated as not verified.

## 8. What I would build after approval (and in what order)

1. E11-1: this page into its final form, decision X, an update of the testing-devops skill, issue templates for Bug and the sign-off checklist skeleton.
2. E11-2: the seeded synthetic data generator and the local test stack run book.
3. E11-3: the simulator and load generator.
4. Scripts and harnesses for E11-5, E11-6 and E11-9 (the parts that are code).
5. Runs for E11-4, E11-7, E11-8, E11-10 and E11-11 only in the consolidated phase, with your hosts, after E8 is done.
