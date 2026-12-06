# Troubleshooting

Organized by what you see. Each entry says the cause and the fix; deeper notes are linked. The table of install and stack failures first found while building the packaging is in [packaging/deployment-checklist.md](../packaging/deployment-checklist.md) section 2; the most common ones are repeated here. Never paste a token, credential, connection string or key into a ticket.

## 1. An agent does not appear in the dashboard

| Symptom                                                                      | Cause and fix                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Enrollment says the token is used, expired or revoked                        | A token works once and expires. Ask an administrator for a new one                                                                                                                                                 |
| Enrollment says the IP is not allowed (`ip_not_allowed`)                     | The machine's IP is outside the network the token is bound to. Issue a token for the right network                                                                                                                 |
| Enrollment says the IP is already claimed (`ip_already_claimed`)             | Another active agent holds this IP. If the machine was reinstalled, an administrator revokes the old agent first, then issues a new token                                                                          |
| Enrollment is refused after several tries (`rate_limited`)                   | Five failed attempts on one token block it for ten minutes; ten enrollments a minute per source are allowed. Wait for the time in `Retry-After`                                                                    |
| Certificate error                                                            | The agent does not trust the server's certificate. With a private authority set `AGENT_CA_FILE` to its root certificate; with a public name check the clock and DNS                                                |
| The agent says it is not enrolled, or `credential_revoked`                   | Its credential is missing or was revoked. An administrator issues a new token; run the enroll step again (`--replace` replaces a stored credential)                                                                |
| The machine appears under an unexpected IP                                   | The agent reports the default-route interface's IPv4. For a different interface an administrator sets the interface override; a new IP is a new machine, by design                                                 |
| The Docker agent exits with "would report the container instead of the host" | The message lists what is missing: mount the host's `/proc` read-only and set `AGENT_HOST_PROC`; use `network_mode: host`; list only host mounts in `AGENT_DISK_PATHS` ([guides/agent-docker.md](agent-docker.md)) |

## 2. An agent is installed but the numbers are wrong or missing

| Symptom                                                    | Cause and fix                                                                                                                                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GPU shows unavailable                                      | No NVIDIA GPU or driver (normal), or the account cannot read it. `diagnostics` says `unsupported` or `permission_denied`. Only NVIDIA is supported                    |
| Windows collectors show permission errors                  | The service account must be in **Performance Monitor Users** (the installer adds it). Run `diagnostics` as the service account to see each collector's status         |
| Intermittent Windows collector errors at start             | The PowerShell helper is slow to start on a busy machine; since the start-up grace (SMD-175) the first call has 30 s. If it persists, report the `diagnostics` output |
| Disk usage missing in the Docker agent                     | `AGENT_DISK_PATHS` is not set. List one empty host directory per file system                                                                                          |
| A gap in a chart                                           | No data arrived: the agent was off or offline, or the metric was unavailable. Unavailable is never drawn as zero. A queue overflow records a counted gap              |
| Samples rejected as `sample_in_future` or `sample_too_old` | The machine's clock is more than five minutes ahead (or the data is older than 30 days). Fix the clock (time sync); the agent warns from 60 s of skew                 |
| High agent CPU                                             | Check `diagnostics`, the intervals and the number of processes; report the OS, version and counts. The overhead budget is under 2% of one core                        |

## 3. An alert

| Symptom                                   | Cause and fix                                                                                                                                                                                          |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An offline alert for a machine that is up | No heartbeat arrived for 45 s: network, server or the agent. It clears after two healthy cycles. Check the agent log and the server's `/api/v1/ready`                                                  |
| No alert although the data is high        | Alerts need a **sustained** breach (for example five minutes). On the server check the worker log for `Evaluation cycle failed` and for `not_leader` on a second instance: exactly one worker must run |
| An alert cannot be acknowledged           | Only administrators can acknowledge. A viewer sees the alert read-only                                                                                                                                 |

## 4. The server stack

| Symptom                                                           | Cause and fix                                                                                                                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `docker compose up --wait` times out                              | `docker compose ps` and `docker compose logs <service>` name the service. Usual causes below                                                                 |
| A service exits with `DATABASE_URL_FILE: the file cannot be read` | The secret file is not readable by uid 65532: `sudo chown 65532:65532 secrets/* && sudo chmod 0400 secrets/*`                                                |
| The API or worker exits with "uses the development password"      | The connection string holds the repository's development password. Set the real password in the secret file                                                  |
| "a loopback database is not allowed in production"                | `DATABASE_URL` points at `127.0.0.1`. Use the hosted pooler address                                                                                          |
| The proxy restarts with "permission denied" under `/data`         | `state/proxy-data` and `state/proxy-config` must be owned by uid 65532                                                                                       |
| The proxy cannot get a certificate (public mode)                  | The domain does not point at this host, or ports 80 and 443 are blocked. Check DNS and the firewall; `docker compose logs proxy`                             |
| The dashboard is blank or the console shows a CSP error           | Check `NEXT_PUBLIC_API_BASE_URL` and the Supabase URL are the real origins. While `CSP_MODE=report-only` nothing is blocked                                  |
| `/api/v1/ready` answers 503                                       | The database does not answer: check the pooler address, the role passwords and that the project is not paused. The worker `/healthz` is 503 too in that case |
| A user signs in but sees nothing                                  | No row in `app.profiles` gives them a role: add one ([guides/server-deployment.md](server-deployment.md) section 5), or `disabled_at` is set                 |

## 5. Install and upgrade

| Symptom                                              | Cause and fix                                                                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| The checksum differs                                 | The download is damaged. Download again and compare; install nothing                                                                  |
| A manifest check fails during install                | The archive was changed. Download again. Nothing was installed                                                                        |
| `Permission denied` on `install.sh`                  | The archive was repacked and lost the executable bit: `chmod +x install/*.sh`                                                         |
| Windows blocks the script                            | The script is unsigned: run it with `powershell -ExecutionPolicy Bypass -File ...` or `Unblock-File`                                  |
| systemd: `status=226/NAMESPACE`, `218/CAPABILITIES`  | A sandbox line is not supported by this systemd. Report it; do not weaken the unit without recording why                              |
| `QueueSchemaTooNewError` after a rollback            | The queue was written by a newer agent: upgrade again, or move the queue directory aside (its unsent data is lost; a gap is recorded) |
| A migration fails or the API errors after an upgrade | Stop. Follow `docs/cicd/rollback.md`: previous image tag; migrations are forward-fixed, never reversed                                |

## 6. Still stuck

Collect, without secrets: the version, the OS, the exact message, the time, the request id from the error (every API error carries one) and the output of `diagnostics` for an agent. Open a Bug (severity as in `docs/testing/strategy.md`).
