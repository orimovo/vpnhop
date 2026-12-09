# Installs vpnhop on Windows for the current user (no admin rights), from GitHub, on Node.js 24+.
# Usage (PowerShell):
#   irm https://raw.githubusercontent.com/orimovo/vpnhop/main/scripts/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://raw.githubusercontent.com/orimovo/vpnhop/main/scripts/install.ps1))) -Claude
# VPNHOP_SOURCE_DIR installs from a local checkout; VPNHOP_INSTALL_DIR and VPNHOP_BIN_DIR choose folders.
param(
  [string]$Ref = 'main',
  [switch]$Claude,
  [switch]$Force
)
$ErrorActionPreference = 'Stop'
$Repo = if ($env:VPNHOP_REPO) { $env:VPNHOP_REPO } else { 'orimovo/vpnhop' }

function Step($t) { Write-Host "`n==> $t" }
function Info($t) { Write-Host "    $t" }

if ($Ref -notmatch '^[A-Za-z0-9._/-]+$' -or $Ref -like '*..*') { throw "Invalid ref: $Ref" }
Write-Host "vpnhop installer - $(if ($env:VPNHOP_SOURCE_DIR) { $env:VPNHOP_SOURCE_DIR } else { "$Repo@$Ref" })"

$local = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME 'AppData\Local' }
$installDir = if ($env:VPNHOP_INSTALL_DIR) { $env:VPNHOP_INSTALL_DIR } else { Join-Path $local 'vpnhop' }
$binDir = if ($env:VPNHOP_BIN_DIR) { $env:VPNHOP_BIN_DIR } else { Join-Path $local 'Programs\vpnhop' }
New-Item -ItemType Directory -Force -Path $installDir, $binDir | Out-Null

if ($Claude) {
  Step 'Checking Claude Code registration'
  if (-not (Get-Command claude -ErrorAction SilentlyContinue)) { throw 'claude CLI not found; install without -Claude, or install Claude Code first.' }
  & claude mcp get vpnhop *> $null
  if ($LASTEXITCODE -eq 0) {
    if (-not $Force) { throw 'An existing "vpnhop" entry was found. Rerun with -Claude -Force to replace it.' }
    Info '-Force: will replace the existing entry after a successful install.'
    $existing = $true
  }
}

Step 'Node.js runtime'
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Node.js 24+ is required: https://nodejs.org (or winget install OpenJS.NodeJS)' }
& $node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'
if ($LASTEXITCODE -ne 0) { throw "Node.js 24+ is required; found $(& $node -v) at $node" }
$npm = Join-Path (Split-Path $node) 'npm.cmd'
if (-not (Test-Path $npm)) { $npm = (Get-Command npm).Source }
Info "Using $node ($(& $node -v))"

Step 'Docker'
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { Info 'Docker not found: only userspace profiles (runtime: "userspace") will work. https://www.docker.com/products/docker-desktop' ; $noDocker = $true }
else {
  & docker info *> $null
  if ($LASTEXITCODE -ne 0) { throw 'Docker is installed but not running; start Docker Desktop and rerun.' }
  Info "Docker $(& docker version --format '{{.Server.Version}}')"
}

Step 'Fetching source'
$staging = Join-Path $installDir 'app.new'
if (Test-Path $staging) { Remove-Item -Recurse -Force $staging }
New-Item -ItemType Directory -Path $staging | Out-Null
$temp = Join-Path ([IO.Path]::GetTempPath()) ("vpnhop-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  if ($env:VPNHOP_SOURCE_DIR) {
    Info "Copying $env:VPNHOP_SOURCE_DIR"
    Push-Location $env:VPNHOP_SOURCE_DIR
    try { foreach ($f in (& git ls-files --cached --others --exclude-standard)) {
      $dest = Join-Path $staging $f; New-Item -ItemType Directory -Force -Path (Split-Path $dest) | Out-Null; Copy-Item $f $dest
    } } finally { Pop-Location }
  } else {
    Info "Downloading github.com/$Repo ($Ref)"
    $tgz = Join-Path $temp 'source.tar.gz'
    Invoke-WebRequest -UseBasicParsing -Uri "https://codeload.github.com/$Repo/tar.gz/$Ref" -OutFile $tgz
    & tar -xzf $tgz -C $staging --strip-components 1
    if ($LASTEXITCODE -ne 0) { throw 'Extracting the source failed' }
  }

  Step 'Installing dependencies'
  Push-Location $staging
  try { & $npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-bin-links | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' } } finally { Pop-Location }

  if (-not $noDocker) {
    Step 'Building the VPN runtime image'
    Push-Location $staging
    try { & $node src/index.ts build | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'Building the runtime image failed' } } finally { Pop-Location }
  }

  New-Item -ItemType File -Force -Path (Join-Path $staging '.installed') | Out-Null
  $app = Join-Path $installDir 'app'
  if (Test-Path "$app.old") { Remove-Item -Recurse -Force "$app.old" }
  if (Test-Path $app) { Rename-Item $app 'app.old' }
  Rename-Item $staging 'app'
  if (Test-Path "$app.old") { Remove-Item -Recurse -Force "$app.old" }
  Info "Installed into $app"
} finally {
  Remove-Item -Recurse -Force $temp -ErrorAction SilentlyContinue
}

Step 'Installing launcher'
$launcher = Join-Path $binDir 'vpnhop.cmd'
@"
@echo off
setlocal
set "VPNHOP_LAUNCHER=%~f0"
set "VPNHOP_CWD=%CD%"
for /f "delims==" %%v in ('set NODE_ 2^>nul') do set "%%v="
cd /d "$app" || exit /b 1
"$node" "$app\src\index.ts" %*
"@ | Set-Content -Encoding ASCII -Path $launcher
Info "$launcher (version $(& $launcher --version))"

Step 'Config'
$configDir = Join-Path $HOME '.config\vpnhop'
$config = if ($env:VPNHOP_CONFIG) { $env:VPNHOP_CONFIG } else { Join-Path $configDir 'config.json' }
if (Test-Path $config) { Info "Keeping $config" }
else {
  New-Item -ItemType Directory -Force -Path (Split-Path $config) | Out-Null
  Copy-Item (Join-Path $app 'examples\config.json') $config
  Info "Created $config from the example: edit it to add your VPNs"
}

if ($Claude) {
  Step 'Registering with Claude Code'
  if ($existing) { & claude mcp remove vpnhop *> $null }
  & claude mcp add --transport stdio --scope user vpnhop -- $launcher | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Claude registration failed. Re-add it with: claude mcp add --transport stdio --scope user vpnhop -- `"$launcher`"" }
  Info 'Added "vpnhop" (user scope). Start a new Claude session to load it.'
}

Write-Host "`nvpnhop installed: $launcher"
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($userPath -split ';') -notcontains $binDir) {
  $answer = Read-Host "  $binDir is not on your PATH. Add it for your user? [Y/n]"
  if ($answer -eq '' -or $answer -match '^[Yy]') {
    [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $binDir), 'User')
    Info 'Added. Open a new terminal to use vpnhop.'
  } else { Info "Add it yourself to use vpnhop from any terminal: $binDir" }
}
Info 'Windows notes: keyhop (Touch ID) is macOS only, so keep secrets in env, file or command refs. vpnhop refresh does not recycle servers on Windows.'
