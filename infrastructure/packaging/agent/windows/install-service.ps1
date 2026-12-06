# Installs and starts the agent as a Windows Service (E10-3, decision W). Run from an ELEVATED PowerShell, after
# install.ps1; elevation is needed only for this step. The service runs as the virtual account NT SERVICE\SmdAgent
# (no password, not LocalSystem), a member of "Performance Monitor Users", with write access only to the agent's own
# data directories. The wrapper is WinSW; lifecycle events go to the Windows Event Log (source SmdAgent), the service's
# own output to files in the logs directory.
#
#   install-service.ps1 [-EnrollTokenFile <file>] [-NoStart]
#
#   -EnrollTokenFile  enroll this machine first. The file holds the one-time enrollment token (never a command-line
#                     value); it is copied to a file only the service account and administrators can read, used, and removed.
#                     Enrollment runs AS the service account, so the credential is protected (DPAPI) for it.
param(
  [string]$InstallRoot = (Join-Path $env:ProgramFiles 'SmdAgent'),
  [string]$DataRoot = (Join-Path $env:ProgramData 'SmdAgent'),
  [string]$EnrollTokenFile,
  [switch]$NoStart
)
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this from an elevated PowerShell (administrator rights are needed only to install the service).'
}

$here = Split-Path -Parent $PSScriptRoot
$current = Join-Path $InstallRoot 'current'
if (-not (Test-Path (Join-Path $current 'runtime\node.exe'))) { throw 'The agent is not installed under this root (run install.ps1 first).' }
$configFile = Join-Path $DataRoot 'config\agent.env'
if (-not (Test-Path $configFile)) { throw "$configFile is missing (install.ps1 creates it from the template)." }
$wrapperSource = Join-Path $here 'service\SmdAgent.exe'
if (-not (Test-Path $wrapperSource)) { throw 'service\SmdAgent.exe is missing: this archive was built without the service wrapper.' }
$template = Get-Content (Join-Path $PSScriptRoot 'SmdAgent.xml.template') -Raw

$serviceName = 'SmdAgent'
$account = "NT SERVICE\$serviceName"
$serviceDir = Join-Path $InstallRoot 'service'
$wrapper = Join-Path $serviceDir 'SmdAgent.exe'
$logDir = Join-Path $DataRoot 'logs'

function Escape-Xml([string]$text) { [Security.SecurityElement]::Escape($text) }

# The service's environment is the agent's settings file (KEY=VALUE lines) plus the paths of this layout.
function Get-EnvXml {
  $values = [ordered]@{}
  foreach ($line in Get-Content $configFile) {
    if ($line -match '^\s*([A-Z][A-Z0-9_]*)=(.*)$') { $values[$Matches[1]] = $Matches[2].Trim() }
  }
  $values['ProgramData'] = Split-Path -Parent $DataRoot
  $values['AGENT_QUEUE_DIR'] = Join-Path $DataRoot 'queue'
  ($values.GetEnumerator() | Where-Object { $_.Value -ne '' } | ForEach-Object {
    "  <env name=""$(Escape-Xml $_.Key)"" value=""$(Escape-Xml $_.Value)""/>"
  }) -join "`r`n"
}

function Write-ServiceConfig([string]$arguments, [bool]$recovery) {
  $recoveryXml = ''
  if ($recovery) {
    $recoveryXml = @'
  <onfailure action="restart" delay="10 sec"/>
  <onfailure action="restart" delay="30 sec"/>
  <onfailure action="restart" delay="60 sec"/>
  <resetfailure>1 hour</resetfailure>
'@
  }
  $xml = $template.Replace('@@CURRENT@@', (Escape-Xml $current)).Replace('@@ARGUMENTS@@', (Escape-Xml $arguments)).
    Replace('@@LOGPATH@@', (Escape-Xml $logDir)).Replace('@@ENV@@', (Get-EnvXml)).Replace('@@RECOVERY@@', $recoveryXml)
  [IO.File]::WriteAllText((Join-Path $serviceDir 'SmdAgent.xml'), $xml, (New-Object Text.UTF8Encoding($false)))
}

function Invoke-Wrapper([string]$command) {
  & $wrapper $command | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "SmdAgent.exe $command failed (exit $LASTEXITCODE)" }
}

function Remove-ExistingService {
  if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
    & $wrapper stop 2>&1 | Out-Null
    & $wrapper uninstall 2>&1 | Out-Null
    for ($i = 0; $i -lt 30 -and (Get-Service -Name $serviceName -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 1 }
  }
}

# The account, the group and the permissions: the least the agent needs.
function Set-ServiceAccess {
  & sc.exe config $serviceName obj= $account | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "could not set the service account $account" }
  & sc.exe sidtype $serviceName unrestricted | Out-Null
  & net.exe localgroup 'Performance Monitor Users' $account /add 2>&1 | Out-Null   # 2 = already a member
  & icacls.exe $InstallRoot /grant "${account}:(OI)(CI)RX" /T /C | Out-Null
  foreach ($dir in 'queue', 'credentials', 'logs') {
    & icacls.exe (Join-Path $DataRoot $dir) /grant "${account}:(OI)(CI)M" /C | Out-Null
  }
  & icacls.exe (Join-Path $DataRoot 'config') /grant "${account}:(OI)(CI)RX" /C | Out-Null
}

New-Item -ItemType Directory -Force -Path $serviceDir, $logDir | Out-Null
Remove-ExistingService
Copy-Item -Force $wrapperSource $wrapper

if ($EnrollTokenFile) {
  if (-not (Test-Path $EnrollTokenFile)) { throw "The token file $EnrollTokenFile does not exist." }
  $tokenCopy = Join-Path $DataRoot 'config\enrollment.token'
  try {
    Copy-Item -Force $EnrollTokenFile $tokenCopy
    & icacls.exe $tokenCopy /inheritance:r /grant:r "BUILTIN\Administrators:F" "${account}:R" | Out-Null
    # A temporary registration WITHOUT recovery actions: a failed enrollment must not be restarted with a used token.
    Write-ServiceConfig ('"' + (Join-Path $current 'app\dist\index.js') + '" enroll --token-file "' + $tokenCopy + '"') $false
    Invoke-Wrapper 'install'
    Set-ServiceAccess
    Write-Host 'Enrolling as the service account ...'
    Start-Service -Name $serviceName
    for ($i = 0; $i -lt 90 -and (Get-Service -Name $serviceName).Status -ne 'Stopped'; $i++) { Start-Sleep -Seconds 1 }
    $enrolled = Test-Path (Join-Path $DataRoot 'credentials\credential.dpapi')
    $tail = Get-ChildItem $logDir -Filter 'SmdAgent*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
    Remove-ExistingService
    if (-not $enrolled) {
      if ($tail) { Get-Content $tail.FullName -Tail 15 | ForEach-Object { Write-Host "  $_" } }
      throw 'Enrollment failed; the service was not installed. See the lines above and the log directory.'
    }
    Write-Host 'Enrolled.'
  } finally {
    Remove-Item -Force $tokenCopy -ErrorAction SilentlyContinue
  }
}

Write-ServiceConfig ('"' + (Join-Path $current 'app\dist\index.js') + '"') $true
Invoke-Wrapper 'install'
Set-ServiceAccess
if ($NoStart) {
  Write-Host "The service $serviceName is installed (not started). Start it with: Start-Service $serviceName"
} else {
  Start-Service -Name $serviceName
  Write-Host "The service $serviceName is installed and started. Events: Event Viewer, Application log, source $serviceName. Logs: $logDir"
}
