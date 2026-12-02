# Supabase environments and migration workflow

Schema changes are made only through versioned SQL migrations in `supabase/migrations/`, applied with the Supabase CLI. Nobody edits a dev or prod schema by hand (Jira SMD-10, decision K).

The CLI is a pinned devDependency (`supabase@3.4.0`). Run it with `pnpm exec supabase ...` from the repository root. The local config is `supabase/config.jsonc` (Postgres major version 17, which must match the cloud projects).

## Environments

| Environment | What it is                                             | Who changes its schema                                   |
| ----------- | ------------------------------------------------------ | -------------------------------------------------------- |
| local       | Docker-based stack started by the CLI                  | You, with `supabase db reset` and new migration files    |
| dev         | Supabase cloud project (created by a repository admin) | The release pipeline or an admin, via `supabase db push` |
| prod        | Supabase cloud project (created by a repository admin) | Only the gated release step, after dev is verified       |

The `SUPABASE_SERVICE_ROLE_KEY` is only ever read by `apps/api`. It never appears in a committed file, in `apps/web` or in `apps/agent` (ESLint blocks it there).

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

   The Auth tables (`auth.users`) only exist when the `gotrue` container runs, so stories that need them (E2-10) start the full stack.

3. Create a migration: `pnpm exec supabase migration new <name>`, then write the SQL.
4. Rebuild from scratch and run the seed: `pnpm exec supabase db reset`. This applies every migration in order, then `supabase/seed.sql`. It must exit 0 before you open a pull request.
5. Run the database tests: `pnpm exec supabase test db`. These are pgTAP files in `supabase/tests/database/`. Each file runs in a transaction that is rolled back. Add or update a test file with every schema change.
6. Stop the stack: `pnpm exec supabase stop`.

`supabase/seed.sql` runs only on a local `db reset`. `supabase db push` does not run it unless `--include-seed` is passed, which you must never do against dev or prod.

## Release flow (dev, then prod)

These commands touch cloud projects, so only the release pipeline or a repository admin runs them. They need a Supabase access token and a project reference.

1. Authenticate and link once per environment: `pnpm exec supabase login`, then `pnpm exec supabase link --project-ref <ref>`.
2. Preview what would change: `pnpm exec supabase db push --dry-run --remote`.
3. Apply to **dev** first: `pnpm exec supabase db push --remote`. Verify the application against dev.
4. Apply the same migrations to **prod** only through the gated release step.
5. Confirm both environments show the same applied versions: `pnpm exec supabase migration list --remote` (run once linked to dev, once linked to prod).

**Never run `supabase db reset --remote`.** It wipes a remote database.

## Environment variables and secrets

| Variable                    | Where it is used                     | Secret  | Notes                                                                           |
| --------------------------- | ------------------------------------ | ------- | ------------------------------------------------------------------------------- |
| `SUPABASE_URL`              | `apps/api` runtime                   | no      | Project URL. See the README environment table.                                  |
| `SUPABASE_SERVICE_ROLE_KEY` | `apps/api` runtime only              | **yes** | Never in the browser, the agent or committed files.                             |
| `SUPABASE_ACCESS_TOKEN`     | CLI `login` and `link`, release step | **yes** | Personal or CI token. Store in GitHub Environments, never in the repository.    |
| `SUPABASE_DB_PASSWORD`      | `db push --password` in the pipeline | **yes** | Per environment, in GitHub Environments.                                        |
| Project reference           | `supabase link --project-ref`        | no      | One per environment (dev, prod). Keep it with the pipeline settings.            |
| `DATABASE_URL`              | not decided                          | **yes** | Only if the API uses a direct Postgres connection. Open decision, see `erd.md`. |

The local stack prints its own URLs and demo keys with `supabase status`. Do not copy them into committed files.

## Extension availability (pg_cron)

Retention (E2-11) plans to use `pg_cron`. Check availability on each database with:

```sql
select name, default_version, installed_version
from pg_available_extensions
where name in ('pg_cron', 'pg_partman');
```

Run it on the local database and, in the Supabase SQL editor, on the dev and prod projects.

## Known gaps

- CI validation that flags edits to already-applied migrations is planned for E12.
- This workflow has not yet been run against the dev or prod projects.
