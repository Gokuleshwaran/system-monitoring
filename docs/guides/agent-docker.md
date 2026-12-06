# Install the agent with Docker (Linux hosts)

**For:** an administrator of a Linux host who prefers containers. The Docker agent monitors the **host**, never the container, and is for Linux only (Windows hosts use the Windows Service). It never runs privileged. Not verified by a second person on a real host yet.

## What you need

- A Linux host with Docker and Compose, and root or `docker` access.
- The server address, an **enrollment token** saved in a file (admin, Settings, Enrollment tokens), and for a private certificate authority its root certificate.
- The image `ghcr.io/<owner>/smd-agent:<version>` (a version tag, never `latest`).

## What you grant, plainly

The container gets: the **host network** (so the agent sees the host's real IP, which is its identity); the host's `/proc` mounted **read-only** (so it sees the host's processes, CPU and memory, not the container's); one host file (`/etc/os-release`) read-only; and one **empty directory per file system** you want reported, read-only (the size and usage numbers come from the file system, and the container sees none of the host's files). It does **not** get: privileged mode, the Docker socket, `/sys`, the host process namespace, any capability, or a writable root file system. The agent refuses to start if the setup would make it report the container instead of the host.

## Steps

1. **Make the probe directories** on each file system to report: `sudo mkdir -p /srv/smd-probe` (and, for a file system mounted at `/data`, `sudo mkdir -p /data/smd-probe`). They stay empty.
2. **Copy the example** `infrastructure/docker/agent.compose.example.yml` to the host as `compose.yml`. Replace `OWNER` and `VERSION` in the image, set `API_BASE_URL`, and make `AGENT_DISK_PATHS` list your probe directories as `host-name=container-path` pairs matching the `volumes` lines. For a private authority mount the root certificate and set `AGENT_CA_FILE`.
3. **Enroll once**, with the token as a file (never as a command-line value): `docker compose run --rm -v ./token:/run/secrets/enrollment_token:ro smd-agent dist/index.js enroll --token-file /run/secrets/enrollment_token`. The credential is written into the named volume `smd-agent-state`. Delete the token file.
4. **Start:** `docker compose up -d`.
5. **Check:** `docker compose logs smd-agent` shows `Agent started` with no refusal; within a minute the host appears in the dashboard under its **real** IP and name. To compare the agent's view with the host: `docker compose run --rm smd-agent dist/index.js diagnostics` prints a `host_identity` block (name, OS, CPUs, memory, processes, volumes): these must be the host's.

## If it refuses to start

The message lists what is wrong: no host `/proc` (mount it read-only and set `AGENT_HOST_PROC=/host/proc`); not on the host network (use `network_mode: host`); a disk path that is missing, not a directory, or inside the container's own file system (mount the empty host directory there). Without `AGENT_DISK_PATHS` or `AGENT_HOST_OS_RELEASE` the agent starts but reports no disk usage or OS version (a warning, not a refusal).

## Upgrade, roll back, remove

- **Upgrade:** change the image tag; `docker compose pull && docker compose up -d`. The volume keeps the queue and the credential.
- **Roll back:** the previous tag, `docker compose up -d`.
- **Remove:** `docker compose down`; add `-v` only if you also want to discard the credential and queue (the host must then be enrolled again).

## Limits

Disk usage is reported only for the paths you list, without per-volume I/O. **GPU in Docker** is off by default; it needs the NVIDIA container toolkit and the commented block of the example, and is **not verified**. More: `docs/packaging/docker-agent.md`.

## Not verified

CI runs this image on a real Linux host (`docker-agent`): the host values match, the three refusals fire, state survives. Nobody other than the author has followed this guide, and Podman and rootless Docker are not exercised.
