<#
.SYNOPSIS
  Publishes the claude-lab manager on the tailnet over HTTPS and writes PUBLIC_URL into .env.
  Run once after installing Tailscale and signing in (needs HTTPS certificates enabled in the
  Tailscale admin console: DNS > Enable HTTPS).
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$ts = (Get-Command tailscale -ErrorAction SilentlyContinue)?.Source
if (-not $ts) { $ts = 'C:\Program Files\Tailscale\tailscale.exe' }
if (-not (Test-Path $ts)) { throw "Tailscale CLI not found. Install Tailscale first." }

& $ts serve --bg --https=443 http://127.0.0.1:8080
if ($LASTEXITCODE -ne 0) { throw "tailscale serve failed" }
# Web previews: one HTTPS port per preview slot (PREVIEW_PORTS, default 9001-9010).
foreach ($p in 9001..9010) {
  & $ts serve --bg --https=$p "http://127.0.0.1:$p" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "tailscale serve failed for preview port $p" }
}

$status = & $ts status --json | ConvertFrom-Json
$dns = $status.Self.DNSName.TrimEnd('.')
$url = "https://$dns"
Write-Host "claude-lab is published at $url (tailnet only)"

$envFile = Join-Path $root '.env'
$lines = if (Test-Path $envFile) { Get-Content $envFile | Where-Object { $_ -notmatch '^PUBLIC_URL=' } } else { @() }
@("PUBLIC_URL=$url") + $lines | Set-Content $envFile -Encoding utf8
Write-Host "PUBLIC_URL written to .env. Apply with: docker compose up -d"
& $ts serve status
