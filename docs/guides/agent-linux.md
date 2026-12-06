# Install the agent on Linux (systemd)

**For:** an administrator of the machine. **Time:** about 10 minutes. The agent only reads: it never changes the machine, kills a process or runs a command it receives. Not verified by a second person on a real host yet (see the end).

## What you need

- A 64-bit Linux machine with systemd (tested design targets: Ubuntu 22.04 and 24.04, Debian 12) and root access (only to install).
- The server's address (`https://<domain>`), and permission to monitor this machine.
- An **enrollment token** from a dashboard administrator (admin, Settings, Enrollment tokens): one-time, expiring, tied to the network this machine is in. Save it to a file; it is never typed on a command line.
- If the server uses a private certificate authority: its root certificate file.

## Steps

1. **Download and verify.** Get `smd-agent-<version>-linux-x64.tar.gz` and `SHA256SUMS.linux-x64` from the release. In the same folder run `sha256sum -c SHA256SUMS.linux-x64`; it must say `OK`. If not, download again; do not install.
2. **Extract:** `tar -xzf smd-agent-<version>-linux-x64.tar.gz && cd smd-agent-<version>-linux-x64`.
3. **Install the program:** `sudo ./install/install.sh`. It checks every file against `MANIFEST.sha256` first (nothing is installed if one differs) and lays the program out under `/opt/smd-agent/versions/<version>` with `current` pointing at it. It starts nothing.
4. **Set the server address:** `sudo $EDITOR /etc/smd-agent/agent.env`. Set `API_BASE_URL=https://<domain>` (must be https). For a private authority also set `AGENT_CA_FILE=/path/to/root.crt`.
5. **Put the token in a file** only you and root can read: `umask 077; printf '%s' '<paste the token>' > ./token` (the token is never in your shell history if you paste it into an editor instead).
6. **Install the service and enroll:** `sudo ./install/install-service.sh --enroll-token-file ./token`. It runs the enrollment as the service user, and only installs and starts the service if enrollment succeeded. Then delete the token file: `shred -u ./token` (or `rm`).
7. **Check:** `systemctl is-active smd-agent` prints `active`; `journalctl -u smd-agent -n 30` shows `Agent started`; within a minute the machine appears in the dashboard inventory under its IP address.

## What it did to your machine

A system user `smd-agent` (no shell, no home); `/var/lib/smd-agent` (queue and credential, mode 0700); `/etc/smd-agent/agent.env`; the unit `smd-agent.service` with a strict sandbox (no new privileges, no capabilities, read-only file system apart from its state directory). Details: `docs/packaging/native-services.md`.

## Check it any time

`sudo -u smd-agent /opt/smd-agent/current/runtime/node /opt/smd-agent/current/app/dist/index.js diagnostics` prints every collector's status (the GPU says `unsupported` on a machine without an NVIDIA GPU: that is normal), the detected IP and the host values the agent would report.

## Upgrade, roll back, remove

- **Upgrade:** download and verify the next archive, extract it, `sudo ./install/install.sh`, then `sudo systemctl restart smd-agent`. The configuration, queue and credential are kept.
- **Roll back:** `sudo ln -sfn /opt/smd-agent/versions/<old> /opt/smd-agent/current && sudo systemctl restart smd-agent`.
- **Remove the service:** `sudo ./install/uninstall-service.sh`. **Remove the program, keeping the data:** `sudo ./install/uninstall.sh`. **Remove everything:** `sudo ./install/uninstall.sh --purge` (this loses the credential: the machine must be enrolled again with a new token).

More: `docs/packaging/upgrade-and-rollback.md`.

## If something goes wrong

See [troubleshooting.md](troubleshooting.md). Common ones: the checksum differs (download again); `Permission denied` on `install.sh` (the archive was repacked: `chmod +x install/*.sh`); enrollment refused (token used, expired, or this machine's IP is outside the token's network: ask for a new token for the right network); a certificate error (set `AGENT_CA_FILE`).

## Not verified

The steps follow the scripts that CI runs on a Linux runner. A person other than the author has **not** yet followed this guide on a real host, and other systemd versions and SELinux or AppArmor policies have not been tried.
