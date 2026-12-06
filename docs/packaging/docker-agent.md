# The Linux Docker agent (E10-5, E10-6)

Decision W (`docs/packaging/design.md` section 3.5). The Docker agent is for **Linux hosts only**; Windows hosts use the Windows Service. It monitors the **host**, never the container, and it never runs privileged.

## 1. The reviewed set of permissions

| Element                                     | Setting                                                                                                                                 | Why                                                                                                       |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Network                                     | `network_mode: host`                                                                                                                    | The agent must see the host's real IP; on a bridge it would register `172.x` and break the identity rule. |
| Processes, CPU, memory, disk I/O, host name | The host's `/proc` bind-mounted **read-only** at `/host/proc`, `AGENT_HOST_PROC=/host/proc`                                             | Host values without sharing the PID namespace (the agent cannot signal host processes).                   |
| OS name                                     | The host's `/etc/os-release`, one file, read-only at `/host/os-release`, `AGENT_HOST_OS_RELEASE`                                        | Otherwise the OS name would be the image's.                                                               |
| Disk usage                                  | One **empty directory per file system** you want reported, mounted read-only, listed in `AGENT_DISK_PATHS=host-name=container-path,...` | `statfs` only needs a directory on the file system. The container never sees the host's files.            |
| Not granted                                 | `privileged`, `pid: host`, `/sys`, the Docker socket, any capability, a writable root file system                                       | Not needed (no collector reads `/sys`).                                                                   |
| Hardening                                   | `read_only: true`, `user: 65532`, `cap_drop: [ALL]`, `no-new-privileges`, default seccomp, `pids_limit`, memory and CPU limits          | Least privilege.                                                                                          |
| State                                       | Named volume at `/var/lib/smd-agent` (queue and credential, `0700`)                                                                     | Survives upgrades.                                                                                        |
| Credential                                  | Written by `enroll` into the volume, or a Docker secret file you manage (read-only: the agent cannot rotate it)                         | No secret in the image or the environment.                                                                |

`infrastructure/docker/agent.compose.example.yml` is the whole set as a Compose file with placeholders.

### Why an empty directory and not `/`

Mounting `/` read-only would let the container read every world-readable file of the host. An empty directory made on the same file system (`sudo mkdir /srv/smd-probe`) gives `statfs` the same size and usage numbers and exposes nothing. List each file system once, for example `AGENT_DISK_PATHS=/=/host/fs/root,/data=/host/fs/data`; the name before `=` is what the dashboard shows.

## 2. Host or container: what the agent does about it (E10-6)

When it runs in a container (`AGENT_RUNTIME=docker` is set by the image, or `/.dockerenv`, or `/run/.containerenv`) the agent **checks its view at start, for the agent and for `enroll`**, and exits with code 1 and a clear message instead of reporting the container:

| Check                  | Refused when                                                                                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host `/proc`           | `AGENT_HOST_PROC` is not set; or `<root>/self` resolves to this process's own small container PID (the root is the container's own procfs); or the root cannot be read                                                                                                                                                   |
| Host network namespace | The network interfaces this process sees (`/proc/self/net/dev`) differ from those of host PID 1 (`/host/proc/1/net/dev`): a container on a bridge network sees fewer, because the host has at least its bridge. (The host name cannot be used: it is per UTS namespace, so the host procfs shows the reader's own name.) |
| Disk paths             | A path does not exist, is not a directory, or is on the container's own file system (same device as `/`)                                                                                                                                                                                                                 |

Warnings, not refusals: no `AGENT_DISK_PATHS` (no disk usage is reported) and no `AGENT_HOST_OS_RELEASE` (no OS version is reported). Anything not configured is left out, never filled from the container.

`agent diagnostics` prints a `host_identity` block (host name, OS, CPU count, memory, process count, volumes) from the same collectors. The CI job `docker-agent` runs the image with the reviewed settings **on a real Linux host** and compares that block with the host's own `hostname`, `/proc/meminfo`, `/proc/cpuinfo`, `os-release`, process count, primary IPv4 (`ip route get`) and the single volume `/`; it also checks the three refusals above and that the container sees no host files.

### Known limits

- **Disk usage only for the paths you list**, and without per-volume I/O (it is left empty, not zero).
- **GPU:** off by default. NVIDIA monitoring in a container needs the NVIDIA container toolkit on the host and the `deploy.resources.reservations.devices` block of the example. It is documented and **not verified** (no GPU host available to this project).
- **The CPU load check** (generate load on the host and watch the agent's CPU follow it) is a manual check: run `stress` or a busy loop on the host and compare the dashboard.
- **The heuristics are heuristics.** The procfs check relies on the agent's PID being small inside its container; an agent run with `pid: host` has a large PID and passes (it then really sees the host). The network check compares interface lists, so a host with exactly the interfaces of the container's bridge view would pass (not possible while a Docker bridge exists); the IP check at enrollment is the server's last line.
- **No `HEALTHCHECK`:** the agent has no port. Its health is the heartbeat the server already tracks.

## 3. Enrollment and upgrade

```sh
# one-time token as a file (never a command-line value), then:
docker compose run --rm -v ./token:/run/secrets/enrollment_token:ro smd-agent dist/index.js enroll --token-file /run/secrets/enrollment_token
docker compose up -d
```

Upgrade: change the image tag and `docker compose up -d`; the volume keeps the queue and the credential. Rollback: the previous tag (the queue schema migration is forward-compatible, E10-12).
