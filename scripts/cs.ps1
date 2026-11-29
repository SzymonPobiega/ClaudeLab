<#
.SYNOPSIS
  claude-lab session CLI (Windows). Talks to the session manager on http://127.0.0.1:8080.
.EXAMPLE
  .\scripts\cs.ps1 list
  .\scripts\cs.ps1 new public-repo -Name blog -Repo SzymonPobiega/blog -Prompt "Fix the RSS feed"
  .\scripts\cs.ps1 attach blog          # full TUI in this terminal (Ctrl-b d to detach)
  .\scripts\cs.ps1 prompt blog "Run the tests again"
  .\scripts\cs.ps1 screen blog
  .\scripts\cs.ps1 stop blog | start blog | rm blog
  .\scripts\cs.ps1 preview blog 5173 [-Docker]     # web preview URL (tailnet); previews blog; unpreview blog 9001
  .\scripts\cs.ps1 upload blog .\design.png [-Dir specs]
  .\scripts\cs.ps1 pull blog Particular/docs.particular.net [-Branch master] [-Dir docs]
  .\scripts\cs.ps1 services [blog]                 # catalog (services.yaml), or what a session has attached
  .\scripts\cs.ps1 add-service blog sqlserver | rm-service blog sqlserver
#>
param(
  [Parameter(Position = 0)][ValidateSet('list', 'templates', 'new', 'attach', 'prompt', 'screen', 'stop', 'start', 'restart', 'rm', 'logs', 'interrupt', 'preview', 'previews', 'unpreview', 'upload', 'pull', 'services', 'add-service', 'rm-service')][string]$Command = 'list',
  [Parameter(Position = 1)][string]$Target,
  [Parameter(Position = 2)][string]$Text,
  [string]$Name, [string]$Repo, [string]$Prompt, [string]$Branch, [string]$Dir, [switch]$Docker,
  [string]$Url = $(if ($env:CLAUDE_LAB_URL) { $env:CLAUDE_LAB_URL } else { 'http://127.0.0.1:8080' })
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$token = (Get-Content (Join-Path $root 'secrets/manager/api_token') -Raw).Trim()
$headers = @{ Authorization = "Bearer $token" }

function Invoke-Lab($Method, $Path, $Body) {
  $req = @{ Method = $Method; Uri = "$Url$Path"; Headers = $headers }
  if ($Body) { $req.Body = ($Body | ConvertTo-Json -Compress); $req.ContentType = 'application/json' }
  try { Invoke-RestMethod @req } catch {
    $msg = $_.ErrorDetails.Message; if ($msg) { throw ($msg | ConvertFrom-Json).error } else { throw }
  }
}
function Assert-Target { if (-not $Target) { throw "session name required" } }

switch ($Command) {
  'list' {
    $r = Invoke-Lab GET '/api/sessions'
    $r.sessions | Select-Object name, status, needsAttention, template, repo, branch, @{ n = 'last'; e = { $m = ("$($_.lastMessage)" -replace '\s+', ' '); $m.Substring(0, [Math]::Min(60, $m.Length)) } } | Format-Table -AutoSize
  }
  'templates' { (Invoke-Lab GET '/api/templates').templates | Select-Object id, description, repo, profile, docker | Format-Table -AutoSize }
  'new' {
    if (-not $Target) { throw "template required: cs new <template> [-Name x] [-Repo owner/repo] [-Prompt text]" }
    $body = @{ template = $Target }
    if ($Name) { $body.name = $Name }; if ($Repo) { $body.repo = $Repo }; if ($Prompt) { $body.prompt = $Prompt }; if ($Branch) { $body.branch = $Branch }
    $s = Invoke-Lab POST '/api/sessions' $body
    "created $($s.name) -> $($s.terminalUrl)"
  }
  'attach' { Assert-Target; docker exec -it -u claude "cl-$Target" tmux attach -t claude }
  'prompt' { Assert-Target; if (-not $Text) { throw "text required" }; Invoke-Lab POST "/api/sessions/$Target/prompt" @{ text = $Text } | Out-Null; "sent" }
  'screen' { Assert-Target; (Invoke-Lab GET "/api/sessions/$Target/screen?lines=50").screen }
  'interrupt' { Assert-Target; Invoke-Lab POST "/api/sessions/$Target/keys" @{ keys = 'Escape' } | Out-Null; "sent Escape" }
  'logs' { Assert-Target; docker logs --tail 100 "cl-$Target" }
  'preview' {
    Assert-Target; if (-not $Text) { throw "port required: cs preview <name> <port> [-Docker]" }
    $r = Invoke-Lab POST "/api/sessions/$Target/previews" @{ port = [int]$Text; target = $(if ($Docker) { 'docker' } else { 'session' }) }
    if ($r.listening) { $r.url } else { "$($r.url)  (nothing listening yet: bind the server to 0.0.0.0)" }
  }
  'previews' { Assert-Target; (Invoke-Lab GET "/api/sessions/$Target/previews").previews | Select-Object slot, url, target, port | Format-Table -AutoSize }
  'unpreview' { Assert-Target; Invoke-Lab DELETE "/api/sessions/$Target/previews/$Text" | Out-Null; "closed" }
  'upload' {
    Assert-Target; if (-not $Text -or -not (Test-Path $Text -PathType Leaf)) { throw "file required: cs upload <name> <file> [-Dir folder]" }
    $folder = $(if ($Dir) { $Dir.Trim('/') } else { 'uploads' })
    $q = "path=$([uri]::EscapeDataString("$folder/"))&name=$([uri]::EscapeDataString((Split-Path $Text -Leaf)))"
    try { $r = Invoke-RestMethod -Method POST -Uri "$Url/api/sessions/$Target/files?$q" -Headers $headers -InFile (Resolve-Path $Text) -ContentType 'application/octet-stream' }
    catch { $msg = $_.ErrorDetails.Message; if ($msg) { throw ($msg | ConvertFrom-Json).error } else { throw } }
    "uploaded $($r.path) ($($r.size) bytes)"
  }
  'pull' {
    Assert-Target; if (-not $Text) { throw "repo required: cs pull <name> <owner/repo> [-Branch b] [-Dir folder]" }
    $body = @{ repo = $Text }; if ($Branch) { $body.branch = $Branch }; if ($Dir) { $body.dir = $Dir }
    (Invoke-Lab POST "/api/sessions/$Target/repos" $body).output
  }
  'services' {
    if ($Target) { (Invoke-Lab GET "/api/sessions/$Target/services").services | Select-Object id, image, addedAt | Format-Table -AutoSize }
    else { (Invoke-Lab GET '/api/services').services | Select-Object id, image, description | Format-Table -AutoSize -Wrap }
  }
  'add-service' { Assert-Target; if (-not $Text) { throw "service id required (see: cs services)" }; $r = Invoke-Lab POST "/api/sessions/$Target/services" @{ id = $Text }; "attached $($r.id) ($($r.image)); Claude is told on its next prompt" }
  'rm-service' { Assert-Target; if (-not $Text) { throw "service id required" }; Invoke-Lab DELETE "/api/sessions/$Target/services/$Text" | Out-Null; "removed $Text" }
  'rm' { Assert-Target; Invoke-Lab DELETE "/api/sessions/$Target" | Out-Null; "deleted $Target (containers, network and volumes)" }
  default { Assert-Target; $s = Invoke-Lab POST "/api/sessions/$Target/$Command"; "$($s.name): $($s.status)" }
}
