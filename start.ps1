# Start the Knodo web -> OpenAI adapter.
# Default: launch a dedicated Chrome profile with a loopback debugging port and read
# the login cookie into the adapter's memory. The cookie is never written by this script.
[CmdletBinding()]
param(
  [int]$Port = 8787,
  [int]$CdpPort = 9225,
  [string]$Model = '',
  [string]$BaseUrl = '',
  [switch]$ShowBrowser,
  [switch]$UseEnvCookie
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$server = Join-Path $here 'server.mjs'

# The Knodo deployment URL is deliberately not hard-coded: pass -BaseUrl or set KNODO_BASE_URL.
$knodoBaseUrl = if ($BaseUrl) { $BaseUrl } elseif ($env:KNODO_BASE_URL) { $env:KNODO_BASE_URL } else { '' }
if (-not $knodoBaseUrl) {
  Write-Error 'KNODO_BASE_URL is required. Set $env:KNODO_BASE_URL = "https://your-knodo-host.example" (or pass -BaseUrl) before starting.'
  exit 2
}
if ($knodoBaseUrl -notmatch '^https?://[^/\s]+') {
  Write-Error 'KNODO_BASE_URL must be an absolute http(s) URL, for example https://your-knodo-host.example'
  exit 2
}
$knodoBaseUrl = $knodoBaseUrl.TrimEnd('/')

$node = $null
$nodeCandidates = @(
  (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'),
  'C:\Program Files\nodejs\node.exe'
)
foreach ($candidate in $nodeCandidates) {
  if (-not (Test-Path -LiteralPath $candidate)) { continue }
  & $candidate -e "process.exit(Number(process.versions.node.split('.')[0])>=22?0:1)" 2>$null
  if ($LASTEXITCODE -eq 0) { $node = $candidate; break }
}
if (-not $node) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) {
    & $cmd.Source -e "process.exit(Number(process.versions.node.split('.')[0])>=22?0:1)" 2>$null
    if ($LASTEXITCODE -eq 0) { $node = $cmd.Source }
  }
}
if (-not $node) {
  Write-Error 'Node.js >= 22 was not found. On this machine use the node.exe bundled under .dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\.'
  exit 1
}

$serverArgs = @($server, "--port=$Port", "--base-url=$knodoBaseUrl")
if ($Model) { $serverArgs += "--model=$Model" }

if (-not $UseEnvCookie) {
  $cdpReady = $false
  try {
    $null = Invoke-WebRequest -Uri "http://127.0.0.1:$CdpPort/json/version" -UseBasicParsing -TimeoutSec 2
    $cdpReady = $true
  } catch {}

  if (-not $cdpReady) {
    $chromeCandidates = @(
      "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
      "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
      "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe"
    )
    $chrome = $null
    foreach ($candidate in $chromeCandidates) { if (Test-Path -LiteralPath $candidate) { $chrome = $candidate; break } }
    if (-not $chrome) { Write-Error 'Chrome/Edge was not found. Set KNODO_COOKIE and pass -UseEnvCookie instead.'; exit 1 }

    $profile = Join-Path $env:LOCALAPPDATA 'KnodoOpenAIAdapter\browser-profile'
    New-Item -ItemType Directory -Path $profile -Force | Out-Null
    $chromeArgs = @(
      "--remote-debugging-port=$CdpPort",
      '--remote-debugging-address=127.0.0.1',
      '--remote-allow-origins=*',
      "--user-data-dir=$profile",
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,1000',
      '--disable-features=msEdgeSidebarV2'
    )
    if (-not $ShowBrowser) { $chromeArgs += '--headless=new' }
    $chromeArgs += "$knodoBaseUrl/"
    $chromeProcess = Start-Process -FilePath $chrome -ArgumentList $chromeArgs -PassThru
    Write-Host "Opened an isolated Knodo login browser (your normal Chrome is not affected)."
    if ($ShowBrowser) {
      Write-Host 'If the login page is shown, scan the QR code with WeCom. The adapter starts automatically after login.'
    } else {
      Write-Host 'If this dedicated profile is not logged in yet, rerun with -ShowBrowser and scan the QR code.'
    }
    Start-Sleep -Seconds 4
  }

  # Wait until the dedicated browser has a Knodo login cookie (first login can take a while).
  $cookieScript = Join-Path $here 'scripts\cookie.mjs'
  $deadline = (Get-Date).AddSeconds(240)
  $hasCookie = $false
  while ((Get-Date) -lt $deadline) {
    & $node $cookieScript "--port=$CdpPort" "--base-url=$knodoBaseUrl" > $null 2>$null
    if ($LASTEXITCODE -eq 0) { $hasCookie = $true; break }
    Start-Sleep -Seconds 2
  }
  if (-not $hasCookie) {
    Write-Error "No Knodo login cookie was found on CDP port $CdpPort. Keep the login browser open, finish the WeCom QR login, then rerun this script."
    exit 1
  }
  $serverArgs += "--cdp-port=$CdpPort"
} else {
  if (-not $env:KNODO_COOKIE) { Write-Error 'Set $env:KNODO_COOKIE before using -UseEnvCookie.'; exit 2 }
}

& $node @serverArgs
