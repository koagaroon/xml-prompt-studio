#Requires -Version 7.4
# Run the actual inline job in a fresh process, with no network access or GitHub credentials.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$workflow = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '../.github/workflows/master-cache-cleanup.yml')
$parts = $workflow -split '(?m)^        run: \|\r?\n'
if ($parts.Count -ne 2 -or $parts[1] -match '\$\{\{' -or $workflow -match '(?m)^\s*(- )?uses:') {
  throw 'Expected a single inline script without actions or expression interpolation.'
}
$cleanup = [scriptblock]::Create(($parts[1] -replace '(?m)^          ', ''))
$env:GITHUB_REPOSITORY = 'example/project'
$env:GITHUB_RUN_ID = '87'
$env:CI_ID = '86'
$env:GITHUB_SHA = 'a' * 40
$api = "repos/$env:GITHUB_REPOSITORY"
$npm = 'node-cache-Windows-x64-npm-'
$cargo = 'Windows-X64-cargo-'
$npmKey = $npm + '4af93087be05ec8042fe744d5003960fff9c56ea1c19f5d88d96fae49e591a43'
$cargoKey = $cargo + '16a05dc61a5925a2ff15698268dad7912c1cc0cd73f7016c073b46b6e5f902ea'
$old = '2026-01-01T00:00:00Z'
$recent = '2026-01-03T00:00:00Z'
$passed = 0

function New-Cache([long]$Id, [string]$Key, [string]$Created = $old) {
  return @{
    id = $Id; key = $Key; ref = 'refs/heads/master'; version = 'c' * 64; size_in_bytes = 123
    created_at = $Created; last_accessed_at = $Created
  }
}

function Reset-Scenario([string]$Case) {
  $script:scenario = $Case
  $script:reads = 0
  $script:tipReads = 0
  $script:deleted = @()
  $script:items = @(
    New-Cache 1 $npmKey $recent
    New-Cache 2 $cargoKey $recent
    New-Cache 3 ($npm + 'e' * 64)
    New-Cache 12000000000 ($cargo + 'f' * 64)
    New-Cache 5 'other-tool'
    New-Cache 6 ($npm + 'e' * 63)
  )
  $script:run = @{
    path = '.github/workflows/ci.yml'; event = 'push'; conclusion = 'success'
    head_branch = 'master'; head_sha = $env:GITHUB_SHA; head_repository = @{ full_name = $env:GITHUB_REPOSITORY }
    run_started_at = '2026-01-02T00:00:00Z'
  }
}

function gh {
  $path = $args[-1]
  if ($path -ceq "$api/actions/runs/86") { return $script:run | ConvertTo-Json }
  if ($path -ceq "$api/git/ref/heads/master") {
    $script:tipReads++
    $sha = if ($scenario -eq 'advanced' -and $tipReads -gt 1) { 'b' * 40 } else { $env:GITHUB_SHA }
    return @{object=@{sha=$sha}} | ConvertTo-Json
  }
  foreach ($file in 'package-lock.json', 'src-tauri/Cargo.lock') {
    if ($path -ceq "$api/contents/$($file)?ref=$env:GITHUB_SHA") {
      $label = if ($file -eq 'package-lock.json') { 'npm fixture' } else { 'cargo fixture' }
      $bytes = [Text.Encoding]::UTF8.GetBytes($label)
      $length = if ($scenario -eq 'truncated') { $bytes.Length + 1 } else { $bytes.Length }
      return @{ path=$file; type='file'; encoding='base64'; size=$length; content=[Convert]::ToBase64String($bytes) } | ConvertTo-Json
    }
  }
  if ($path -clike "$api/actions/runs?status=*&per_page=100") {
    if (($scenario -eq 'busy' -or ($scenario -eq 'restarted' -and $deleted.Count)) -and $path.Contains('status=in_progress')) {
      return '{"total_count":2,"workflow_runs":[{"id":87},{"id":88}]}'
    }
    if ($scenario -eq 'queued' -and $path.Contains('status=queued')) {
      return '{"total_count":1,"workflow_runs":[{"id":88}]}'
    }
    return '{"total_count":1,"workflow_runs":[{"id":87}]}'
  }
  if ($path -ceq "$api/actions/caches?ref=refs%2Fheads%2Fmaster&per_page=100") {
    if ($args -cnotcontains '--paginate' -or $args -cnotcontains '--slurp') { throw 'Missing pagination.' }
    $script:reads++
    if ($reads -eq 2) {
      if ($scenario -eq 'replacement') { $items[0].id = 99 }
      if ($scenario -eq 'touched') { $items[2].last_accessed_at = $recent }
      if ($scenario -eq 'lost') { $script:items = @($items | Where-Object id -ne 1) }
    }
    $total = $items.Count
    if ($scenario -eq 'missingPage') { $total++ }
    return ConvertTo-Json -Depth 6 -InputObject @(
      @{ total_count=$total; actions_caches=@($items[0..1]) }
      @{ total_count=$total; actions_caches=@($items | Select-Object -Skip 2) }
    )
  }
  if (($args -join ' ') -cmatch "\Aapi --method DELETE --silent $api/actions/caches/(3|12000000000)\z") {
    $id = [long]$Matches[1]
    if ($scenario -eq 'interrupted' -and $id -eq 12000000000) { throw 'Connection interrupted.' }
    $script:deleted += $id
    if ($scenario -ne 'stillPresent') { $script:items = @($items | Where-Object id -ne $id) }
    return
  }
  throw "Unexpected request: $args"
}

function Assert-Result([string]$Ids = '', [string]$Failure = '') {
  try {
    & $cleanup 6>$null
    if ($Failure) { throw "Expected a refusal for $scenario." }
  } catch {
    if (!$Failure -or $_.Exception.Message -notmatch $Failure) { throw }
  }
  if (($deleted -join ',') -cne $Ids) { throw "Unexpected removals for $scenario. Got $deleted" }
  $script:passed++
}

Reset-Scenario 'current pair, two older entries, unrelated keys and a repeat'
Assert-Result '3,12000000000'
Assert-Result '3,12000000000'
foreach ($case in 'advanced', 'busy', 'queued', 'replacement', 'lost', 'missing', 'ambiguous', 'stale', 'empty') {
  Reset-Scenario $case
  switch ($case) {
    'missing' { $items[0].key = 'unrelated' }
    'ambiguous' { $items += New-Cache 9 $cargoKey $recent }
    'stale' { $items[0].created_at = $old; $items[0].last_accessed_at = $old }
    'empty' { $items[1].size_in_bytes = 0 }
  }
  Assert-Result
}
foreach ($case in 'otherFormat', 'newer', 'sameAge', 'touched') {
  Reset-Scenario $case
  switch ($case) {
    'otherFormat' { $items[2].version = 'd' * 64 }
    'newer' { $items[2].created_at = $items[2].last_accessed_at = '2026-01-04T00:00:00Z' }
    'sameAge' { $items[2].created_at = $items[2].last_accessed_at = $recent }
  }
  Assert-Result '12000000000'
}
foreach ($case in 'fork', 'failed', 'otherCommit', 'pullRequest', 'wrongWorkflow', 'otherBranch') {
  Reset-Scenario $case
  switch ($case) {
    'fork' { $run.head_repository.full_name = 'fork/project' }
    'failed' { $run.conclusion = 'failure' }
    'otherCommit' { $run.head_sha = 'b' * 40 }
    'pullRequest' { $run.event = 'pull_request' }
    'wrongWorkflow' { $run.path = '.github/workflows/other.yml' }
    'otherBranch' { $run.head_branch = 'topic' }
  }
  Assert-Result '' 'Expected a successful master CI run'
}
foreach ($case in 'branch', 'pr', 'duplicate', 'badId') {
  Reset-Scenario $case
  switch ($case) {
    'branch' { $items[3].ref = 'refs/heads/topic' }
    'pr' { $items[3].ref = 'refs/pull/1/merge' }
    'duplicate' { $items[3].id = 3 }
    'badId' { $items[3].id = '1' }
  }
  Assert-Result '' 'Inconsistent master cache inventory'
}
Reset-Scenario 'missingPage'
Assert-Result '' 'Incomplete master cache inventory'
Reset-Scenario 'invalid metadata'
$items[3].version = $null
Assert-Result '' 'Invalid cache metadata'
Reset-Scenario 'restarted'
Assert-Result '3'
if ($reads -ne 3) { throw 'Partial cleanup was not verified.' }
Reset-Scenario 'truncated'
Assert-Result '' 'Incomplete lockfile'
Reset-Scenario 'stillPresent'
Assert-Result '3,12000000000' 'verification failed'
Reset-Scenario 'interrupted'
Assert-Result '3' 'Connection interrupted'
$scenario = 'retry'
Assert-Result '3,12000000000'
Write-Host "$passed master cache cleanup checks passed with mocked GitHub responses."
