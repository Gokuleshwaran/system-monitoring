# Install the agent on Windows (Windows Service)

**For:** an administrator of the machine. **Time:** about 10 minutes. The agent only reads: it never changes the machine or runs a command it receives. The release has **no code-signing certificate**: the scripts are unsigned and you run them with an explicit execution-policy bypass. Not verified by a second person on a real host yet (see the end).

## What you need

- Windows 11 or Windows Server 2022 (64-bit) and an administrator account (only to install the service).
- The server's address (`https://<domain>`) and permission to monitor this machine.
- An **enrollment token** from a dashboard administrator (admin, Settings, Enrollment tokens): one-time, expiring, tied to the network this machine is in. Save it in a text file; it is never typed on a command line.
- If the server uses a private certificate authority: its root certificate file.

## Steps

1. **Download and verify.** Get `smd-agent-<version>-windows-x64.zip` and `SHA256SUMS.windows-x64`. In PowerShell: `(Get-FileHash .\smd-agent-<version>-windows-x64.zip -Algorithm SHA256).Hash`; compare it (ignoring case) with the line for the zip in `SHA256SUMS.windows-x64`. If it differs, download again; do not install.
2. **Extract** the zip (`Expand-Archive`), and open PowerShell in the extracted folder.
3. **Install the program:** `powershell -ExecutionPolicy Bypass -File .\install\install.ps1`. It checks every file against `MANIFEST.sha256` first and lays the program out under `%ProgramFiles%\SmdAgent\versions\<version>` with a `current` junction. It starts nothing.
4. **Set the server address:** `notepad $env:ProgramData\SmdAgent\config\agent.env`; set `API_BASE_URL=https://<domain>` (must be https). For a private authority also set `AGENT_CA_FILE=C:\path\root.crt`.
5. **Save the token** to a file, for example `.\token`, in a folder only you can read.
6. **Install the service and enroll** (open PowerShell **as Administrator**): `powershell -ExecutionPolicy Bypass -File .\install\install-service.ps1 -EnrollTokenFile .\token`. It enrolls as the service account (so the credential is protected for that account with DPAPI) and installs the service only if enrollment succeeded. Delete the token file afterwards.
7. **Check:** `Get-Service SmdAgent` shows `Running` (account `NT SERVICE\SmdAgent`); `%ProgramData%\SmdAgent\logs` has the service logs; the Application event log has `SmdAgent` entries; within a minute the machine appears in the dashboard under its IP.

## What it did to your machine

A service `SmdAgent` running as the virtual account `NT SERVICE\SmdAgent` (not LocalSystem, no password), added to the **Performance Monitor Users** group; read access to the program folder; modify access only to `queue`, `credentials` and `logs` under `%ProgramData%\SmdAgent`. Start is automatic (delayed); on failure it restarts after 10, 30 and 60 seconds. Details: `docs/packaging/native-services.md`.

## Check it any time

`& "$env:ProgramFiles\SmdAgent\current\runtime\node.exe" "$env:ProgramFiles\SmdAgent\current\app\dist\index.js" diagnostics` prints each collector's status (the GPU is `unsupported` without an NVIDIA GPU: normal) and the host values.

## Upgrade, roll back, remove

- **Upgrade:** download and verify the next zip, extract, run `install.ps1` (it switches the `current` junction), then `Restart-Service SmdAgent`. Settings, queue and credential are kept.
- **Roll back:** remove the `current` junction and recreate it to the previous version (`New-Item -ItemType Junction -Path current -Target versions\<old>`), then `Restart-Service SmdAgent`.
- **Remove the service:** (elevated) `.\install\uninstall-service.ps1`. **Remove the program, keeping the data:** `.\install\uninstall.ps1`. **Remove everything:** `.\install\uninstall.ps1 -Purge` (the credential is lost; enroll again with a new token).

## If something goes wrong

See [troubleshooting.md](troubleshooting.md). Common ones: the script is blocked (use the `-ExecutionPolicy Bypass` form, or `Unblock-File`); "run elevated" (only the service step needs administrator rights); enrollment failed and no service was installed (read the printed log tail: a used or expired token, an IP outside the token's network, or an untrusted certificate; fix and run the service step again); counters report permission errors (the account must be in Performance Monitor Users).

## Not verified

CI runs these scripts on a Windows runner: the service installs as `NT SERVICE\SmdAgent`, starts the agent and refuses cleanly without a credential. **Not verified:** a successful enrollment under this account (so DPAPI for it), the Windows performance counters for that account on a real host, and a walkthrough of this guide by someone other than the author. If DPAPI fails, the fallback (decision W) is a dedicated local account.
