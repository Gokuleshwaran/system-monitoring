# Deployment verification checklist and troubleshooting (E10-13)

A short list to confirm a deployment after an install or an upgrade, and the failures met while building E10 with what to do about them. The full documentation set is finalized in E12. **This page has not yet been reviewed by someone who did not write it**; that review is part of the story and is still to be done.

## 1. Checklist

### Server stack

- [ ] `docker compose --env-file .env up -d --wait` returns without a timeout; `docker compose ps` shows every service `healthy`.
- [ ] Only the proxy publishes ports: `docker compose ps --format '{{.Name}} {{.Ports}}'` (80 and 443 on the proxy, nothing on the others). `node infrastructure/scripts/check-compose.mjs` passes.
- [ ] TLS is valid: `curl -sSI https://<SMD_DOMAIN>/api/v1/health` answers `200` with a `Strict-Transport-Security` header; in private mode the root certificate is trusted by the machine that checks.
- [ ] The dashboard loads and the browser console shows no Content-Security-Policy violation reports (then set `CSP_MODE=enforce`).
- [ ] `curl -sS https://<SMD_DOMAIN>/api/v1/ready` answers `{"status":"ready"}` (the database answers).
- [ ] The worker is evaluating: its log shows `Evaluation cycle finished` every 15 seconds and `docker compose exec` of its health check succeeds (`docker compose ps` says healthy).
- [ ] The smoke test passes against the stack (`node infrastructure/scripts/smoke-test.mjs`, see `compose-stack.md`).

### Each agent

- [ ] The archive's checksum matched (`sha256sum -c SHA256SUMS.<os>-<arch>`) before extracting.
- [ ] The service is running: Linux `systemctl is-active smd-agent`; Windows `Get-Service SmdAgent` (account `NT SERVICE\SmdAgent`); Docker `docker compose ps`.
- [ ] `agent diagnostics` (run as the service user) lists every collector `ok` (the GPU `unsupported` on a host without NVIDIA) and a `host_identity` that is the host's, not a container's.
- [ ] The machine appears in the dashboard inventory under its real IP and its status becomes online within a minute.
- [ ] Latest metrics update every few seconds; the history page shows points.
- [ ] After a deliberate stop of the agent for more than 45 seconds the **offline** alert opens; after it starts again, it clears after two healthy cycles.

### Data and alerts

- [ ] A test condition (a CPU burn of more than five minutes above the threshold, or a lowered threshold through S5) opens an alert with a recommendation naming the top processes.
- [ ] The alert can be acknowledged by an admin and not by a viewer.

## 2. Troubleshooting

| Symptom                                                                               | Cause and fix                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The Docker agent exits at start with "would report the container instead of the host" | The message lists what is missing. Mount the host's `/proc` read-only and set `AGENT_HOST_PROC`; use `network_mode: host`; list only the host mounts you made in `AGENT_DISK_PATHS` (`docker-agent.md`).     |
| "is not on the host network namespace"                                                | The container is on a bridge network. It would register the bridge address (`172.x`) and break the IP identity. Use `network_mode: host`.                                                                    |
| The API container exits with "a loopback database is not allowed in production"       | `DATABASE_URL` points at `127.0.0.1` or `localhost`. Use the pooler address; the development database is only for the smoke test profile.                                                                    |
| The API or worker exits with "uses the development password"                          | The connection string holds the repository's development password. Set the real one in the secret file.                                                                                                      |
| A service exits with `DATABASE_URL_FILE: the file cannot be read`                     | The Docker secret file is not readable by uid 65532: `sudo chown 65532:65532 secrets/* && sudo chmod 0400 secrets/*`.                                                                                        |
| The proxy restarts and logs "permission denied" under `/data`                         | `state/proxy-data` and `state/proxy-config` must be owned by 65532 (`state/README.md`).                                                                                                                      |
| The proxy cannot get a certificate (public mode)                                      | The domain does not point at this host or ports 80 and 443 are blocked. Check DNS and the firewall; `docker compose logs proxy`.                                                                             |
| Agents refuse the server's certificate (private mode)                                 | The agent does not trust the authority: set `AGENT_CA_FILE` to the root certificate (`Caddyfile.private`).                                                                                                   |
| The dashboard shows a blank page or a console CSP error                               | Check `NEXT_PUBLIC_API_BASE_URL` and the Supabase URL are the real origins; while `CSP_MODE=report-only` nothing is blocked.                                                                                 |
| An invalid dashboard setting fails at the first request, not at build                 | The public settings are read when the container starts, not baked into the image; fix `.env` and restart the web service.                                                                                    |
| Linux install: `Permission denied` on `install.sh`                                    | The archive was repacked and lost the executable bit; extract the original archive, or `chmod +x install/*.sh`.                                                                                              |
| A manifest check fails during install ("changed" or "unlisted")                       | The archive is damaged or was edited. Download it again and compare the checksum. Nothing was installed.                                                                                                     |
| `tar` on Windows treats `C:\...` as a remote host                                     | Git for Windows ships GNU tar; the packaging script passes `--force-local`. Run the build in CI or Linux for releases.                                                                                       |
| Windows: the install script is blocked                                                | The script is unsigned (decision W). Run it with `powershell -ExecutionPolicy Bypass -File ...` or `Unblock-File`.                                                                                           |
| Windows: `install-service.ps1` says to run elevated                                   | Only the service installation needs administrator rights.                                                                                                                                                    |
| Windows: enrollment failed and no service was installed                               | The log tail is printed; typical causes are a used or expired token, an address outside the token's network, or an untrusted server certificate. Fix, then run `install-service.ps1 -EnrollTokenFile` again. |
| Windows: collectors report permission errors as the service account                   | The account must be in "Performance Monitor Users" (the script adds it); if counters still fail, the fallback of decision W is a dedicated local account.                                                    |
| systemd: `status=226/NAMESPACE`, `218/CAPABILITIES` or `Failed at step`               | A sandbox line is not supported by this systemd. Report it; do not weaken the unit without recording why.                                                                                                    |
| systemd: the service starts but process lists are empty                               | `ProtectProc=invisible` or `ProcSubset=pid` was added; they must not be set (`native-services.md`).                                                                                                          |
| `QueueSchemaTooNewError` after a rollback                                             | The queue was written by a newer agent (`upgrade-and-rollback.md`): upgrade again, or move the queue directory aside.                                                                                        |
| Alerts do not appear although the data is high                                        | The worker holds the evaluation lease: check its log for `not_leader` on a second instance and for `Evaluation cycle failed`; one worker must run.                                                           |

## 3. Link target for E12

The final documentation set (operator guide, install guides, runbook) links here for the checklist and the troubleshooting table.
