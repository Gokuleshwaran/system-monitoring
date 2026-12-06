# Operations: monitoring, logging and maintenance (E12-11)

Decision Y. How an operator watches and looks after the stack. No secret appears in any command below.

## 1. Watching the platform

| What             | How                                                                                                                                                              | Healthy                                                              |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Services         | `docker compose ps` (every service `healthy`)                                                                                                                    | All healthy                                                          |
| API              | `curl -sS https://<domain>/api/v1/health` (alive) and `/api/v1/ready` (the database answers)                                                                     | 200 and `{"status":"ready"}`                                         |
| Worker           | `docker compose logs --since 5m worker`                                                                                                                          | `Evaluation cycle finished` every 15 s; no `Evaluation cycle failed` |
| The host itself  | Install our own agent on the Compose host: it appears in the dashboard with CPU, memory, disk and the offline alert, so the platform is monitored by the product | Online, no open critical alert                                       |
| From outside     | An **external uptime check** on `https://<domain>/api/v1/ready` every minute, alerting by e-mail or chat (**owner action: choose the service**)                  | Up                                                                   |
| Certificates     | Public mode renews by itself; `docker compose logs proxy` for renewal errors; private mode: calendar the certificate end date                                    | More than 14 days left                                               |
| Disk of the host | `df -h`, and `du -sh state/*`; the Docker log rotation caps each service at 5 files of 10 MB                                                                     | Under 80% used                                                       |

## 2. Logs

- Services write structured JSON to stdout; Docker keeps 5 files of 10 MB per service (`json-file`). Read with `docker compose logs [-f] [--since 1h] <service>`.
- Every API line has a request id; a client error body carries the same id (RFC 9457), so a report can be traced.
- Logs never hold secrets, tokens, connection strings or process command lines (tested by the attack suite, `docs/testing/security-testing.md`). If one is found, treat it as S1.
- The agent logs to journald (Linux), to files and the Windows Event Log (Windows) or to the container log (Docker).

## 3. Routine maintenance

| Task                               | How often                                    | How                                                                                                                                                          |
| ---------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Database retention and partitions  | Daily (automatic)                            | `pg_cron` jobs in the database; check `select * from app.maintenance_log order by 1 desc limit 20` for `ok` entries; a failed job is retried at the next run |
| Update the base images             | Monthly, and on any high or critical finding | Refresh the pinned digests (`docs/packaging/build-and-images.md`), release, remove the matching entries from `security-exceptions.json`                      |
| Dependency updates                 | Weekly review                                | Dependabot pull requests (enable Dependabot, `repository-settings.md`); merge through the normal checks                                                      |
| Rotate secrets                     | Yearly and on suspicion                      | `environments-and-secrets.md`; credentials of agents by the admin (rotate on request, revoke and re-enroll)                                                  |
| Back up and test a restore         | See `backup-and-recovery.md`                 | Quarterly drill                                                                                                                                              |
| Review users and roles, audit log  | Quarterly                                    | The audit view (admins); remove users who left                                                                                                               |
| Revoke stale agents and old tokens | Quarterly                                    | The agents list (admin): revoke agents of retired machines                                                                                                   |

## 4. Incident response (short)

1. Detect: an alert on the platform's own agent, the uptime check, a user report.
2. Contain: for a suspected credential leak rotate it at once (`environments-and-secrets.md`; agent credentials: revoke); for a bad release roll back (`rollback.md`).
3. Diagnose with the request id and the logs; do not paste secrets into tickets.
4. Fix forward, record cause, impact and timeline; open a Bug with its severity.

## 5. Change log

Record each deployment here by hand (date, version, migrations applied, who, result). It starts empty; the first row is the first deployment.

| Date | Version | Migrations | By  | Result |
| ---- | ------- | ---------- | --- | ------ |

## 6. Not verified

Nothing here has run against a real deployment. The uptime service and Dependabot are owner actions that do not exist yet.
