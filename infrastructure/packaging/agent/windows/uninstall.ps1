# Removes the agent program on Windows (E10-2). Keeps the configuration, the queue and the credential unless -Purge.
param(
  [string]$InstallRoot = (Join-Path $env:ProgramFiles 'SmdAgent'),
  [string]$DataRoot = (Join-Path $env:ProgramData 'SmdAgent'),
  [switch]$Purge
)
$ErrorActionPreference = 'Stop'

$service = Get-Service -Name 'SmdAgent' -ErrorAction SilentlyContinue
if ($service -and $service.Status -eq 'Running') { throw 'The SmdAgent service is running. Stop it first: Stop-Service SmdAgent' }

$current = Join-Path $InstallRoot 'current'
if (Test-Path $current) { (Get-Item $current).Delete() }
if (Test-Path $InstallRoot) { Remove-Item -Recurse -Force $InstallRoot }
if ($Purge) {
  if (Test-Path $DataRoot) { Remove-Item -Recurse -Force $DataRoot }
  Write-Host 'Removed the program, the configuration, the queue, the credential and the logs.'
} else {
  Write-Host "Removed the program. Kept $DataRoot (use -Purge to remove it)."
}
