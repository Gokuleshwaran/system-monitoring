# Secrets of the Compose stack

Create these three files here. They are Docker secrets: each service reads them through a `*_FILE` variable, they are not
environment values, and nothing in this directory is committed (see `.gitignore`).

| File                  | Content                                                                                                                                                                                                                                   | Read by                             |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `database_url`        | The pooler connection string of the role `smd_api`                                                                                                                                                                                        | API (`DATABASE_URL_FILE`)           |
| `worker_database_url` | The pooler connection string of the role `smd_worker`                                                                                                                                                                                     | Worker (`WORKER_DATABASE_URL_FILE`) |
| `supabase_jwt_secret` | The legacy JWT secret. Needed **only** for a project that still signs with a shared secret; an empty file is refused. If your project publishes signing keys, delete this secret and the `SUPABASE_JWT_SECRET_FILE` line of `compose.yml` | API (`SUPABASE_JWT_SECRET_FILE`)    |

```sh
umask 077
printf '%s' 'postgresql://smd_api.<project-ref>:<password>@<pooler-host>:6543/postgres' > database_url
printf '%s' 'postgresql://smd_worker.<project-ref>:<password>@<pooler-host>:6543/postgres' > worker_database_url
```

The development passwords of the repository are refused in production. The files may end with a newline.
