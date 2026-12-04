# Collector implementation approach (E4-1, Jira SMD-35, decision G)

> **Status: approved 2026-12-04 (Option 1, hybrid).** Budget on Windows is 3% of one core and 160 MB; Linux keeps 2% and 100 MB (to be confirmed by the CI smoke measurement). The allow-list in section 6 is approved as written. Recorded in `.claude/OPEN_DECISIONS.md`, section O. This document follows the format in CLAUDE.md section 13.

## 1. Agreed baseline

- One TypeScript agent with a Windows adapter and a Linux adapter behind one collector interface. Read-only. Unavailable or denied metrics are `null` with capability metadata, never `0`. A failing collector never stops the others.
- Default intervals: CPU/RAM 2 s; GPU and other slow scalars 5 s; top processes 5 s; full inventory 30 s; per-device detail 30 s.
- Budget proposed in the epic: under **2% of one CPU core** and under **100 MB RAM** at default intervals, "to be measured, not assumed".
- Every external command is a fixed, allow-listed binary with fixed arguments and a timeout. No command line, environment, user or path data is collected. Every new npm dependency needs the user's approval before installation.

## 2. Decisions still open

1. Windows process, disk and network data source (the budget cannot be met with PowerShell; section 4).
2. The overhead budget for Windows.
3. GPU source (`nvidia-smi` or an NVML binding).
4. Whether any npm dependency is justified (none is needed by the recommendation).

## 3. Source per metric group and the permissions needed

Everything below runs as the agent's normal, non-elevated account.

| Group                            | Linux                                                                                                                                                            | Windows                                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CPU % and topology               | `/proc/stat` (deltas), `/proc/cpuinfo`, `/sys/devices/system/cpu`. World-readable.                                                                               | `os.cpus()` times (deltas) and `os.availableParallelism()`. No shell, no permission.                                                                                                    |
| RAM                              | `/proc/meminfo` (`used = MemTotal - MemAvailable`).                                                                                                              | `os.totalmem()` / `os.freemem()` (free is the available physical memory).                                                                                                               |
| System details                   | `os.hostname()`, `os.release()`, `os.arch()`, `os.uptime()`, `/etc/os-release`; VM flag from the `hypervisor` flag in `/proc/cpuinfo`.                           | The same `node:os` calls; VM flag from one CIM query (`Win32_ComputerSystem`) at start, `null` if it fails.                                                                             |
| Disk capacity                    | `/proc/mounts` filtered to `/dev/*` plus `fs.statfs`.                                                                                                            | `fsutil fsinfo drives` (works non-elevated, measured) and `fs.statfs` per fixed drive; `fsutil fsinfo drivetype` to exclude removable and network drives.                               |
| Disk I/O                         | `/proc/diskstats`.                                                                                                                                               | CIM `Win32_PerfRawData_PerfDisk_PhysicalDisk` in the PowerShell host (about 25 ms CPU per call).                                                                                        |
| Network counters                 | `/proc/net/dev`.                                                                                                                                                 | Scalar totals: `netstat -e` (9 ms CPU). Per interface: `Get-NetAdapterStatistics` in the host at 30 s (locale independent).                                                             |
| Network addresses, default route | `os.networkInterfaces()` and `/proc/net/route`.                                                                                                                  | `os.networkInterfaces()` and `Get-NetRoute -DestinationPrefix 0.0.0.0/0` in the host, every 60 s.                                                                                       |
| Processes                        | `/proc/<pid>/stat` and `statm` only (name from `comm`, CPU ticks, resident pages). A `hidepid` mount hides other users' processes: counted as skipped, not zero. | `[Diagnostics.Process]::GetProcesses()` in the host (name, id, CPU time, working set; start time only in the 30 s inventory). Protected processes that deny access give `null` CPU/RAM. |
| GPU (NVIDIA only)                | `nvidia-smi` with a fixed query. Needs the NVIDIA driver; any user.                                                                                              | The same binary in `%SystemRoot%\System32`.                                                                                                                                             |

## 4. Measurements

Method: `apps/agent/spikes/windows-overhead.mjs` (not shipped, not built) ran the real default schedule for 10 minutes per approach: CPU/RAM 2 s, network and GPU 5 s, process listing 5 s (one listing feeds both top-N and inventory), devices 30 s. Machine: a Windows 11 laptop (6 cores, 12 threads, 332 processes, an NVIDIA RTX 3050), 2026-12-04, no other load.

| Approach                                                                                                                                                 | CPU, share of one core                                         | Peak memory                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------- |
| A. Start PowerShell for every cycle                                                                                                                      | **38.4%**                                                      | node 40 MB + child up to 141 MB |
| B. One persistent PowerShell host for everything                                                                                                         | **4.1%**                                                       | node 40 MB + host 155 MB        |
| C. Hybrid: `node:os` for CPU/RAM, native executables for scalar network and GPU, one persistent host only for processes, disk I/O and per-interface data | **3.0%** (node 0.24, host 1.73, native executables about 1.04) | node 40 MB + host 156 MB        |

Per-call CPU: `netstat -e` 9 ms; `route print` 44 ms; `netsh interface ipv4 show subinterfaces` 64 ms; `nvidia-smi` query 30 ms; in-host process listing 33 ms (49 ms with start time); CIM disk counters 25 ms. Rejected as too costly: `tasklist` (750 ms) and `typeperf` (212 ms).

Two reductions measured separately (short runs, not a repeat of the 10-minute run):

- `nvidia-smi ... -l 5` (one long-lived process) costs **0.10%** of a core instead of about 0.6% for a spawn every 5 s, at about 18 MB of memory.
- Forcing a garbage collection after each process listing keeps the host at **about 76 MB** (it grew to 95 MB without it; the 156 MB peak above also includes CIM modules and the inventory).

Expected for the recommended shape (C with both reductions): about **2.5% of a core** and **130 to 155 MB** in total. This is an estimate to be confirmed by the 60-second smoke runs and a repeat of the 10-minute run once the collectors exist.

**Not measured, and why:**

- Linux: Docker was not running on the development machine. `apps/agent/spikes/linux-overhead.mjs` is ready; its numbers will come from the Ubuntu CI smoke job (E4 CI step). The expectation is a few `/proc` reads per cycle with no child process, so well inside 2%.
- The `systeminformation` library: installing it needs approval, and it builds shell command strings, which conflicts with the fixed-command rule unless it is wrapped.

## 5. Options for the open decisions

Windows data source and budget:

- **Option 1 (recommended): hybrid C, Windows budget 3% of a core and 160 MB.** No new dependency; every external command is fixed. The 2%/100 MB budget stays for Linux (to be confirmed by measurement).
- **Option 2: keep 2% and 100 MB on Windows with a native binding** (for example `koffi`, MIT) calling the Windows APIs for process and counter data. Removes PowerShell, but adds a native dependency that needs approval, per-platform binaries and supply-chain review.
- **Option 3: keep the budget with a small compiled helper.** Adds a binary to build, sign and ship (E10), and a second language to maintain.

GPU:

- **Recommended: `nvidia-smi` loop mode** (fixed query, kill and restart if no line arrives within 15 s). No dependency. An NVML binding is a native dependency for no gain in release 1.

Dependencies: **none** for the recommended approach.

## 6. External commands (the full allow-list for the recommendation)

All run from an absolute path under `%SystemRoot%\System32`, with no shell, fixed arguments, no input from payloads or config, and a timeout. Output is parsed by a strict parser; unexpected output means "unavailable for this cycle".

| Command                                                                                                           | Fixed arguments                                                                                                                                | Timeout                                              |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `powershell.exe` (one persistent host, scripts are constants in the agent)                                        | `-NoProfile -NonInteractive -Command -`                                                                                                        | 10 s per call; the host is restarted after a timeout |
| `nvidia-smi` (`%SystemRoot%\System32\nvidia-smi.exe` on Windows; `/usr/bin`, `/usr/local/bin` or `/bin` on Linux) | `--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,driver_version --format=csv,noheader,nounits -l 5` | restart if silent for 15 s                           |
| `netstat.exe`                                                                                                     | `-e`                                                                                                                                           | 5 s                                                  |
| `fsutil.exe`                                                                                                      | **not used.** Volumes come from the persistent PowerShell host (`Win32_LogicalDisk`), so one command fewer is needed.                          | n/a                                                  |

Linux needs no external command except `nvidia-smi` (same query).

> **Implementation note (E4-13, E4-12):** the `nvidia-smi` query gained `index`, `name`, `power.draw` and `driver_version` (needed for per-device samples, `gpu_power_w` and the heartbeat capabilities; `memory.total` is read but not reported) and `fsutil` was dropped. The programs that run are unchanged or fewer; only the fixed, read-only `nvidia-smi` field list is longer. Both changes are called out in the E4 report for the approver.

## 7. Dependency review

| Package             | Use                  | License | Maintenance               | Decision                                      |
| ------------------- | -------------------- | ------- | ------------------------- | --------------------------------------------- |
| none                | recommended approach | n/a     | n/a                       | n/a                                           |
| `systeminformation` | considered           | MIT     | active                    | not recommended (shell strings), not measured |
| `koffi`             | Option 2 only        | MIT     | active, prebuilt binaries | only with your approval                       |

Approver for any dependency: the product owner (the user).

## 8. Recommendation and the approval requested

Approve Option 1 (hybrid, Windows budget 3% of a core and 160 MB, GPU through `nvidia-smi` loop mode, no dependencies) and the allow-list in section 6. On approval I will record it in `.claude/OPEN_DECISIONS.md` and start E4-6 and E4-9 to E4-15 with the measurements above as the acceptance baseline.

## 9. Measured with the implementation (Windows, 2026-12-04)

The real agent (`agent smoke 160`, default intervals, this host: 12 logical CPUs, about 330 processes, one NVIDIA GPU) was measured between 61 s and 151 s, so the one-time start-up cost is excluded.

| Part                                              | CPU, share of one core | Memory (working set)                             |
| ------------------------------------------------- | ---------------------- | ------------------------------------------------ |
| Agent (Node.js)                                   | 0.35%                  | 45 to 57 MB                                      |
| PowerShell host (processes, disk I/O, interfaces) | 2.8%                   | 99 to 125 MB                                     |
| `nvidia-smi` loop process                         | 0.05%                  | 12 to 32 MB                                      |
| **Total**                                         | **3.2%**               | **about 156 MB steady, 214 MB peak at start-up** |

- The first minute costs more: the PowerShell host loads its modules once (5.3 s of CPU in the first 61 s).
- The first implementation returned process objects and cost 7.4% of a core in total. Building a text table instead cut the process query from 184 ms to 62 ms of CPU per call (119 ms with start times) and is what brought the total to 3.2%.
- **Against the approved Windows budget (3% of a core, 160 MB): CPU is 0.2 points over and memory peaks above the limit during start-up (steady state is inside it).** This is reported as a finding, not hidden. Options if it matters: raise the Windows budget to 3.5% and 220 MB; or lengthen the Windows top-process interval to 10 s (about 0.6 points less); or recycle the host sooner. Nothing was changed without approval.
- Linux has not been measured on real hardware; the CI smoke job (`agent-smoke`) runs the same collectors on `ubuntu-latest` and `windows-latest` but does not record overhead.
