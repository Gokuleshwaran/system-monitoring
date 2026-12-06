# The pull request pipeline, test reporting and scanning (E12-2, E12-3)

Decision Y. Every job runs on every pull request and on push to `main`, in parallel (about 12 to 15 minutes end to end). A job that fails blocks the merge once branch protection is on (`repository-settings.md`).

## 1. Jobs and what each proves

| Job (required check)             | Proves                                                                                                                                         | Where to look when it fails                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `format`                         | Prettier is satisfied                                                                                                                          | `pnpm format` locally                               |
| `lint`                           | ESLint, strict TypeScript settings, no service-role key outside `apps/api`, no secret in source, typecheck                                     | the job log; `pnpm lint`                            |
| `typecheck`, `test`              | Types; the unit tests of every workspace; the contract compatibility check                                                                     | the job log; `pnpm test`                            |
| `build`                          | Packages and apps build; no server-only code in the browser bundle; the Node tests of the scripts (packaging, compose policy, load test tools) | the job log                                         |
| `database`                       | Migrations apply to a real Postgres; the pgTAP tests; the API integration tests including the attack suite                                     | the job log (pgTAP output, vitest output)           |
| `agent-smoke` (Linux, Windows)   | The real collectors run for 60 s with no collector error                                                                                       | the JSON summary and the `failures` list in the log |
| `agent-package` (Linux, Windows) | The agent archive builds with the pinned runtime; install, service, state and manifest checks                                                  | the step that failed                                |
| `images`                         | The API, worker and web images build; non-root; Node 22.15+; no secret in the image; refusal on missing config; read-only start; Trivy scans   | the step that failed                                |
| `docker-agent`                   | The Docker agent reports the host, refuses a misconfigured container, keeps state; Trivy scan                                                  | the step that failed                                |
| `smoke`                          | The whole stack: proxy, web, API, worker; a real agent enrolls and its data is readable through the API                                        | the smoke log                                       |
| `audit`                          | No high or critical vulnerability in production dependencies                                                                                   | `pnpm audit --prod`                                 |
| `coverage`                       | Line coverage of the critical modules (decision X) from the unit tests; the table is in the job summary                                        | the job summary                                     |
| `security-exceptions`            | Every scan exception has a reason and an unexpired date (at most 90 days)                                                                      | `security-exceptions.json`, `.trivyignore`          |
| `codeql`, `dependency-review`    | Code scanning (security-extended queries) and no newly added vulnerable dependency                                                             | the Security tab; the review comment                |

## 2. Test reporting

- Each job's log holds the exact test output; failed vitest cases are annotated on the pull request.
- The `coverage` job writes the critical-module table to the **job summary** and uploads `lcov.info` and the summary JSON as the `coverage` artifact.
- The test register (`docs/testing/test-register.md`) records the ids of the cases; a run's report states the commit, the environment and the exact counts (`docs/testing/strategy.md` section 6).

## 3. The coverage gate

`infrastructure/scripts/coverage-gates.json` lists the critical modules with a minimum share of lines (decision X: 80%). `coverage-report.mjs` fails a module below its minimum, **and a gate that matches no file** (a gate that measures nothing never passes). The job **enforces** the gates (`--enforce`). First measured numbers (2026-12-06, unit tests only): validation 96%, authentication and security 92.1%, alert engine 92.2%, agent queue 98% (all at or above 80%), and **ingestion 53.4%**, below the target: its floor is set to 50% with the reason in the file (the routes and repositories are covered mainly by the integration and pgTAP tests, which this number does not include), and the gap is recorded in the register. A floor only goes up.

## 4. Scanning policy

- **Fail on high or critical.** Dependencies (`audit`, dependency review), images (Trivy, fixed vulnerabilities only, high and critical), code (CodeQL, reviewed under Security).
- **Exceptions** need an entry in `security-exceptions.json` (id, a reason of at least a sentence, expiry within 90 days) and the id in `.trivyignore`; `security-exceptions` fails when one expires or when an id is ignored without an entry.
- **Secrets:** the repository scan (`lint`) runs on every push; GitHub push protection and secret scanning are an owner action (`repository-settings.md`).
- Third-party actions are pinned to a full commit SHA with the version in a comment (Trivy); GitHub's own actions use a major tag.
- Workflow permissions are `contents: read`; only `codeql` adds `security-events: write`.

## 5. Not covered

- The coverage gate for the API's ingestion and authentication code measures the **unit** tests; the integration tests (which need a database) are not in the number yet.
- CodeQL and dependency review are first exercised by the pull request that adds them.
- No scan of Windows archives beyond the checksum, manifest and content checks of `agent-package`.
