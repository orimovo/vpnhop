# Removes vpnhop for the current user on Windows. -Purge also deletes the config folder.
param([switch]$Purge)
$ErrorActionPreference = 'Continue'
$local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$installDir = if ($env:VPNHOP_INSTALL_DIR) { $env:VPNHOP_INSTALL_DIR } else { Join-Path $local 'vpnhop' }
$binDir = if ($env:VPNHOP_BIN_DIR) { $env:VPNHOP_BIN_DIR } else { Join-Path $local 'Programs\vpnhop' }

if (Get-Command claude -ErrorAction SilentlyContinue) { & claude mcp remove vpnhop *> $null; Write-Host 'Removed the Claude entry (if any)' }

# Running servers and browser mode relays of this install.
$entry = Join-Path $installDir 'app\src\index.ts'
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($entry) } | ForEach-Object {
  Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; Write-Host "Stopped $($_.ProcessId)"
}
Remove-Item -Recurse -Force (Join-Path $installDir 'state') -ErrorAction SilentlyContinue

if (Get-Command docker -ErrorAction SilentlyContinue) {
  $ids = & docker ps -aq --filter label=vpnhop.profile
  if ($ids) { & docker rm -f $ids | Out-Null; Write-Host 'Removed tunnel containers' }
  $images = & docker images -q --filter label=vpnhop.runtime=1
  if ($images) { & docker rmi -f $images | Out-Null }
}

Remove-Item -Force (Join-Path $binDir 'vpnhop.cmd') -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force (Join-Path $installDir 'app') -ErrorAction SilentlyContinue
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($userPath -split ';') -contains $binDir) {
  [Environment]::SetEnvironmentVariable('Path', (($userPath -split ';') | Where-Object { $_ -and $_ -ne $binDir }) -join ';', 'User')
}
if ($Purge) { Remove-Item -Recurse -Force (Join-Path $HOME '.config\vpnhop') -ErrorAction SilentlyContinue; Write-Host 'Deleted the config folder' }
else { Write-Host 'Your config is kept. -Purge deletes it.' }
Write-Host 'vpnhop removed.'
