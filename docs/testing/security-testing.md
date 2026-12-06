# System security testing and review (E11-9, SMD-149)

Decision X: an internal review per the security-review skill, the E6-13 attack suite, automated scans, and an OWASP ZAP baseline scan. **No external penetration test** unless the owner asks. Only systems the team administers are tested; the target is always the local test stack, never production.

## 1. What already guards the system (and runs on every pull request)

| Control                                                                                                                                         | Evidence                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Attack suite T1 to T11 (tokens, forged ids, IP claims, brute force and floods, role bypass on every route, hostile input, no secret in any log) | `apps/api/src/security/attacks.integration.test.ts`, `rate-limit.test.ts` (CI job `database`)                            |
| Database privileges: the API and worker roles can only call named functions, no credential columns for the worker, RLS                          | `supabase/tests/database/api_role.test.sql`, `worker_role.test.sql`, `rls.test.sql`, `agents.test.sql`, `audit.test.sql` |
| No service-role key outside `apps/api`; no secret-looking value in source                                                                       | `infrastructure/scripts/check-service-role-key.mjs`, `check-secrets.mjs` (job `lint`)                                    |
| No server-only code or secret in the browser bundle                                                                                             | `infrastructure/scripts/check-browser-bundle.mjs` (job `build`)                                                          |
| Web headers and CSP (report-only first)                                                                                                         | `apps/web/src/security/csp.test.ts`, the `images` job (headers on the running web image)                                 |
| Containers: non-root, read-only root, no capabilities, only the proxy publishes ports, secrets as files                                         | `check-compose.mjs`, jobs `images`, `docker-agent`, `smoke`                                                              |
| Agent archive integrity and content scan                                                                                                        | `infrastructure/packaging/package-agent.mjs` (checksums, manifest, no env or key files), job `agent-package`             |
| Dependency audit                                                                                                                                | job `audit`                                                                                                              |

## 2. The review of the whole system

Walk each line and write the evidence or the finding. A line without evidence is a finding.

| #   | Requirement (source)                                                                                                         | How to verify                                                                                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The agent never talks to Supabase; the browser never talks to an agent (`CLAUDE.md` 3)                                       | Search the agent for the Supabase URL and client library (none); the web bundle for agent addresses; the compose network has no path from the agent to the database |
| 2   | No service-role credential in the browser, the agent or any image (`CLAUDE.md` 3)                                            | `check:service-role`; inspect the three images' environment and files (`docker image inspect`, `docker run ... env`); the `images` job checks the variables         |
| 3   | The machine key is the IP; no hidden `machine_id` (`CLAUDE.md` 4)                                                            | Schema review of `docs/database/data-dictionary.md`; `identity.test.sql`; the API routes use `{ip}`                                                                 |
| 4   | One active agent per IP; a second claim is refused and audited (`CLAUDE.md` 4, 5)                                            | `claim_agent_ip.test.sql`, attack T3; with the simulator: enroll a second agent for a held address, expect 409 and an audit row                                     |
| 5   | Tokens and credentials are 256-bit random, stored as SHA-256 only, compared in constant time, shown once                     | `enrollment_token_functions.test.sql`, attack T9 (a database copy is useless); read the compare code for `timingSafeEqual`                                          |
| 6   | The enrollment token is never a command-line value and never logged (`CLAUDE.md` 5)                                          | Install scripts take a token file; grep the logs of a full stack run for `smdt_` and `smdc_` (none); attack T10                                                     |
| 7   | Credentials on the host: 0600, systemd credentials, Docker secret or DPAPI; the agent refuses to start rather than fall back | `docs/agent/credentials-and-enrollment.md`; on each real host check the credential file mode or DPAPI blob and the refusal when it is made readable                 |
| 8   | Revoked credentials are refused at once (`CLAUDE.md` 5)                                                                      | Attack T5; manual in `failure-and-recovery.md`                                                                                                                      |
| 9   | Dashboard roles are enforced server-side on every route, deny by default (`CLAUDE.md` 10)                                    | Attack T11 (every route, wrong role, no session, an agent credential)                                                                                               |
| 10  | The API reaches the database with a least-privilege role and writes only through functions (`CLAUDE.md` 10)                  | `api_role.test.sql` (expected function list); `db-mutation-check.mjs`                                                                                               |
| 11  | HTTPS everywhere agents and users connect; HSTS; no plain-HTTP fallback (`CLAUDE.md` 8)                                      | `curl -I` on the proxy (HSTS present); an agent pointed at `http://` refuses; an untrusted certificate is refused                                                   |
| 12  | The production safety checks refuse development passwords, a loopback database and plain HTTP                                | `apps/api` env tests; start the images in production mode with each bad value and read the refusal (the `images` job does it for a missing value)                   |
| 13  | No process command lines, environment or user content are collected (`CLAUDE.md` 8)                                          | Read the collectors' output on a real host: only name, pid, cpu, memory; the payload schemas have no such field                                                     |
| 14  | No remote control or command execution exists (`CLAUDE.md` 8)                                                                | Review the route table: no route executes or signals anything; the agent has no listener; the Docker agent has no `pid: host` and no socket                         |
| 15  | Least privilege of every container and service account (`CLAUDE.md` 8)                                                       | `check-compose.mjs`; `systemd-analyze security` (exposure 2.0 in CI); Windows service runs as `NT SERVICE\SmdAgent`, not LocalSystem                                |
| 16  | Logs and errors never contain a secret, a connection string or a stack trace for a client                                    | Attack T10; the `db-down` scenario (`failure-and-recovery.md`): read every response and log                                                                         |
| 17  | Rate limits stop floods without locking out a normal agent                                                                   | Attack T6; the simulator at 100 agents runs without a 429 on the agent routes                                                                                       |
| 18  | Retention and audit: the audit log is append-only and the retention jobs run                                                 | `audit.test.sql`, `retention.test.sql`; check after a soak                                                                                                          |

## 3. Automated scans on the full stack

1. **The attack suite** again, against the stack that will be released: it runs in CI against the API and the database; run it locally against the full stack by pointing it at the test database (`pnpm --filter @smd/api test:integration`) and record the exact result.
2. **OWASP ZAP baseline** (passive; no attack traffic) against the test stack's web and API addresses:

```sh
docker run --rm -v "$PWD:/zap/wrk:rw" ghcr.io/zaproxy/zaproxy:stable zap-baseline.py -t https://<test-host>/ -r zap-web.html -J zap-web.json
docker run --rm -v "$PWD:/zap/wrk:rw" ghcr.io/zaproxy/zaproxy:stable zap-baseline.py -t https://<test-host>/api/v1/health -r zap-api.html -J zap-api.json
```

Triage every alert: fix, or write down why it is accepted. The scanner is an image run on demand: no repository dependency. 3. **Dependency and image scans:** `pnpm audit` (job `audit`) now; the Trivy image scan and the SBOM arrive with E12-3 and E12-4 and are re-read in the final run. 4. **Secret scans** over the full history before release: `check-secrets.mjs` covers the tree; run a history scan once (a tool is a new dependency: ask first, or use `git log -p` with the same patterns).

## 4. Findings

Every finding becomes a Bug issue with the severity of the strategy page (a security hole or exposed credential is S1) linked to its story, the evidence and the commit. The stage exits only with no open S1 or S2 and every accepted risk written in the register.

## 5. Gaps (stated)

- Nothing in this page has been run against the full stack yet; the table is filled in during the consolidated phase.
- The history secret scan needs a tool decision (a new dependency).
- ZAP baseline is passive; it does not authenticate. An authenticated scan of the dashboard is out of scope unless asked.
