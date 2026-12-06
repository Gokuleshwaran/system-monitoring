# Packaging and deployment design gate (E10-1, SMD-127)

> **Status: approved by the owner on 2026-12-06 (all recommendations; TLS: both modes documented; no code-signing certificate, so checksums and a provenance attestation only).** Recorded in `.claude/OPEN_DECISIONS.md` section W. Nothing in this document is built. It follows `CLAUDE.md` section 13: baseline, open decisions, options with a recommendation, and the approval requested (section 9).

## 1. Agreed baseline

From `.claude/OPEN_DECISIONS.md` G, H, K and `CLAUDE.md` sections 3, 8 and 12:

- **Docker agent: Linux hosts only.** Read-only host views, non-root, **never privileged**, no broad host mounts. Windows hosts use the **native Windows Service**; Windows containers are out of scope. **Host and container metrics are never conflated** (H).
- **Server side:** provider-neutral **Docker Compose on one VM or host**, registry **GHCR**, hosted **Supabase** (separate dev and prod projects, not part of Compose), secrets in GitHub Environments and host environment or **Docker secrets**, migrations through the Supabase CLI as a **gated pipeline step**, rollback = previous image tag plus forward-fix migrations (K).
- **Agent self-update is out of release 1** (G). Upgrades are admin-controlled.
- **Identity:** the machine IP is the key. A container that reports a bridge address would break it (`CLAUDE.md` section 4).
- Rules of the epic: no secrets in images, committed environment files or logs; every service non-root with the smallest permissions that work; **nothing here deploys to a real environment or touches cloud resources**.

## 2. What the code does today (read on 2026-12-06)

These facts decide several options below, so they come first.

| Fact                                                                                                                                                                                                                                                                                                         | Consequence                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api`, `apps/agent` and the worker have **no build step** (`tsc --noEmit` only). The agent's `smoke` script emits to `dist`. The workspace packages (`@smd/*`) do build to `dist` and resolve to it by default.                                                                                         | Every deployable artifact needs a production build first. This is the first piece of E10-2 and E10-7.                                                                                                         |
| The agent needs **Node.js 22.15 or newer** (`node:sqlite` and the system certificate store).                                                                                                                                                                                                                 | The runtime must be **pinned and shipped or chosen on purpose**, never "whatever Node the host has".                                                                                                          |
| The agent has three commands: run, `enroll`, `diagnostics`. Credentials: Linux file `0600` in a `0700` directory, **systemd `LoadCredential`**, **Docker secret file**, Windows **DPAPI CurrentUser scope** (through PowerShell) in an `icacls`-restricted directory. Queue directory `AGENT_QUEUE_DIR`.     | The stores E10 needs already exist. A Docker or systemd credential is read-only, so rotation is the admin's (M6).                                                                                             |
| The **Linux collectors hard-code `/proc`** (`/proc/stat`, `meminfo`, `diskstats`, `mounts`, `net/dev`, `/proc/<pid>/stat`, `status`, `loadavg`, `cpuinfo`) and `/etc/os-release`. They use `os.hostname()`. **No `/sys` path is read.** Disk usage is `statfs` on every real mount listed in `/proc/mounts`. | In a container these read the **container's** view for mounts, processes, hostname and OS name. The Docker agent needs small agent changes (section 3.5). The epic's proposed `/sys` mount is **not needed**. |
| `NEXT_PUBLIC_*` values are frozen into the web build. `apps/web` has an empty `next.config.ts` (no standalone output).                                                                                                                                                                                       | One built image cannot serve two environments unless the public settings are read at runtime (section 3.9).                                                                                                   |
| API: port 4000, `GET /api/v1/health` (liveness), `GET /api/v1/ready` (database). Worker: `GET /healthz` on port 4100 (from E9-4). The database URLs are plain environment variables (`DATABASE_URL`, `WORKER_DATABASE_URL`).                                                                                 | Health checks exist. Docker secrets are files, so the services need a `*_FILE` convention (section 3.11).                                                                                                     |

## 3. The open decisions

### 3.1 Item 1: agent distribution format and the build

| Option                                                                                                                                                                 | For                                                                                                                                       | Against                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| **A. A versioned archive per OS** (`.tar.gz` Linux, `.zip` Windows) with the **agent build, a pinned Node runtime and install scripts**, plus a published `SHA256SUMS` | Same Node everywhere (the agent needs 22.15 and `node:sqlite`); no installer toolchain; easy to scan, verify and roll back; works offline | The admin runs a script; no MSI or deb for a software-management tool                                     |
| B. Native installers (MSI, deb, rpm)                                                                                                                                   | Familiar to enterprise admins                                                                                                             | Three toolchains, signing expected, much more to maintain and test for release 1                          |
| C. A Node single-executable build                                                                                                                                      | One file                                                                                                                                  | `node:sqlite` and the DPAPI PowerShell path inside a single executable are untested; harder to patch Node |

**Recommendation: A.** How the artifacts are built (new decision found in section 2): **TypeScript emit per package plus `pnpm deploy --prod`** for the production `node_modules`, **no bundler and no new dependency**. The agent's runtime dependencies are `zod` and the workspace packages, so the archive stays small. Each app gets a `build` script and `tsconfig.build.json` (the packages already have both).

### 3.2 Item 2: Windows code signing

| Option                                                                                          | For                                                                                                                        | Against                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **A. Release 1: SHA-256 checksums plus a GitHub build-provenance attestation; no Authenticode** | No certificate to buy or protect; verifiable by an admin; nothing in release 1 is an `.exe` or `.msi` a user double-clicks | The install script is unsigned, so the admin runs it with `-ExecutionPolicy Bypass` for that one script, or `Unblock-File`; SmartScreen can warn on the WinSW executable |
| B. Authenticode-sign the scripts and executables                                                | No policy bypass; fewer warnings                                                                                           | Needs a purchased certificate, key custody and a signing step in CI                                                                                                      |

**Recommendation: A, and revisit signing when a certificate exists.** This is the one item that needs **your input**: do you have, or plan to buy, a code-signing certificate? Without one, A is the only option.

### 3.3 Item 3: Windows service wrapper and account

| Wrapper                                                    | For                                                                                 | Against                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **A. WinSW** (one MIT-licensed executable and an XML file) | Maintained, small, restart-on-failure, log files, pinned by checksum in the archive | Needs .NET Framework 4.6.1 or newer (present on Windows 10 and Server 2016+) |
| B. NSSM                                                    | Popular                                                                             | Unmaintained                                                                 |
| C. `node-windows` (npm package)                            | Pure Node                                                                           | A new runtime dependency that installs a hidden wrapper; harder to audit     |

Account: **a virtual service account (`NT SERVICE\SmdAgent`), not LocalSystem**, added to **Performance Monitor Users** (counter access), with no network logon rights beyond its default and **no admin rights**. The credential is stored with DPAPI **in that account's scope**.

**Recommendation: WinSW with the virtual account.** Risk stated plainly: DPAPI under a virtual account and the performance counters for a non-admin account are **not verified by any test yet**. E10-3 includes a real-host check; if the virtual account fails, the fallback is a **dedicated local account** with a generated password held by the service manager. Elevation is needed only to install and uninstall.

### 3.4 Item 4: systemd hardening (Linux native)

A dedicated `smd-agent` user and group (no login shell, no home), `StateDirectory=smd-agent` (queue and credential directories `0700`), `LogsDirectory=`, credentials by `LoadCredential=smd-agent-credential:` (read-only, the store already supports it), journald logging, restart on failure. Hardening set, each line chosen against what the collectors read:

| Setting                                                                                                                                                                                     | Value                                 | Why                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `NoNewPrivileges`, `CapabilityBoundingSet=` (empty), `AmbientCapabilities=`                                                                                                                 | yes, empty, empty                     | Nothing needs a capability                                                                       |
| `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`                                                                                                                                 | yes                                   | The only writable places are the state and log directories                                       |
| `ProtectKernelTunables`, `ProtectKernelModules`, `ProtectControlGroups`, `ProtectClock`, `LockPersonality`, `RestrictSUIDSGID`, `RestrictRealtime`, `RestrictNamespaces`, `ProtectHostname` | yes                                   | None is used                                                                                     |
| `RestrictAddressFamilies`                                                                                                                                                                   | `AF_INET AF_INET6 AF_UNIX AF_NETLINK` | `AF_NETLINK` is needed by `os.networkInterfaces()`                                               |
| `SystemCallFilter`                                                                                                                                                                          | `@system-service`                     | Standard                                                                                         |
| **Not set:** `ProtectProc=invisible` and `ProcSubset=pid`                                                                                                                                   |                                       | They would hide other users' processes and `/proc/meminfo`, breaking the process list and memory |
| **Not set:** `MemoryDenyWriteExecute`                                                                                                                                                       |                                       | V8's JIT needs it                                                                                |
| **Not set:** `PrivateDevices`                                                                                                                                                               |                                       | `nvidia-smi` needs `/dev/nvidia*` (a drop-in grants only those when GPU monitoring is wanted)    |

**Recommendation: as above.** The target is a low exposure score from `systemd-analyze security`, **checked, not promised**: it can only be measured on a systemd host. CI can run `systemd-analyze verify` on the unit file (a lint), not the security score.

### 3.5 Item 5: Docker agent privileges (the reviewed set)

Baseline from decision H and the epic: read-only host views, host network namespace, non-root, never privileged. The necessity review below is the point of this item. **Proposed result: fewer elevations than the epic's draft.**

| Element                                                                                                                                        | Needed?                                                                                 | Why                                                                                                                                                                                           | Decision                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `privileged: true`                                                                                                                             | No                                                                                      | Nothing needs it                                                                                                                                                                              | **Rejected**                                         |
| **Host network namespace** (`network_mode: host`)                                                                                              | **Yes**                                                                                 | Otherwise the agent sees the bridge address (`172.x`) and registers the wrong IP, breaking the identity rule                                                                                  | **Granted**, required                                |
| **Host PID namespace** (`pid: host`)                                                                                                           | No, **avoidable**                                                                       | It would let the agent see host processes with the existing code, but shares a namespace                                                                                                      | **Rejected** in favour of the next row               |
| Host `/proc` bind-mounted **read-only at `/host/proc`**                                                                                        | **Yes**                                                                                 | Processes, CPU, memory, disk I/O, load, kernel host name and CPU model of the **host**. A bind mount shows host PIDs without sharing the namespace, so the agent cannot signal host processes | **Granted**; needs an agent change (below)           |
| Host `/sys`                                                                                                                                    | **No**                                                                                  | No collector reads `/sys` (checked in code)                                                                                                                                                   | **Dropped** (the epic's draft included it)           |
| **Specific host paths, read-only** (for example `/` at `/host/fs/root`, `/data`)                                                               | Yes, **only the paths the admin wants reported**                                        | `statfs` needs a path inside the container; the container cannot read the host's mount table as non-root                                                                                      | **Granted per path**; never a blanket `/`-by-default |
| `/etc/os-release` of the host (**single file**, read-only)                                                                                     | Yes                                                                                     | Otherwise the OS name is the image's (conflation)                                                                                                                                             | **Granted**, one file                                |
| Docker socket                                                                                                                                  | No                                                                                      | Never                                                                                                                                                                                         | **Forbidden**                                        |
| `cap_drop: ALL`, `no-new-privileges`, `read_only: true` root, fixed non-root uid, default seccomp profile, `pids_limit`, memory and CPU limits | Yes                                                                                     | Least privilege                                                                                                                                                                               | **Required**                                         |
| Writable state                                                                                                                                 | A **named volume** at `/var/lib/smd-agent` (queue and credential directory)             | Survives upgrades                                                                                                                                                                             | **Granted**                                          |
| Credential                                                                                                                                     | **Docker secret** at `/run/secrets/smd_agent_credential` (already supported, read-only) | No secret in the image or environment                                                                                                                                                         | **Required**                                         |

**Agent changes this implies (E10-5 and E10-6, small, behind environment variables that default to today's behaviour):**

1. `AGENT_HOST_PROC` (default `/proc`): the procfs root the collectors read. Also used for the host name (`<root>/sys/kernel/hostname`) so the container id is never reported.
2. `AGENT_HOST_OS_RELEASE` (default `/etc/os-release`).
3. `AGENT_DISK_PATHS`: an explicit list `host-path=container-path`. When set, disk usage is read for these paths and reported under the host path name; the container's own overlay root is **never** reported as `/`.
4. **Misconfiguration detection:** in a container (detected), the agent **refuses to start with a clear message** if it is not on the host network namespace, if `AGENT_HOST_PROC` is not a host procfs (the PID of the agent is not found in it, or `/host/proc/1/comm` is missing) or if it would report a bridge address. This is E10-6.

**Alternative:** no Docker agent, native systemd only on Linux. Rejected as a default (decision H already supports Docker), kept as the answer for anyone who does not accept this table. **This table is a reviewed set of elevated permissions and needs your explicit approval.**

### 3.6 Item 6: GPU in Docker

| Option                                                                                                                        | For                                                                                | Against                                                                |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **A. Off by default; an opt-in Compose profile using the NVIDIA container toolkit** (`deploy.resources.reservations.devices`) | No device access unless wanted; the toolkit injects `nvidia-smi` and the libraries | Needs the toolkit on the host; **cannot be tested without a GPU host** |
| B. Always map `/dev/nvidia*`                                                                                                  | Simple                                                                             | Device access for everyone; breaks on hosts without a GPU              |

**Recommendation: A.** Stated up front: **GPU in Docker will be documented and unverified** (no GPU host available to this project). Native GPU collection is separate and already covered.

### 3.7 Item 7: TLS and reverse proxy

| Option                                                                                     | For                                                          | Against                                                                                     |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| **A. Caddy** (automatic certificates, or an internal CA, or certificate files you provide) | One small config; renewal automatic; three modes in one tool | The ACME mode needs a public name and reachable ports 80 and 443                            |
| B. nginx plus certbot                                                                      | Very common                                                  | Two moving parts; renewal is a separate job                                                 |
| C. Internal CA only                                                                        | Works on a closed LAN                                        | The agent must trust the CA (`AGENT_CA_FILE` already exists); certificate rollout is manual |

**Recommendation: A (Caddy), supporting two documented modes:** (1) a **public domain** with automatic certificates, (2) **LAN or private** with an internal CA or provided certificate files, where agents trust the CA through `AGENT_CA_FILE`. One host name serves everything: `/api/*` goes to the API, everything else to the web app (same origin, so no CORS is needed in production). **This needs your input:** will agents reach the server over the **public internet** or only inside a **private network**, and is there a domain name? The answer picks the default mode. TLS 1.2 or newer, HSTS, and the headers of item 8 are set in the proxy.

### 3.8 Item 8: web output mode and the public settings

`output: 'standalone'` in a minimal non-root image. The problem found in section 2: the public settings (API URL, Supabase URL and anon key) are **baked at build time** (decision U), but the epic wants **one image for every environment**.

| Option                                                                                                                                                        | For                                                                    | Against                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A. **Build arguments** per environment (one image per environment)                                                                                            | No change to the app; matches decision U                               | A different image per environment; promotion of "the same image" is lost      |
| **B. Runtime configuration**: the server renders the public settings from environment variables into the page (a small script object read by the client code) | One image everywhere; the secret scan still holds (only public values) | A small change in `apps/web` (the config module) and the page becomes dynamic |
| C. A same-origin `/api` path and no API URL at all                                                                                                            | The API URL disappears                                                 | The Supabase URL and anon key are still needed in the browser                 |

**Recommendation: B.** It touches `apps/web`, which your collaborator is working in (E8): the change is one config module and one layout, **to be agreed and merged in coordination** (E10-8). The **Content-Security-Policy** is set from the proxy or Next middleware: `default-src 'self'`, scripts by nonce, `connect-src` limited to the site, the Supabase origin; frame ancestors none. It starts as **report-only** for one release, then enforcing (a strict CSP also reduces the risk of keeping the token in browser storage, as the handoff notes).

### 3.9 Item 9: Compose topology

```text
                    internet / LAN
                          |
                 80, 443  |   (the only published ports)
                    +-----v------+
   edge network     |   proxy    |  Caddy: TLS, headers, /api -> api, / -> web
                    +--+------+--+
                       |      |        internal network (no published ports)
              +--------v-+  +-v--------+      +-----------+
              |   web    |  |   api    |      |  worker   |
              | (Next.js)|  | (Express)|      | (alerts)  |
              +----------+  +----+-----+      +-----+-----+
                                 |                  |
                                 +--------+---------+
                                          | outbound only (TLS)
                                 +--------v---------+
                                 | hosted Supabase  |  (not in Compose)
                                 +------------------+
```

- Only the proxy publishes ports. API, worker and web are reachable only on the internal network. The worker has no inbound path at all (its `/healthz` is checked by Compose inside the network).
- Every service: non-root, `read_only: true` with tmpfs for temporary files, `cap_drop: ALL`, `no-new-privileges`, restart policy, CPU and memory limits, log rotation, health check, `depends_on` with `condition: service_healthy`.
- **Migrations are never run at container start.** They are a gated pipeline step (`supabase db push`, E12).
- A **production profile** and a **local development profile** are separate files.

### 3.10 Item 10 (new): images, tags and supply chain

| Option                                                                                                       | For                                                                            | Against                                                                                                   |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| **A. Distroless Node 22 (non-root) base, pinned by digest, multi-stage build, production dependencies only** | Smallest attack surface (no shell or package manager); runs as a non-root user | Health checks must be a Node script, not `curl`; harder to debug (an ephemeral debug image is documented) |
| B. `node:22-bookworm-slim` pinned by digest                                                                  | Shell available                                                                | More packages to patch                                                                                    |

**Recommendation: A for API, worker and web; the agent image on the same base** (the NVIDIA toolkit injects `nvidia-smi` and its libraries at run time; if that fails on a real GPU host the fallback is B for the agent only). Tags: the **commit SHA and the semantic version**, never `latest` in production. GHCR; **Trivy image scan, an SBOM and a provenance attestation** in the release job (E12 wires CI; E10 produces the scripts). Rollback is the previous tag.

### 3.11 Item 11 (new): configuration and secrets

- **`*_FILE` convention:** `DATABASE_URL_FILE`, `WORKER_DATABASE_URL_FILE`, `SUPABASE_JWT_SECRET_FILE` read the secret from a Docker secret file. The plain variable keeps working; setting both is an error. A small change in the API and worker environment loaders (E10-10), with tests.
- **Environment templates contain placeholders only**; a documented table lists every variable (name, purpose, service, secret or not). Startup validation stays as it is (it already refuses the development database passwords in production).
- GitHub Environments mapping is finalized with E12.

## 4. What nobody can verify locally (stated now)

Docker is not running on the development machine and this project has no Linux host, no GPU host and no clean Windows machine. So: **image builds, the Compose stack, the smoke test and the container hardening are verified in CI**; **the Windows service and the systemd unit need a real-host check** (the Windows one can be run by you on a Windows machine, with elevation, which I will not do without your say-so); **GPU in Docker is documented, not verified**. Each story's comment will say which of these applied.

## 5. Consolidated changes if everything is approved

- **Build:** `build` scripts and `tsconfig.build.json` for `apps/api`, `apps/agent` and the worker; `pnpm deploy --prod` for production dependencies. No new dependency.
- **Agent:** `AGENT_HOST_PROC`, `AGENT_HOST_OS_RELEASE`, `AGENT_DISK_PATHS` and container misconfiguration detection (defaults keep today's behaviour).
- **Web:** `output: 'standalone'`; runtime public settings; security headers and CSP (coordinated with the E8 owner).
- **API and worker:** `*_FILE` secret variables.
- **Artifacts:** agent archives (Linux, Windows) with `SHA256SUMS`; WinSW configuration and install scripts; systemd unit and install script; four Dockerfiles (agent, API, worker, web); Compose files (production and development) and the Caddy configuration; a smoke-test script; operator documentation.
- **Not changing:** the identity policy, the read-only rule, the data path, the API contract, the database.

## 6. How the stories change

| Story                                 | Change                                                                                                                |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| E10-1 (SMD-127)                       | This document                                                                                                         |
| E10-2 (SMD-128)                       | Also owns the **production build** of the apps (section 2); archive builder, checksums, attestation (no Authenticode) |
| E10-3, E10-4 (SMD-129, SMD-130)       | WinSW with a virtual account; hardened unit as in 3.4; both need a real-host check                                    |
| E10-5 (SMD-131)                       | The reviewed table of 3.5 and the agent changes; **no `/sys`, no `pid: host`**                                        |
| E10-6 (SMD-132)                       | Misconfiguration detection and host-versus-container tests (inside the story's own CI container where possible)       |
| E10-7, E10-8 (SMD-133, SMD-134)       | Distroless images; web runtime public settings and CSP (coordinated)                                                  |
| E10-9 (SMD-135)                       | Caddy and the two TLS modes; the topology of 3.9                                                                      |
| E10-10 (SMD-136)                      | Environment templates, `*_FILE` secrets, the variable table                                                           |
| E10-11 to E10-13 (SMD-137 to SMD-139) | Unchanged                                                                                                             |

## 7. Suggested batches

1. **Batch 1:** the build for the apps, then E10-2 (agent archive), E10-7 (API and worker images), E10-8 (web image and runtime settings).
2. **Batch 2:** E10-3 (Windows service), E10-4 (systemd), E10-5 and E10-6 (Docker agent and the agent changes).
3. **Batch 3:** E10-9 (Compose and TLS), E10-10 (configuration and secrets), E10-11 (health and smoke test), E10-12 (state, upgrade, rollback), E10-13 (checklist).

## 8. Not covered, on purpose

Windows containers, agent self-update, Kubernetes, a hosting provider, a certificate purchase, multi-host or high-availability layouts, and email or chat notifications.

## 9. Approval requested

1. **Distribution (3.1):** versioned archives with a pinned Node runtime and checksums, built with `tsc` and `pnpm deploy`, no bundler.
2. **Signing (3.2):** checksums and a provenance attestation now, no Authenticode. **Do you have a certificate?**
3. **Windows (3.3):** WinSW with a virtual service account, fallback a dedicated local account after a real-host check.
4. **systemd (3.4):** the hardening table, with `ProtectProc`, `MemoryDenyWriteExecute` and `PrivateDevices` deliberately not set.
5. **Docker agent (3.5):** the necessity table as written (host network namespace, read-only `/host/proc`, per-path read-only disk mounts, one `os-release` file; **no `/sys`, no `pid: host`, never privileged**) and the agent changes it needs.
6. **GPU in Docker (3.6):** opt-in profile, documented and unverified.
7. **TLS (3.7):** Caddy with two modes. **Public internet or private network, and is there a domain?**
8. **Web (3.8):** standalone output with runtime public settings and a report-only CSP first, coordinated with the E8 owner.
9. **Compose (3.9):** the topology and rules as drawn.
10. **Images (3.10) and secrets (3.11):** distroless pinned by digest, SHA and version tags, and the `*_FILE` convention.
