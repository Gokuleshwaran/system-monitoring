# Dashboard user guide

**For:** people who watch machines (viewers) and administrators. **Status:** written from the approved dashboard design (`docs/frontend/design.md`) and the API; the dashboard itself (epic E8) is still being completed, so **every screen name here must be checked against the finished interface before this guide is called final** (the terminology check of story E12-17). Nothing here has been tested against the final UI.

## 1. What the dashboard is, and is not

It shows the state of the machines you are allowed to monitor: CPU, memory, GPU (NVIDIA only), disks, network, system details and processes, history, alerts and recommendations. It is **read-only**: it never kills a process, changes a setting on a machine or runs anything on it. Recommendations are advice with the evidence behind them.

## 2. Signing in and roles

Sign in with your account. **Viewers** see everything; **administrators** can also issue enrollment tokens, manage agents and acknowledge alerts. If you sign in and see no access, you have no role yet: ask an administrator (`docs/guides/server-deployment.md` section 5).

## 3. Reading the inventory

Machines are listed and selected **by IP address**; that is their identity. A machine that changes its IP address appears as a **new** machine; the old one stays, marked stale, and its history stays with it (nothing is merged). Each row shows the status:

| Status                 | Meaning                                                                                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Online                 | Heartbeats and data are arriving                                                                                                 |
| Stale or offline       | Nothing has arrived for more than 45 seconds: the numbers shown are the last known, with their age; an **offline** alert opens   |
| Not reporting a metric | A metric the machine cannot report (for example the GPU on a machine without an NVIDIA GPU) shows as **unavailable**, never as 0 |

The **last updated** time is always shown; the page refreshes about every 5 seconds and pauses while the tab is hidden.

## 4. A machine

Latest values and a header with name, OS, hardware and the agent version; charts for CPU, memory, disk, network and GPU over 15 minutes, 1, 6, 24 hours, 7 or 30 days (long ranges are averaged by the server, so short spikes flatten as the range grows); the **process explorer** with the top processes by CPU and memory and the full list (names and resource use only: never command lines or users); the alerts and recommendations of that machine.

## 5. Alerts and recommendations

An alert opens when a condition holds for a sustained time (for example CPU above a threshold for five minutes) or a machine goes offline; it can escalate from warning to critical and clears itself when the condition ends for long enough. Each alert has a **recommendation**: what was seen, the top processes or the disk estimate behind it, and a plain next step. **Acknowledging** an alert records that someone has seen it (administrators only); it does not close it and nothing is sent anywhere: alerts are shown in the dashboard only. Alert rules are shown read-only.

## 6. Administrator tasks

- **Enroll a machine:** Settings, Enrollment tokens, issue a token for the machine's network (the CIDR it may claim). The token is shown **once**; copy it into the file the install guide asks for. It expires and works once.
- **Rotate a credential:** ask an agent to rotate; it generates a new credential itself and the old one stops working after a short grace period (10 minutes).
- **Revoke an agent:** takes effect at once (the agent is refused on its next call). To bring the machine back, issue a new token and enroll again.
- **Look at the audit log:** who did what and what was refused (admins only).

## 7. Reading it correctly

Gaps in a chart mean no data arrived (the agent was off, offline or the metric unavailable), not zero. A machine whose agent was reinstalled shows a gap, then continues. The server keeps detailed history for 30 days.

## 8. If something looks wrong

[troubleshooting.md](troubleshooting.md). Report what you saw with the time and the machine's IP.
