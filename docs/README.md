# Documentation

The source of truth is this directory, in Markdown, reviewed in pull requests with the code (decision Y). Start with the page for your role.

## I want to...

| Goal                                      | Read                                                                                                                                                                                                             |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Understand the system                     | [architecture.md](architecture.md), then [decisions.md](decisions.md)                                                                                                                                            |
| Install an agent (Windows, Linux, Docker) | [guides/agent-windows.md](guides/agent-windows.md), [guides/agent-linux.md](guides/agent-linux.md), [guides/agent-docker.md](guides/agent-docker.md)                                                             |
| Deploy and run the server                 | [guides/server-deployment.md](guides/server-deployment.md), [cicd/operations.md](cicd/operations.md)                                                                                                             |
| Use the dashboard                         | [guides/dashboard-user-guide.md](guides/dashboard-user-guide.md)                                                                                                                                                 |
| Fix a problem                             | [guides/troubleshooting.md](guides/troubleshooting.md)                                                                                                                                                           |
| Call the API                              | [api/reference.md](api/reference.md) (generated), [api/contracts.md](api/contracts.md) (rules and examples)                                                                                                      |
| Understand the database                   | [database/data-dictionary.md](database/data-dictionary.md), [database/erd.md](database/erd.md), [database/migrations.md](database/migrations.md)                                                                 |
| Release, migrate, roll back, back up      | [cicd/release-process.md](cicd/release-process.md), [cicd/migrations-pipeline.md](cicd/migrations-pipeline.md), [cicd/rollback.md](cicd/rollback.md), [cicd/backup-and-recovery.md](cicd/backup-and-recovery.md) |
| Test, and read the results                | [testing/strategy.md](testing/strategy.md), [testing/acceptance.md](testing/acceptance.md), [testing/test-register.md](testing/test-register.md)                                                                 |
| Continue the work                         | [HANDOFF.md](HANDOFF.md), `.claude/OPEN_DECISIONS.md`, `CLAUDE.md`                                                                                                                                               |

## Layout

| Folder       | Holds                                                                 |
| ------------ | --------------------------------------------------------------------- |
| `agent/`     | Agent design: collectors, queue and transport, credentials            |
| `analytics/` | Alert rules, recommendations                                          |
| `api/`       | Contracts, backend design, versioning policy, the generated reference |
| `cicd/`      | Pipelines, releases, environments, operations, backup                 |
| `database/`  | Schema, data dictionary, migrations, retention                        |
| `frontend/`  | Dashboard design                                                      |
| `guides/`    | Task-oriented guides for installers, operators and users              |
| `packaging/` | Archives, images, services, Compose stack, upgrade and rollback       |
| `security/`  | Enrollment and credential design                                      |
| `testing/`   | Strategy, run books, the test register, the acceptance checklist      |

Rules for writing and keeping documentation current: [style.md](style.md).
