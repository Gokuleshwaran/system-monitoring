# Data integrity and accuracy verification (E11-6, SMD-146)

Two questions: does the system store exactly what was sent (integrity), and are the numbers the agent reports the numbers of the host (accuracy)?

## 1. Integrity

| Check                                 | How                                                                                                                                                                                           | Pass                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Every acknowledged sample is stored   | A simulator run (`load-and-soak.md`), then the three `count(*)` queries of section 2 there                                                                                                    | Row counts equal `samples.accepted` of the report; none missing, none extra          |
| Duplicates change nothing             | `--duplicate-rate 0.2`: batches are sent twice                                                                                                                                                | `already_accepted` equals the injected duplicates; row counts unchanged              |
| Replays and reordering change nothing | `--reorder-rate 0.2` and an outage with backlog                                                                                                                                               | Same counts; sample times are the original ones (a window sent late keeps its times) |
| Invalid data is refused whole         | `--bad-batch-rate 0.1`                                                                                                                                                                        | Every bad batch answers 400 (counted as expected); no row from it exists             |
| Idempotency across a restart          | Manual: kill a real agent mid-drain (`failure-and-recovery.md`)                                                                                                                               | No duplicate rows; counts match                                                      |
| Identity: the IP is the key           | Simulated machines appear under their documentation addresses only; one agent per address; a second enrollment for a held address is refused (`409`) and audited                              | No `machine_id`, no duplicated machines                                              |
| Units and ranges                      | Spot-check the stored values of a simulated machine against `createMetricModel` for the same seed and times (pure function): CPU 0 to 100, memory used at most total, disk used at most total | Equal to the model within float rounding (real columns)                              |
| Retention and rollups                 | After a soak: the hourly rollups exist for the run, raw data older than the retention is purged, the top-process thinning ran                                                                 | As in `docs/database` retention design                                               |

Any mismatch is S1 (data lost or invented) or S2 (wrong value), with the report file, the SQL output and the commit.

## 2. Accuracy of the agent against the operating system

Run on **each** real host of the matrix (`node infrastructure/loadtest/accuracy-check.mjs`, needs `pnpm build` or `AGENT_DIR` pointing at an extracted archive). It runs `agent diagnostics` and compares, with the OS's own numbers:

| Value             | Compared with                                     | Tolerance                                                 |
| ----------------- | ------------------------------------------------- | --------------------------------------------------------- |
| Host name         | `os.hostname()`                                   | exact                                                     |
| Logical CPU cores | `os.availableParallelism()`                       | exact                                                     |
| RAM total         | `os.totalmem()`                                   | 1%                                                        |
| Process count     | `/proc` (Linux) or `tasklist` (Windows)           | 25% (processes start and stop between reads)              |
| OS version        | `PRETTY_NAME` of `/etc/os-release` (Linux)        | exact; skipped on Windows (compare by hand with `winver`) |
| Primary IPv4      | By hand: `ip route get 1.1.1.1` or `Get-NetRoute` | exact (the check lists it as skipped)                     |

A value the agent could not report fails the row; a value the check cannot read is listed as skipped, not assumed. Exit code 1 if any row failed.

### Live values under a known load

1. Enroll a real agent against the test stack. Note the host's IP and the time.
2. Note the idle level (Task Manager, `top`, `free -m`) for one minute.
3. `node infrastructure/loadtest/burn.mjs 50 120` (about 50% of all logical cores busy for 2 minutes; choose the percent so it is a whole number of cores).
4. During the burn read the OS view (`top`, Task Manager) and, after it, the database:

```sql
select round(avg(cpu_pct)::numeric, 1) as avg_cpu, round(max(cpu_pct)::numeric, 1) as max_cpu
from app.metric_samples_fast
where machine_ip = '<host ip>' and sampled_at between '<burn start>' and '<burn end>';
```

**Pass:** the average during the burn is within 10 percentage points of the OS reading and of the burn's nominal share, and returns to the idle level within one minute after. Memory: compare `mem_used_bytes` of the latest row with `free -b` or Task Manager at the same moment, within 5%. Disk: `used_bytes` and `total_bytes` of a volume against `df -B1` or `Get-Volume` within 1%. Network: transfer a known file (for example 100 MB with `curl`) and compare the byte counters' growth, within 10%. GPU (the NVIDIA host only): compare `nvidia-smi` with the reported utilization and memory within 5 points and 5%.

### Docker agent

The CI job `docker-agent` already compares the container's `host_identity` with the host's own values on a real Linux host (E10-6). On the Docker host of the matrix repeat the check above with the container, once with the reviewed configuration and once deliberately wrong (a bridge network) to see the refusal.

## 3. Gaps (stated)

- The accuracy check and the live procedure have not been run on any real host yet; they are executed in the consolidated phase on the hosts of decision X.
- The check compares identity values; live values (CPU, memory, network) are a manual procedure with a stated tolerance, because the agent's diagnostics do not print live samples.
- Windows OS version and the primary IPv4 are compared by hand.
