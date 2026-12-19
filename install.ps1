# orc installer (Windows). Safe to re-run.  Usage: .\install.ps1 [-Repo <git url>] [-Dir <folder>]
param([string]$Repo = $env:ORC_REPO, [string]$Dir = (Join-Path $HOME '.orc-cli'))
$ErrorActionPreference = 'Stop'

function Need($name, $hint) { if (-not (Get-Command $name -ErrorAction SilentlyContinue)) { throw "$name not found. $hint" } }
Need node 'Install Node 20+ from https://nodejs.org'
Need npm 'Comes with Node'
if ([int](node -p "process.versions.node.split('.')[0]") -lt 20) { throw 'Node 20 or newer is required.' }
Need git 'winget install --id Git.Git -e'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
if (Test-Path (Join-Path $here 'bin\orc.js')) { $src = $here }
elseif (Test-Path (Join-Path $Dir '.git')) { git -C $Dir pull --ff-only; $src = $Dir }
elseif ($Repo) { git clone $Repo $Dir; $src = $Dir }
else { throw 'Run this from the orc folder, or pass -Repo <git url>.' }

Push-Location $src
npm link
Pop-Location

$agents = @(
  @{ n = 'codex';  bin = 'codex';  cmd = 'npm i -g @openai/codex' },
  @{ n = 'claude'; bin = 'claude'; cmd = 'npm i -g @anthropic-ai/claude-code' },
  @{ n = 'agy';    bin = 'agy';    cmd = $null }
)
foreach ($a in $agents) {
  if (Get-Command $a.bin -ErrorAction SilentlyContinue) { Write-Host "ok  $($a.n)"; continue }
  if (-not $a.cmd) { Write-Host "missing $($a.n): install Antigravity (agy) from its official site"; continue }
  if ((Read-Host "$($a.n) is missing. Run '$($a.cmd)'? [y/N]") -match '^y') { Invoke-Expression $a.cmd }
}

orc doctor
Write-Host 'Done. Start with: orc'
