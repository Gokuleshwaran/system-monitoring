# Cross-platform and hardware matrix (E11-10, SMD-150) and the real-host vertical slice (E11-4, SMD-144)

Decision X, hardware available to the owner: Ubuntu 24.04 or 22.04, Debian 12, Windows 11, Windows Server 2022, one NVIDIA GPU host, a Docker host, and a physical machine plus a VM. CI already covers `ubuntu-latest` and `windows-latest` runners (no GPU, no physical hardware). Anything not run on a target below is reported **not verified**.

## 1. The matrix

| Target                    | Kind                | Agent install path                       | Specific checks                                                                                                                                      |
| ------------------------- | ------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ubuntu 24.04              | VM or physical      | Archive + systemd (`install-service.sh`) | Hardened unit starts; `systemd-analyze security`; load average present                                                                               |
| Ubuntu 22.04              | VM                  | Archive + systemd                        | Older systemd: no unit line refused (`status=226/NAMESPACE` or `218/CAPABILITIES` would be a defect)                                                 |
| Debian 12                 | VM                  | Archive + systemd                        | Same; `os-release` name correct                                                                                                                      |
| Windows 11                | Physical            | Archive + Windows Service (WinSW)        | Runs as `NT SERVICE\SmdAgent`; performance counters readable by that account; **DPAPI under that account with a real enrollment**; Event Log entries |
| Windows Server 2022       | VM                  | Archive + Windows Service                | Same; no UI session; service restarts after a crash                                                                                                  |
| NVIDIA GPU host           | Physical, either OS | Archive (native)                         | GPU util, memory, temperature, power against `nvidia-smi`; `gpu_status: supported`; the same host without the driver reports `unsupported`, never 0  |
| Docker host               | Linux               | Docker agent (`docker-agent.md`)         | `host_identity` is the host's; the three refusals; state survives a container replace                                                                |
| Physical machine and a VM | Linux or Windows    | Archive                                  | Host-versus-VM flag (`is_vm`) correct on each                                                                                                        |

## 2. The per-host run (the vertical slice, E11-4)

For each target, in order. Record the commit, the date and the exact result of every step.

1. **Install** from the release archive of the commit: verify `SHA256SUMS`, run the installer, then the service installer. Note anything that needed a manual fix (a defect or a doc gap).
2. **Diagnostics** as the service user: every collector `ok` (GPU `unsupported` without NVIDIA), a sensible `host_identity`.
3. **Accuracy check** (`node infrastructure/loadtest/accuracy-check.mjs`, see `integrity-and-accuracy.md`).
4. **Enroll** against the test stack with an admin-issued token bound to the host's network. The token travels as a file. The machine appears in the dashboard under its real IP.
5. **Run for one hour.** Latest metrics update every few seconds; history shows points; the process explorer lists the top processes; the clock shown is correct.
6. **Alert path:** `node infrastructure/loadtest/burn.mjs 100 400` (more than five minutes above the threshold) opens a CPU alert with a recommendation naming the top processes; an admin can acknowledge it, a viewer cannot; the alert clears after the load stops.
7. **Offline path:** stop the service for more than 45 seconds: the **offline** alert opens; start it: it clears after two healthy cycles.
8. **Restart and reboot:** the service starts at boot without a login; the queue and the credential survive.
9. **Upgrade and rollback** with the next archive (`upgrade-and-rollback.md`): state kept, `current` switched, rollback works.
10. **Uninstall** without `--purge`: state kept; with it: gone.

The dashboard steps (5 to 7) need the frontend of E8; until it is complete, read the same facts through the API and the database.

## 3. Results table (filled in during the consolidated phase)

| Target              | Install | Diagnostics | Accuracy | Enroll  | 1 h run | Alert   | Offline | Reboot  | Upgrade | Uninstall | Defects |
| ------------------- | ------- | ----------- | -------- | ------- | ------- | ------- | ------- | ------- | ------- | --------- | ------- |
| Ubuntu 24.04        | Not run | Not run     | Not run  | Not run | Not run | Not run | Not run | Not run | Not run | Not run   |         |
| Ubuntu 22.04        | Not run | Not run     | Not run  | Not run | Not run | Not run | Not run | Not run | Not run | Not run   |         |
| Debian 12           | Not run | Not run     | Not run  | Not run | Not run | Not run | Not run | Not run | Not run | Not run   |         |
| Windows 11          | Not run | Not run     | Not run  | Not run | Not run | Not run | Not run | Not run | Not run | Not run   |         |
| Windows Server 2022 | Not run | Not run     | Not run  | Not run | Not run | Not run | Not run | Not run | Not run | Not run   |         |
| NVIDIA GPU host     | Not run | Not run     | Not run  | Not run | Not run | n/a     | n/a     | n/a     | n/a     | n/a       |         |
| Docker host         | Not run | Not run     | Not run  | Not run | Not run | Not run | Not run | n/a     | Not run | n/a       |         |
| Physical + VM       | Not run | Not run     | Not run  | Not run | Not run | n/a     | n/a     | n/a     | n/a     | n/a       |         |

## 4. Gaps (stated)

- Open questions carried from E10 are answered here, by a real run: DPAPI under the virtual account with a real enrollment, the Windows counters for that account, GPU in Docker, the manual CPU check.
- The Windows overhead budget (agent CPU and memory on Windows) is still waiting for the owner's decision; until then the Windows overhead is measured and reported, not judged.
- ARM64 archives, Podman and rootless Docker are not in the matrix.
