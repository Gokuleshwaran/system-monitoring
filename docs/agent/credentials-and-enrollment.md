# Agent credentials, enrollment and recovery

> **Status: implemented (E6-8, E6-9).** The design is in `docs/security/enrollment-credentials-design.md` (decision Q). This page is what an operator needs: where the credential lives, how to enroll a machine, how rotation looks from the host, and what to do when something goes wrong. The API side is in `docs/api/backend-design.md` sections 12 to 14.

## 1. Where the credential lives

The credential proves this installation to the API. It is never in the config file, the environment, a log line, the queue or a command line. The agent **refuses to start** rather than fall back to a place that others can read.

| Platform                 | Where                                                                                                                                                            | What the agent checks                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux**                | `credential.json` in `AGENT_CREDENTIAL_DIR` (default `/var/lib/smd-agent/credentials`), mode `0600` in a `0700` directory owned by the service user              | Refuses a file or directory that group or others can reach, that another user owns, or that is a symbolic link; the message names the path, never the content |
| **systemd** (Linux)      | `LoadCredential=smd-agent-credential:<file>` in the unit; the agent reads `$CREDENTIALS_DIRECTORY/smd-agent-credential` when it has no credential of its own     | Read only                                                                                                                                                     |
| **Docker** (Linux hosts) | A Docker secret mounted at `/run/secrets/smd_agent_credential` (or the file named by `AGENT_CREDENTIAL_FILE`)                                                    | Read only                                                                                                                                                     |
| **Windows**              | `%ProgramData%\SmdAgent\credentials\credential.dpapi`: protected with **DPAPI, CurrentUser scope of the service account**, in a directory restricted by `icacls` | If DPAPI or the directory restriction is unavailable the agent refuses to store or read: there is **no** plain-file fallback                                  |

The file written by the agent (and a systemd or Docker credential file) is JSON: `{ "v": 1, "agent_id": "<uuid>", "credential": "smdc_..." }`. Reads prefer the file the agent wrote itself, then the systemd credential, then the Docker secret. A read-only source cannot be rotated by the agent: say so once in the log and use the immediate rotation (M6) in the dashboard instead.

What this does **not** do: stop code running as the service account, SYSTEM or an administrator on that host. Nothing on the host can. The defense is rotation, revocation and the network each token is bound to.

## 2. Enrolling a machine

An admin issues a token in the dashboard (the token is shown once and is bound to a network such as `192.168.1.0/24`). On the machine:

```text
agent enroll                          # prompts for the token; the input is not echoed
agent enroll --token-file /path/file  # a file you created with mode 0600 (refused if group or others can read it)
type token.txt | agent enroll --token-stdin
```

**The token is never a command-line value.** A value on the command line stays in the shell history and in the process list for everyone to read; `agent enroll smdt_...` and `--token ...` are refused. If a token was ever typed into a shell, treat it as exposed: ask the admin to revoke it.

The command detects the primary IPv4 address, sends the token to `API_BASE_URL` over verified TLS (the operating system's certificates, plus `AGENT_CA_FILE` for a private CA), **stores the credential first** and only then reports success. It prints the agent id and the machine IP, never the credential. Start the agent afterwards; an agent that is not enrolled refuses to start and says to run `agent enroll`.

| Output                                                                             | Meaning and what to do                                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This machine already has a credential                                              | Add `--replace` for a deliberate re-enrollment with a new token                                                                                                                     |
| The server does not know this token                                                | Copied incompletely or wrong server: check, or ask for a new token                                                                                                                  |
| This token was already used / has expired or was revoked                           | Ask the admin for a new token                                                                                                                                                       |
| This machine address is outside the network the token is bound to                  | Ask for a token bound to the right network (the token was not consumed)                                                                                                             |
| Another active agent already holds this machine address                            | An admin must revoke that agent first (the token was not consumed)                                                                                                                  |
| The server is limiting enrollment attempts                                         | Wait for the time shown                                                                                                                                                             |
| The server certificate is not trusted by this host                                 | Nothing was sent. Add the CA with `AGENT_CA_FILE`, or fix the certificate                                                                                                           |
| Enrollment reached the server but the credential could not be stored (exit code 3) | The credential exists nowhere else and cannot be recovered: ask an admin to **revoke that agent** and issue a new token, then fix the store (for example the directory permissions) |

## 3. Rotation, as the host sees it

An admin asks for a rotation (graceful) or rotates immediately (emergency). With the graceful path the next heartbeat tells the agent; the agent generates its own new secret, **saves it before sending anything**, registers only its SHA-256, and for ten minutes the server accepts the old or the new credential. The first successful request with the new one makes it the credential; the old one is forgotten. If the server refuses the new one the agent goes back to the old one and tries again at the next request. After a crash with a pending credential on disk, a refused old credential is retried once with the pending one. Nothing is needed from the operator; the log says what happened (never the secrets).

## 4. Recovery runbook (E6-7)

Identity is the machine IP; the credential only authenticates an installation (`agent_id`). One active agent per IP.

| Situation                                    | What to do                                                                                                                                                                                                                                            |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Reinstall** of the agent, same IP          | Revoke the old agent for that machine in the dashboard (this frees the IP at once), issue a token bound to the network, run `agent enroll` on the machine. The history shows `reinstall`; the old agent stays revoked and its history stays           |
| **Reimage** (the disk was wiped)             | Same as a reinstall: the credential went with the disk, the old agent is revoked, a new token enrolls a new agent                                                                                                                                     |
| **Credential lost or the store is unusable** | The credential cannot be recovered (the server holds only a hash). Revoke the agent, new token, enroll again. If the file permissions were wrong, fix them first                                                                                      |
| **Credential suspected leaked**              | Immediate rotation in the dashboard (the old credential stops working at once and the new one is shown once), or revoke and re-enroll. The audit view shows who used what and from where                                                              |
| **Machine replaced**, new hardware, same IP  | Revoke the old agent, enroll the new machine with a new token. The old and new machine are one record by IP, as decided; the association history shows both agents                                                                                    |
| **IP changed** (DHCP, new network)           | The agent re-associates itself with a new machine record if the new IP is inside the network of its token, at most five times a day. Outside it the agent pauses (`ip_not_allowed`) and keeps its data: enroll again with a token for the new network |
| **The agent says it was revoked**            | It stops sending and waits. An admin issues a new token; run `agent enroll --replace`                                                                                                                                                                 |

## 5. Environment

| Variable                | Meaning                                                                                                                                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `API_BASE_URL`          | Required, `https://` only                                                                                                                                                                             |
| `AGENT_CA_FILE`         | Optional PEM file of extra trusted CA certificates (a private CA)                                                                                                                                     |
| `AGENT_CREDENTIAL_DIR`  | Linux and Docker: where the agent keeps the file it writes                                                                                                                                            |
| `AGENT_QUEUE_DIR`       | Where the local SQLite queue lives (default `/var/lib/smd-agent/queue`, Windows `%ProgramData%\SmdAgent\queue`); created owner-only, and the agent refuses to start if it cannot be created or opened |
| `AGENT_CREDENTIAL_FILE` | Linux and Docker: a mounted read-only credential file (a Docker secret)                                                                                                                               |
| `CREDENTIALS_DIRECTORY` | Set by systemd for a unit with `LoadCredential=`; not set by hand                                                                                                                                     |

The Windows location is fixed (`%ProgramData%\SmdAgent\credentials`) and is not configurable: the directory restriction is a fixed `icacls` call on the agent's command allow-list, and nothing from the environment or a config file ever becomes part of a command.

## Running the agent (E7-16)

`agent` (no command) assembles the whole runtime in this order: environment and credential store (exit 1, or 3 when not enrolled), credential holder, HTTPS transport, rotation manager (`recover()` keeps a pending credential left by a crash), the reliability runtime (queue, delivery loop, heartbeat), collectors write into the queue, start. On a stop signal the collectors stop first, then the heartbeat and delivery loop; a request in flight gets 3 seconds, then its batch stays queued and is sent again, with the same batch id, at the next start. A revoked agent stops sending, keeps its data queued and logs that an admin must issue a new token and run `agent enroll --replace`.
