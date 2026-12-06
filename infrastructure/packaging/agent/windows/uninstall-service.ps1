# Stops and removes the agent's Windows Service (E10-3). Does not remove the program, the configuration or the state:
# use uninstall.ps1 for that. Run from an elevated PowerShell.
param(
  [string]$InstallRoot = (Join-Path $env:ProgramFiles 'SmdAgent')
)
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this from an elevated PowerShell.'
}

$serviceName = 'SmdAgent'
$serviceDir = Join-Path $InstallRoot 'service'
$wrapper = Join-Path $serviceDir 'SmdAgent.exe'
if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
  if (Test-Path $wrapper) {
    & $wrapper stop 2>&1 | Out-Null
    & $wrapper uninstall 2>&1 | Out-Null
  } else {
    & sc.exe stop $serviceName | Out-Null
    & sc.exe delete $serviceName | Out-Null
  }
  for ($i = 0; $i -lt 30 -and (Get-Service -Name $serviceName -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
}
& net.exe localgroup 'Performance Monitor Users' "NT SERVICE\$serviceName" /delete 2>&1 | Out-Null
if (Test-Path $serviceDir) { Remove-Item -Recurse -Force $serviceDir }
Write-Host 'Removed the SmdAgent service.'
