# Lays out the agent on Windows (E10-2). Run from the extracted archive. Needs elevation only because the default
# program directory is under Program Files. Does not start a service and does not enroll.
# Parameters let a test use other directories.
param(
  [string]$InstallRoot = (Join-Path $env:ProgramFiles 'SmdAgent'),
  [string]$DataRoot = (Join-Path $env:ProgramData 'SmdAgent'),
  [switch]$Force
)
$ErrorActionPreference = 'Stop'

$here = Split-Path -Parent $PSScriptRoot
$manifest = Join-Path $here 'MANIFEST.sha256'
if (-not (Test-Path $manifest)) { throw 'MANIFEST.sha256 is missing: is this an extracted archive?' }

Write-Host 'Verifying the files against MANIFEST.sha256 ...'
foreach ($line in Get-Content $manifest) {
  if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { throw "Bad manifest line." }
  $file = Join-Path $here ($Matches[2] -replace '/', '\')
  if (-not (Test-Path $file)) { throw "The archive does not match its manifest (missing $($Matches[2])). Nothing was installed." }
  if ((Get-FileHash -Algorithm SHA256 $file).Hash.ToLower() -ne $Matches[1]) {
    throw "The archive does not match its manifest (changed $($Matches[2])). Nothing was installed."
  }
}

$version = (Get-Content (Join-Path $here 'VERSION') -Raw).Trim()
$target = Join-Path $InstallRoot "versions\$version"
if ((Test-Path $target) -and -not $Force) { throw "Version $version is already installed at $target (use -Force to replace it)." }

New-Item -ItemType Directory -Force -Path (Join-Path $InstallRoot 'versions') | Out-Null
$staging = "$target.new"
if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
New-Item -ItemType Directory -Force -Path $staging | Out-Null
foreach ($item in 'runtime', 'app', 'VERSION', 'NODE_VERSION', 'MANIFEST.sha256') {
  $source = Join-Path $here $item
  if (Test-Path $source) { Copy-Item -Recurse -Force $source $staging }
}
if (Test-Path $target) { Remove-Item -Recurse -Force $target }
Move-Item $staging $target

# "current" is a junction; going back is pointing it at the previous version.
$current = Join-Path $InstallRoot 'current'
if (Test-Path $current) { (Get-Item $current).Delete() }
New-Item -ItemType Junction -Path $current -Target $target | Out-Null

foreach ($dir in 'config', 'queue', 'credentials', 'logs') {
  New-Item -ItemType Directory -Force -Path (Join-Path $DataRoot $dir) | Out-Null
}
$config = Join-Path $DataRoot 'config\agent.env'
if (-not (Test-Path $config)) { Copy-Item (Join-Path $here 'agent.env.example') $config }

Write-Host "Installed version $version at $target (current -> $target)."
Write-Host "Next: edit $config, enroll the agent, then install the service."
