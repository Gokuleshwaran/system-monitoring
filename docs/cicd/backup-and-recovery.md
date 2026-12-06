# Backup and recovery (E12-12)

Decision Y. Working targets: **RPO 24 hours, RTO 4 hours** (proposed in the epic; business input still welcome, and the owner may tighten them). Stated limits: what can be restored depends on the Supabase plan.

## 1. What is backed up

| Data                                                    | How                                                                                                                                                                                                                | Owner of the check |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| The database (metrics, machines, agents, alerts, audit) | Supabase **managed backups**. Whether **point-in-time recovery** is available depends on the plan: **owner action: confirm the plan and the backup retention in the project's settings** and write it in section 4 | Owner              |
| An extra logical copy before a production migration     | `pg_dump` of the schema `app` through the pooler with the owner credential, stored encrypted off the host (never in the repository)                                                                                | Operator           |
| The Compose host's configuration                        | `.env` (no secrets in it), `infrastructure/compose` is in the repository; the three **secret files** and `state/proxy-data` are copied to an encrypted store by the operator                                       | Operator           |
| Agent queues                                            | **Not backed up**: they are buffers; an agent that loses its queue records a gap                                                                                                                                   | n/a                |
| Agent credentials on hosts                              | Not backed up; loss means revoke and re-enroll (`CLAUDE.md` section 5)                                                                                                                                             | n/a                |
| Source code and releases                                | The Git repository and the release assets                                                                                                                                                                          | GitHub             |

## 2. Restore procedure (database)

1. Decide the restore point (time) and write the reason; stop the writers: `docker compose stop api worker` (agents keep their queues and resend later).
2. Restore into a **fresh Supabase project** first (never over production in the first attempt): from the dashboard backup list or point in time. Note the new project's pooler address.
3. Check the restored data: row counts of `app.machines`, the latest `sampled_at` per table, `select count(*) from app.agents where status='active'`.
4. Apply any migrations newer than the restore point (`migrations-pipeline.md`); recreate the least-privilege roles' passwords (`smd_api`, `smd_worker`: a generated value per environment, set by an administrator, never the development one).
5. Point the stack at it: update the Docker secret files `database_url` and `worker_database_url` and `SUPABASE_URL`/keys in `.env` if the project changed; `docker compose up -d --wait api worker`.
6. Run the smoke test and the checklist. Agents resend their queues; samples that arrived twice are absorbed (the key is machine and sample time).
7. Record the data loss window (from the restore point to the incident), the times, and the verdict.

## 3. The restore drill (before release 1 and quarterly)

1. Take a backup (or use the latest managed one). 2. Restore it into a fresh test project. 3. Run steps 3 to 6 above against a **test** stack. 4. Measure the elapsed time from "decision" to "smoke test passes" and the age of the newest restored sample. Pass: recovery within the RTO (4 h), newest data within the RPO (24 h), every check green. Record the drill below.

| Date | Restored from | Elapsed | Newest data age | Result |
| ---- | ------------- | ------- | --------------- | ------ |

## 4. Plan facts to confirm (owner)

| Fact                                          | Value (fill in) |
| --------------------------------------------- | --------------- |
| Supabase plan of the production project       |                 |
| Backups retained for (days)                   |                 |
| Point-in-time recovery available              |                 |
| Off-host store for secret files and `pg_dump` |                 |

## 5. Not verified

No restore has been tried: there is no production project and no drill record. The RPO and RTO are targets, not measured results; if the plan has no point-in-time recovery, a 24-hour RPO holds only with the daily managed backup, and a faster target needs the plan or the extra `pg_dump`.
