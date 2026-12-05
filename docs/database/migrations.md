# Supabase environments and migration workflow

Schema changes are made only through versioned SQL migrations in `supabase/migrations/`, applied with the Supabase CLI. Nobody edits a dev or prod schema by hand (Jira SMD-10, decision K).

The CLI is a pinned devDependency (`supabase@3.4.0`). Run it with `pnpm exec supabase ...` from the repository root. The local config is `supabase/config.jsonc` (Postgres major version 17, which must match the cloud projects).

## Environments

| Environment | What it is                                                                                     | Who changes its schema                                   |
| ----------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| local       | Docker-based stack started by the CLI                                                          | You, with `supabase db reset` and new migration files    |
| dev         | Supabase cloud project `System-monitoring-dashboard` (ref `fcyemcgmzdmkfrcdrhrg`, Postgres 17) | The release pipeline or an admin, via `supabase db push` |
| prod        | Not created yet                                                                                | Only the gated release step, after dev is verified       |

The service-role key (`SUPABASE_SERVICE_ROLE_KEY`) is used by **no** runtime since the E7-1 decision: the API connects as the least-privilege role `smd_api` (see `docs/api/backend-design.md`). The key never appears in a committed file, in `apps/web`, in `apps/agent` or in `apps/api` (ESLint and `pnpm check:service-role` block it).

## Migration naming convention

- Create files with the CLI so the timestamp is correct: `pnpm exec supabase migration new <name>`.
- Resulting name: `YYYYMMDDHHMMSS_<name>.sql` (UTC timestamp), with `<name>` in lowercase `snake_case`.
- One concern per migration, for example `create_machines`, `add_metric_samples_fast`.
- Start each file with a comment that names the Jira key (for example `-- SMD-12 (E2-3): machine registry`).
- **Wrap every migration in `begin;` ... `commit;`**, so a failure leaves no partial schema. In a local test with CLI 3.4.0, a migration that failed with a syntax error or a runtime error left no table behind and no recorded version, with or without the wrapper (the CLI rolled it back itself, and `supabase db reset` exited 1). Keep the wrapper anyway: it also protects the file if it is ever applied another way (SQL editor, `psql`).
- **Never edit a migration that has been applied** anywhere other than your own local database. Fix forward with a new migration. There are no down migrations: rollback means a previous image tag plus a forward-fix migration.
- Identity rules for every migration: no `machine_id` column, every machine-scoped table references `machines(ip_address)`, and no `ON UPDATE CASCADE`.

## Local workflow

1. Start Docker Desktop.
2. Start the local stack. Add `-x` to skip services you don't need. The database alone is enough for migration work:

   ```bash
   pnpm exec supabase start -x gotrue,realtime,storage-api,imgproxy,kong,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor
   ```

   This database-only stack is enough for every migration and for the whole test suite: `auth.users`, the `anon`, `authenticated` and `service_role` roles and `pg_cron` are all present without the Auth, API or Studio containers (the CI job uses it). Start the full stack (`pnpm exec supabase start`) only when you need those services themselves.

3. Create a migration: `pnpm exec supabase migration new <name>`, then write the SQL.
4. Rebuild from scratch and run the seed: `pnpm exec supabase db reset`. This applies every migration in order, then `supabase/seed.sql`. It must exit 0 before you open a pull request.
5. Run the database tests: `pnpm exec supabase test db`. These are pgTAP files in `supabase/tests/database/`. Each file runs in a transaction that is rolled back. Add or update a test file with every schema change.
6. Stop the stack: `pnpm exec supabase stop`.

`supabase/seed.sql` runs only on a local `db reset`. `supabase db push` does not run it unless `--include-seed` is passed, which you must never do against dev or prod.

## Release flow (dev, then prod)

These commands touch cloud projects, so only the release pipeline or a repository admin runs them. They need a Supabase login (or access token) and the database password of the target project.

**`db push` targets your local database unless you pass `--remote`.** Always name the target project explicitly with `--remote=<ref>`; that makes the target obvious in every command instead of relying on a cached link. The CLI caches the last project it used in the git-ignored `supabase/.temp/linked-project.json` (on the machine that ran the 2026-12-03 dev apply it points at dev); a bare `--remote` means "the linked project", so check that file or use `--remote=<ref>`. `supabase projects list` shows the references. Do not confuse projects: an organization can hold projects for other applications.

1. Authenticate once, **in a normal interactive terminal** (the browser login and the database password prompt do not work in non-interactive shells such as the Claude Code `!` prompt): `pnpm exec supabase login`. In CI use `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD` from the environment's secrets. Never put the token or the password in a command line that is logged or committed.
2. Enable `pg_cron` on the target project (Dashboard, Database, Extensions), see "Extension availability" below.
3. Preview what would change: `pnpm exec supabase db push --remote=<ref> --dry-run`. Check that the list is exactly the pending migrations.
4. Apply to **dev** first: `pnpm exec supabase db push --remote=<ref>`, then run the verification queries below. Never pass `--include-seed`.
5. Apply the same migrations to **prod** only through the gated release step.
6. Confirm both environments show the same applied versions: `pnpm exec supabase migration list --remote=<ref>` once for dev and once for prod, or query `supabase_migrations.schema_migrations` in each.

**Never run `supabase db reset --remote`.** It wipes a remote database.

### Verification queries after a push

Run these in the SQL editor of the target project. The expected values are for the current set of 12 migrations.

```sql
-- all migrations applied: 12, ending at 20261203165348
select count(*) as applied, min(version), max(version) from supabase_migrations.schema_migrations;
-- application tables: 22
select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'app' and c.relkind in ('r','p') and not c.relispartition;
-- every table has row level security: 0 rows
select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
 where n.nspname = 'app' and c.relkind in ('r','p') and not c.relrowsecurity;
-- the 8 maintenance schedules: 8 rows, all active
select jobname, schedule, active from cron.job where jobname like 'smd-%' order by jobname;
-- run one job by hand and read the log: status ok
select app.run_maintenance_job('rollup_hourly');
select job, status, error from app.maintenance_log order by id desc limit 3;
-- partitions exist: 20 or more
select count(*) from pg_inherits i join pg_class c on c.oid = i.inhrelid
 where c.relnamespace = 'app'::regnamespace and c.relname ~ '_p[0-9]{8}$';
```

Also check in the Dashboard (Settings, API) that `app` is **not** in the exposed schemas: the design relies on PostgREST not exposing it.

### Apply record

| Date       | Environment | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026-12-03 | dev         | `db push --remote=fcyemcgmzdmkfrcdrhrg`: all 11 migrations applied (`20261201073458` to `20261203044141`). Verification queries above passed: 22 tables, no table without row level security, 7 active `pg_cron` jobs, a manual job run logged `ok`, partitions created.                                                                                                                                                                                                                         |
| 2026-12-03 | dev         | `db push --remote=fcyemcgmzdmkfrcdrhrg`: 1 migration applied (`20261203165348_add_purge_closed_alerts`, SMD-172), after a dry run that listed exactly that one. Verified: 12 migrations applied, 8 active `pg_cron` jobs including `smd-purge-closed-alerts` (`50 0 * * *`), `closed_alert_days` = 45, a manual `purge_closed_alerts` run logged `ok` with 0 rows. The log also held an `ok` run of `purge_ingest_batches` that nobody started by hand, so scheduled `pg_cron` runs fire on dev. |

## Environment variables and secrets

| Variable                    | Where it is used                     | Secret  | Notes                                                                              |
| --------------------------- | ------------------------------------ | ------- | ---------------------------------------------------------------------------------- |
| `SUPABASE_URL`              | `apps/api` runtime                   | no      | Project URL. See the README environment table.                                     |
| `SUPABASE_SERVICE_ROLE_KEY` | nothing                              | no      | Not used by the API since E7-3. Never in a committed file or an app.               |
| `SUPABASE_ACCESS_TOKEN`     | CLI `login` and `link`, release step | **yes** | Personal or CI token. Store in GitHub Environments, never in the repository.       |
| `SUPABASE_DB_PASSWORD`      | `db push --password` in the pipeline | **yes** | Per environment, in GitHub Environments.                                           |
| Project reference           | `supabase link --project-ref`        | no      | One per environment (dev, prod). Keep it with the pipeline settings.               |
| `DATABASE_URL`              | `apps/api` runtime (decided E7-1)    | **yes** | Pooler connection as the `smd_api` role. Replaces the service-role key in the API. |

The local stack prints its own URLs and demo keys with `supabase status`. Do not copy them into committed files.

### The API's database role (`smd_api`, E7-3)

The migration `create_api_role` creates the login role `smd_api` **without a password**. It can read what the dashboard and authentication need and write nothing directly (writes go through `security definer` functions that later stories grant one by one).

- **Local and CI:** `supabase/seed.sql` sets the known development password `smd_api_dev_only` on `db reset` (the seed never runs on dev or prod). Connection string: `postgresql://smd_api:smd_api_dev_only@127.0.0.1:54322/postgres`. The API integration tests use it: `DATABASE_URL=... pnpm --filter @smd/api test:integration`.
- **Dev and prod:** an administrator sets a generated password once per environment, outside the repository: `alter role smd_api password '<generated>';` (SQL editor or `psql` as the project owner), and puts the pooler connection string in the host's secrets as `DATABASE_URL`. With the Supabase pooler the user is `smd_api.<project-ref>`. TLS verification is always on; the pooler's CA can be given with `DATABASE_CA_FILE`.
- **Rotation:** run `alter role smd_api password '<new>'` and update the secret; restart the API.

## Extension availability (pg_cron)

Retention (E2-11) uses `pg_cron`, and the retention migration runs `create extension if not exists pg_cron with schema pg_catalog`. Enabled and verified on dev on 2026-12-03 (the maintenance jobs are scheduled and a manual run succeeded); check prod before its first release. Check availability on each database with:

```sql
select name, default_version, installed_version
from pg_available_extensions
where name in ('pg_cron', 'pg_partman');
```

Run it on the local database and, in the Supabase SQL editor, on the dev and prod projects.

## Database tests, CI and the regression check

- The suite is pgTAP, in `supabase/tests/database/*.test.sql`, one file per area (machines, agents, metrics, processes, config, alerts, audit, rls, retention, indexes, identity). Run it with `pnpm db:test` (`supabase test db`) against the local database. Each file runs in a transaction that is rolled back, and it must not depend on the seed data.
- CI runs it in the `database` job of `.github/workflows/ci.yml`: start the database-only stack, `supabase db reset` (every migration and the seed, must exit 0), then `supabase test db`.
- `pnpm db:mutation-check` proves the suite catches regressions: it removes a constraint, index, policy or trigger from the local database, requires the suite to fail, and restores the database with `supabase db reset`, for six mutations. It is a manual check (about 5 minutes), not part of CI.
- The index tests are structural (an index exists, the planner can use it, partitions are pruned). They do not measure speed.

## Known gaps

- The 100-agent load test (synthetic data for 100 machines, captured query plans and timings) has not been written yet, so the performance targets are unverified.
- CI validation that flags edits to already-applied migrations is planned for E12.
- The workflow has been run against dev (see the apply record) but not against prod, which does not exist yet.
- Scheduled `pg_cron` runs fire on real time on dev (observed 2026-12-03: `purge_ingest_batches` logged `ok` in `maintenance_log` without a manual run). Not yet observed: the daily jobs (00:05 to 00:50 UTC) after their first scheduled time.
