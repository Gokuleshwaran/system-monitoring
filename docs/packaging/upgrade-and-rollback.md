# State, upgrade and rollback (E10-12)

Decisions G (no self-update in release 1) and W. Upgrades are chosen and run by an administrator; nothing updates itself.

**Queue schema version: 1**

The line above is checked by a test (`apps/agent/src/queue/upgrade-compat.test.ts`): it must equal the queue schema version of the code, so a change of the schema cannot ship without this page being updated and the rollback note below being considered.

## 1. What survives an upgrade

| State                   | Native Linux                     | Native Windows                               | Docker agent                                    |
| ----------------------- | -------------------------------- | -------------------------------------------- | ----------------------------------------------- |
| Queue (unsent data)     | `/var/lib/smd-agent/queue`       | `%ProgramData%\SmdAgent\queue`               | the named volume `/var/lib/smd-agent`           |
| Credential and identity | `/var/lib/smd-agent/credentials` | `%ProgramData%\SmdAgent\credentials` (DPAPI) | the same volume (or a Docker secret you manage) |
| Settings                | `/etc/smd-agent/agent.env`       | `%ProgramData%\SmdAgent\config\agent.env`    | the Compose environment                         |

The program is replaced; the state is never touched by an upgrade. Install keeps the configuration, and uninstall without `--purge` / `-Purge` keeps all of it.

## 2. Upgrading an agent

|         | Steps                                                                                                                                                                                              |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux   | Download the archive and `sha256sum -c` it; extract; `sudo ./install/install.sh` (verifies the manifest, adds `versions/<new>`, switches `current` atomically); `sudo systemctl restart smd-agent` |
| Windows | Verify the checksum; extract; `install.ps1` (same; switches the `current` junction); `Restart-Service SmdAgent` (the service registration does not change)                                         |
| Docker  | Change the image tag (a version, never `latest`); `docker compose up -d`; the volume keeps the queue and the credential                                                                            |

## 3. Rolling an agent back

Point `current` at the previous version and restart: Linux `sudo ln -sfn /opt/smd-agent/versions/<old> /opt/smd-agent/current && sudo systemctl restart smd-agent`; Windows remove the `current` junction and recreate it with `New-Item -ItemType Junction -Path current -Target versions\<old>`, then `Restart-Service SmdAgent`; Docker the previous tag.

**Condition.** A rollback works while the queue schema version is the same in both versions. An agent that finds a queue **newer than it understands** refuses to open it (it is not reset: the data is not corrupt) and says so; the way out is to upgrade again, or to move the queue directory aside (its unsent data is lost and the server records a gap). Today there is one schema version, so every rollback is safe. A release that adds a queue migration must say so in its notes and must be additive only; this page and its test are where that is recorded.

## 4. The server stack

Upgrade: apply the new migrations first (the gated pipeline step), change `SMD_VERSION` in `.env`, `docker compose --env-file .env up -d --wait`. Rollback: the previous `SMD_VERSION` and the same command. Migrations are forward-fixed, never reversed: a rollback of the images assumes the database still works with the old version (the migrations of this project are additive), and a migration that would break that is announced in its notes.

## 5. What is verified

|                                                                                                              | Verified                                                                                             |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Docker volume keeps state across containers and is writable by the agent's user                              | CI job `docker-agent` writes a file in the named volume with one container and reads it with another |
| Native install keeps state when the program is replaced (`--force`) and uninstall keeps it without `--purge` | CI job `agent-package` (Linux)                                                                       |
| Atomic switch of `current`, a manifest check before anything is copied                                       | CI job `agent-package`                                                                               |
| Rollback by switching `current`                                                                              | By construction (the previous version directory is untouched); not exercised in CI                   |
| A real agent upgrade with queued data under load                                                             | Not verified                                                                                         |
