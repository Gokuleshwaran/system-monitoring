# Release 1 acceptance test plan and sign-off (E11-12, SMD-152)

Decision X: a written checklist derived from the approved scope (`CLAUDE.md` section 6) and the decisions in `.claude/OPEN_DECISIONS.md`, one line per requirement with its evidence and a result, **signed off by the product owner**. Results are real: a line not run is "Not run", a line that cannot be verified is "Not verified" with the reason. Nothing is filled in from memory.

## 1. How to use it

1. Run the stages of `strategy.md` section 5 and fill the register (`test-register.md`).
2. For each line below, put the result and the evidence (a register id, a report file, the commit).
3. A line is **Pass** only with evidence from a run on the release commit. **Fail** raises a Bug (severity per the strategy page). **Waived** needs the owner's name and reason.
4. The owner signs at the end (section 4).

## 2. The checklist

Result values: Pass, Fail, Waived, Not verified, Not run (all start as Not run).

### Scope and data path (`CLAUDE.md` 3, 6)

| #   | Requirement                                                                                                                                | Primary evidence                                               | Result  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- | ------- |
| A1  | Agents run on Windows and Linux physical machines and VMs                                                                                  | `hardware-matrix.md` results                                   | Not run |
| A2  | Native install and a Docker deployment path both work                                                                                      | `hardware-matrix.md`; CI `agent-package`, `docker-agent`       | Not run |
| A3  | CPU, RAM, disk, network, system details and processes are collected; GPU for NVIDIA, others report unsupported                             | Accuracy checks; `hardware-matrix.md` (GPU host)               | Not run |
| A4  | Top processes (every 5 s) and the full inventory (every 30 s) are available                                                                | Vertical slice step 5; `integrity-and-accuracy.md`             | Not run |
| A5  | Default intervals: CPU/RAM 2 s, slow 5 s, batch 5 s, heartbeat 15 s, top processes 5 s, inventory 30 s, devices 30 s                       | Simulator and real agent logs                                  | Not run |
| A6  | The agent buffers offline in a bounded queue and retries with bounded exponential backoff                                                  | `failure-and-recovery.md` section 2 (network loss, queue full) | Not run |
| A7  | The agent talks only to the Express API over authenticated HTTPS; the browser never talks to an agent; no service-role key outside the API | `security-testing.md` rows 1, 2, 11                            | Not run |

### Identity and enrollment (`CLAUDE.md` 4, 5)

| #   | Requirement                                                                                                                  | Primary evidence                                           | Result  |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------- |
| B1  | The IP address is the machine identity and key; no `machine_id`                                                              | Security review row 3; `identity.test.sql`                 | Not run |
| B2  | One active agent per IP; a second claim is refused and audited                                                               | Attack T3; row 4                                           | Not run |
| B3  | A changed IP creates a new machine record; the old one is kept and marked stale                                              | `claim_agent_ip.test.sql`; manual IP change on a real host | Not run |
| B4  | Enrollment needs an admin-issued one-time expiring token with a bound network; reuse, expiry and outside-network are refused | Attack T1                                                  | Not run |
| B5  | Credentials are hashed server-side, shown once, rotated by the agent (two phase), revoked at once                            | Attack T5, T9; `agent_lifecycle.test.sql`                  | Not run |
| B6  | The agent refuses to start rather than fall back to a readable credential                                                    | Security review row 7 on each host                         | Not run |

### Dashboard and API (`CLAUDE.md` 9, 10)

| #   | Requirement                                                                                                                                   | Primary evidence                                | Result  |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------- |
| C1  | Machine inventory, detail, latest metrics, history (windows 15m to 30d with downsampling), processes, alerts, recommendations, settings pages | `browser-accessibility.md`; E8 tests            | Not run |
| C2  | Latest metrics refresh about every 5 s and pause when the tab is hidden; no WebSockets, SSE or Realtime                                       | Browser audit; code review                      | Not run |
| C3  | Roles admin and viewer, enforced on the server on every route, deny by default                                                                | Attack T11                                      | Not run |
| C4  | Errors are RFC 9457 problem+json with request ids; pagination by cursor; `/api/v1` paths                                                      | `api-suite.integration.test.ts`; contract tests | Not run |

### Alerts and recommendations (`CLAUDE.md` 6, decision V)

| #   | Requirement                                                                                              | Primary evidence                                              | Result  |
| --- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------- |
| D1  | Rule-based alerts open on sustained breach, escalate, de-escalate, clear; offline detection (45 s) works | `scenarios.test.ts` (20 scenarios); vertical slice steps 6, 7 | Not run |
| D2  | Alerts are acknowledge-only and in-app; no notification channel                                          | Review; browser audit                                         | Not run |
| D3  | Every alert has a transparent recommendation naming evidence (top processes, disk estimate)              | Vertical slice step 6; `recommendations.test.ts`              | Not run |
| D4  | Missing data never fabricates an alert or a zero                                                         | `scenarios.test.ts` (gaps); `integrity-and-accuracy.md`       | Not run |

### Reliability and correctness (`CLAUDE.md` 7)

| #   | Requirement                                                                                    | Primary evidence                                            | Result  |
| --- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------- |
| E1  | Batches are idempotent by id; replays and duplicates add nothing; original timestamps are kept | `integrity-and-accuracy.md` section 1                       | Not run |
| E2  | An acknowledgement is sent only after the data is committed                                    | `ingest_metrics.test.sql`; failure scenarios (no data lost) | Not run |
| E3  | Unavailable is distinguished from zero everywhere (agent, API, UI)                             | Collector tests; accuracy check; browser audit              | Not run |
| E4  | Out-of-order batches and clock skew are handled and reported                                   | `failure-and-recovery.md` section 2                         | Not run |
| E5  | Retention: detailed 30 days; top-process history 5 s for 24 h then 1 per minute to 30 days     | `retention.test.sql`; after a soak                          | Not run |

### Security and privacy (`CLAUDE.md` 8)

| #   | Requirement                                                                  | Primary evidence               | Result  |
| --- | ---------------------------------------------------------------------------- | ------------------------------ | ------- |
| F1  | No process command lines, environment, user content or secrets collected     | Security review row 13         | Not run |
| F2  | No remote control or command execution; first release read-only              | Security review row 14         | Not run |
| F3  | Least privilege for containers, host mounts, service accounts and file modes | Security review row 15         | Not run |
| F4  | No secret in source, logs, bundles, images or payloads                       | Scans; attack T10; row 16      | Not run |
| F5  | The security stage has no open S1 or S2; every accepted risk is written down | `security-testing.md` findings | Not run |

### Deployment and operations (decision W)

| #   | Requirement                                                                                                   | Primary evidence                                             | Result  |
| --- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------- |
| G1  | A single-host Compose stack with TLS comes up healthy; only the proxy publishes ports                         | CI `smoke`, `images`; deployment checklist on the test stack | Not run |
| G2  | The deployment checklist and troubleshooting page were reviewed by someone who did not write them             | Reviewer's name and date                                     | Not run |
| G3  | Upgrade and rollback keep agent state; migrations are applied by the gated pipeline, never at container start | `upgrade-and-rollback.md` verified; E12 pipeline             | Not run |
| G4  | CI/CD, releases and documentation of E12 are complete                                                         | E12 stories                                                  | Not run |

### Performance (decision X)

| #   | Requirement                                                                                      | Primary evidence                             | Result  |
| --- | ------------------------------------------------------------------------------------------------ | -------------------------------------------- | ------- |
| H1  | 100 agents at default intervals (about 50 requests per second) with no unexpected failure        | `load-and-soak.md` section 3                 | Not run |
| H2  | Ingestion p95 under 200 ms; latest reads p95 under 300 ms; 30-day history reads p95 under 500 ms | Load report                                  | Not run |
| H3  | Alert evaluation cycle under 5 s at 100 machines                                                 | Worker log under load; `worker.load.test.ts` | Not run |
| H4  | Agent overhead under 2% of one core and 100 MB (the Windows budget awaits the owner)             | Real-host runs                               | Not run |
| H5  | Soak: days of load with no failure, flat memory, no restart                                      | `load-and-soak.md` section 4                 | Not run |

## 3. Exit criteria (from `strategy.md`)

- Every line has a result with evidence; none is silently missing.
- No open S1 or S2. Open S3 and S4 each have a decision (fix, waive, defer).
- Critical-module coverage at or above 80% in the final run (validation, ingestion, authentication, alert engine, queue).
- The security stage is complete; the performance targets are met or the gap is recorded with the owner's decision.
- Real-host results exist for the hardware actually available; every other target is stated as not verified.

## 4. Sign-off

| Field                                     | Entry                                           |
| ----------------------------------------- | ----------------------------------------------- |
| Release commit                            |                                                 |
| Date of the final run                     |                                                 |
| Lines Pass / Fail / Waived / Not verified |                                                 |
| Open defects (S1, S2, S3, S4)             |                                                 |
| Product owner                             | Name: Date:                                     |
| Decision                                  | Accepted / Accepted with waivers / Not accepted |
