---
name: monitoring-agent
description: Use when designing or implementing the Windows/Linux TypeScript monitoring agent, collectors, scheduling, queue, enrollment, or packaging.
---

# Monitoring agent skill

## Scope

Build one TypeScript agent codebase with platform adapters for Windows and Linux. It monitors authorized physical machines and VMs. Keep host collection separate from transport, queue, scheduling, security, and lifecycle code.

## Identity and enrollment

- The agent reports one primary IPv4 from the default-route interface (loopback, link-local, container/virtual/VPN ignored; admin may override the interface). IPv6 is deferred.
- Machine identity is the reported IP address and is the database primary key. Do not generate or send a `machine_id`.
- A separate `agent_id` may identify an installation/credential for authentication and audit; it is not the machine identity.
- Approved policy: if the IP changes, the backend creates a new machine record and re-associates the agent (audited); old IP history remains unchanged. One active agent per IP; reinstall/credential loss = admin revokes and issues a new one-time enrollment token.
- Do not trust an IP claim as authentication. Authenticate the agent independently and enforce enrollment authorization on the backend.
- Do not automatically reassign an agent or claim an existing IP without a defined authorization flow.

## Collectors

Target metrics:
- CPU utilization and topology.
- Memory totals/used/available.
- GPU metrics where hardware, drivers, and OS permit.
- Disk capacity and usage.
- Network interfaces and byte counters.
- System/OS/uptime information.
- Top CPU/RAM processes and full process inventory.

Use platform-specific collectors behind common interfaces. Treat unsupported values as unavailable/null with explicit capability metadata, never as zero. Handle permissions and partial failures gracefully.

## Approved default intervals (server-configurable within floor/ceiling limits)

- CPU/RAM: 2 seconds.
- GPU/slower metrics: 5 seconds.
- Metric transmission batches: 5 seconds.
- Heartbeat: 15 seconds.
- Top processes: 5 seconds.
- Full process inventory: 30 seconds.
- Per-device detail (disks, network interfaces, GPUs): 30 seconds (scalar totals stay at 5 seconds).

Configuration is delivered via heartbeat. GPU support in release 1 is NVIDIA only (NVML/nvidia-smi); other vendors report unsupported. Self-update is out of release 1.

## Reliability

- Buffer unsent data in SQLite.
- Preserve sample timestamps during offline replay.
- Bounded queue (default 100 MB or 24h); on overflow drop oldest raw samples and record a counted gap. Backoff is exponential with jitter, capped at 5 minutes.
- Use unique batch IDs/sequence information for idempotent backend ingestion.
- Remove/acknowledge queue entries only after the backend confirms acceptance.
- Handle clock skew, counter resets, network changes, and out-of-order batches.

## Security and privacy

- HTTPS only.
- Protect credentials using OS credential facilities or Docker secrets.
- Never log secrets.
- Do not collect command-line arguments, environment variables, or user content by default.
- Read-only monitoring only; no process termination, shell command execution, file deletion, or remediation.

## Packaging

- Native Windows Service and Linux systemd service are target deployment paths.
- Docker agent path is for Linux hosts only (approved), with read-only /proc and /sys mounts, non-root user, no privileged mode. Windows containers are out of scope.
- Docker Desktop Linux containers do not automatically provide complete Windows host visibility; recommend native Windows service for Windows host monitoring.
- Distinguish host metrics from container metrics.
- Do not use privileged mode or broad host mounts without a reviewed necessity and explicit approval.

## Tests

Test collectors with platform mocks/fixtures, permission failures, missing GPU, multiple interfaces, IP change, offline queue, retry, duplicate batch, and graceful shutdown.
