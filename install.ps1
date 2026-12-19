# orc installer for Windows. Safe to re-run.
#   irm https://github.com/NikaShabashvili03/orch/releases/latest/download/install.ps1 | iex
#   .\install.ps1 [-Version 0.1.3] [-Dir <bin folder>] [-Npm] [-Source] [-NoAgents] [-NoModifyPath]
# Installs the standalone orc.exe of the latest release (no Node needed) into
# %LOCALAPPDATA%\orc\bin and puts it on your PATH, after checking its SHA-256.
# Without an exe for this machine, or with -Npm, it installs the npm package (needs Node 20+).
# Run from a source checkout with -Source to npm-link that folder instead (the old way).
# Private repository: set GITHUB_TOKEN, or sign in with `gh auth login`. The token is never printed.
param(
  [string]$Version = $env:ORC_VERSION,
  [string]$Dir = $(if ($env:ORC_INSTALL_DIR) { $env:ORC_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'orc\bin' }),
  [string]$Repo = $(if ($env:ORC_REPO_SLUG) { $env:ORC_REPO_SLUG } else { 'NikaShabashvili03/orch' }),
  [switch]$Npm,
  [switch]$Source,
  [switch]$NoAgents,
  [switch]$NoModifyPath
)
$ErrorActionPreference = 'Stop'
$Api = if ($env:ORC_API) { $env:ORC_API.TrimEnd('/') } else { 'https://api.github.com' }
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

function Say($m) { Write-Host "orc: $m" }
function Die($m) { Write-Host "orc: $m" -ForegroundColor Red; throw $m }

function Install-FromSource($src) {
  foreach ($n in 'node', 'npm') { if (-not (Get-Command $n -ErrorAction SilentlyContinue)) { Die "$n not found. Install Node 20+ from https://nodejs.org" } }
  Push-Location $src; try { npm link } finally { Pop-Location }
}

$installed = $null
$here = if ($PSCommandPath) { Split-Path -Parent $PSCommandPath } else { $null }
if ($Source) {
  if (-not $here -or -not (Test-Path (Join-Path $here 'bin\orc.js'))) { Die '-Source: run install.ps1 from the orc source folder.' }
  Install-FromSource $here
} else {
  # ---- token (private repository) -------------------------------------------------------------
  $token = $env:ORC_GITHUB_TOKEN
  if (-not $token) { $token = $env:GITHUB_TOKEN }
  if (-not $token) { $token = $env:GH_TOKEN }
  if (-not $token -and (Get-Command gh -ErrorAction SilentlyContinue)) {
    try { $token = (& gh auth token 2>$null | Out-String).Trim() } catch { $token = $null }
  }
  $headers = @{ 'User-Agent' = 'orc-cli'; 'Accept' = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28' }
  if ($token) { $headers['Authorization'] = "Bearer $token" }

  # ---- release --------------------------------------------------------------------------------
  $relUrl = if ($Version) { "$Api/repos/$Repo/releases/tags/v$($Version.TrimStart('v'))" } else { "$Api/repos/$Repo/releases/latest" }
  try { $rel = Invoke-RestMethod -Uri $relUrl -Headers $headers }
  catch {
    $code = $null; try { $code = [int]$_.Exception.Response.StatusCode } catch { }
    if ($code -eq 404) {
      if ($token) { Die "No release found in $Repo (none published yet, or the token cannot read it)." }
      Die "Cannot read releases of $Repo. The repository is private (or has no release yet): set GITHUB_TOKEN, run 'gh auth login', or make the repository public."
    }
    Die "GitHub request failed: $($_.Exception.Message)"
  }
  $tag = $rel.tag_name
  Say "latest release: $tag"

  function Get-Asset($name) { $rel.assets | Where-Object { $_.name -eq $name } | Select-Object -First 1 }
  function Save-Asset($asset, $file) {
    if (-not $token) { Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $file -UseBasicParsing -Headers @{ 'User-Agent' = 'orc-cli' }; return }
    $h = $headers.Clone(); $h['Accept'] = 'application/octet-stream'
    # The API answers with a redirect to the storage host; Authorization must not follow it.
    $req = [Net.HttpWebRequest]::Create($asset.url)
    $req.AllowAutoRedirect = $false
    foreach ($k in $h.Keys) { if ($k -eq 'User-Agent') { $req.UserAgent = $h[$k] } elseif ($k -eq 'Accept') { $req.Accept = $h[$k] } else { $req.Headers[$k] = $h[$k] } }
    $resp = $req.GetResponse()
    $loc = $resp.Headers['Location']
    if ($loc) { $resp.Close(); Invoke-WebRequest -Uri $loc -OutFile $file -UseBasicParsing -Headers @{ 'User-Agent' = 'orc-cli' } }
    else {
      $out = [IO.File]::Create($file)
      try { $resp.GetResponseStream().CopyTo($out) } finally { $out.Close(); $resp.Close() }
    }
  }
  $sumsAsset = Get-Asset 'SHA256SUMS'
  $sums = @{}
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("orc-install-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  if ($sumsAsset) {
    Save-Asset $sumsAsset (Join-Path $tmp 'SHA256SUMS')
    foreach ($l in Get-Content (Join-Path $tmp 'SHA256SUMS')) { if ($l -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') { $sums[$Matches[2].Trim()] = $Matches[1].ToLower() } }
  }
  function Get-Verified($asset) {
    $file = Join-Path $tmp $asset.name
    Say "downloading $($asset.name) ($([math]::Round($asset.size / 1MB, 1)) MB)"
    Save-Asset $asset $file
    $want = $sums[$asset.name]
    if (-not $want) { Die "no checksum published for $($asset.name); not installing it" }
    $got = (Get-FileHash -Algorithm SHA256 -Path $file).Hash.ToLower()
    if ($got -ne $want) { Die "checksum mismatch for $($asset.name); not installing it" }
    Say 'checksum ok'
    return $file
  }

  $arch = $env:PROCESSOR_ARCHITECTURE
  $exeAsset = if ($arch -eq 'AMD64' -and -not $Npm) { Get-Asset 'orc-win-x64.exe' } else { $null }
  try {
    if ($exeAsset) {
      $file = Get-Verified $exeAsset
      New-Item -ItemType Directory -Force -Path $Dir | Out-Null
      $dest = Join-Path $Dir 'orc.exe'
      $old = $null
      if (Test-Path $dest) {
        # A running orc.exe cannot be overwritten but can be renamed.
        $old = "$dest.old"
        Remove-Item -Force $old -ErrorAction SilentlyContinue
        if (Test-Path $old) { $old = "$dest.old-$([DateTimeOffset]::Now.ToUnixTimeSeconds())" }
        Move-Item -Force $dest $old
      }
      Move-Item -Force $file $dest
      if ($old) { Remove-Item -Force $old -ErrorAction SilentlyContinue }  # fails while the old orc runs; orc removes it later
      $installed = $dest
      Say "installed $dest"
      $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
      if (-not $NoModifyPath -and -not $env:ORC_NO_MODIFY_PATH -and -not (($userPath -split ';') | Where-Object { $_.TrimEnd('\') -ieq $Dir.TrimEnd('\') })) {
        [Environment]::SetEnvironmentVariable('Path', (@($userPath, $Dir) | Where-Object { $_ }) -join ';', 'User')
        Say "added $Dir to your PATH (new terminals pick it up)"
      }
      if (-not (($env:Path -split ';') | Where-Object { $_.TrimEnd('\') -ieq $Dir.TrimEnd('\') })) { $env:Path = "$env:Path;$Dir" }
    } else {
      $tgz = $rel.assets | Where-Object { $_.name -like 'orc-cli-*.tgz' } | Select-Object -First 1
      if (-not $tgz) { Die "release $tag has no orc-win-x64.exe or npm package" }
      foreach ($n in 'node', 'npm') { if (-not (Get-Command $n -ErrorAction SilentlyContinue)) { Die "No orc.exe for this machine ($arch): $n is needed. Install Node 20+ from https://nodejs.org" } }
      if ([int](node -p "process.versions.node.split('.')[0]") -lt 20) { Die 'Node 20 or newer is required.' }
      $file = Get-Verified $tgz
      Say 'npm i -g (npm package)'
      npm i -g "$file"
      if ($LASTEXITCODE -ne 0) { Die 'npm i -g failed' }
    }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

# ---- the agent CLIs orc drives (optional) -----------------------------------------------------
if (-not $NoAgents -and -not $env:ORC_NO_AGENTS) {
  $agents = @(
    @{ n = 'codex';  bin = 'codex';  cmd = 'npm i -g @openai/codex' },
    @{ n = 'claude'; bin = 'claude'; cmd = 'npm i -g @anthropic-ai/claude-code' },
    @{ n = 'agy';    bin = 'agy';    cmd = $null }
  )
  $interactive = [Environment]::UserInteractive -and -not $env:CI
  foreach ($a in $agents) {
    if (Get-Command $a.bin -ErrorAction SilentlyContinue) { Write-Host "ok  $($a.n)"; continue }
    if (-not $a.cmd) { Write-Host "missing $($a.n): install Antigravity (agy) from its official site"; continue }
    if ($interactive -and (Get-Command npm -ErrorAction SilentlyContinue) -and ((Read-Host "$($a.n) is missing. Run '$($a.cmd)'? [y/N]") -match '^y')) { Invoke-Expression $a.cmd }
    else { Write-Host "missing $($a.n): $($a.cmd)" }
  }
}

if ($installed) { Write-Host "orc $(& $installed --version)" }
elseif ($orc = Get-Command orc -ErrorAction SilentlyContinue) { Write-Host "orc $(& $orc.Source --version)" }
Write-Host 'Done. Open a new terminal and run: orc   (check the agents with: orc doctor)'
