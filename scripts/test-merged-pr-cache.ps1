#Requires -Version 7.4
# Run in a fresh pwsh process. The cleanup job cannot check out a separate script.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$workflow = Get-Content -LiteralPath (Join-Path $PSScriptRoot '../.github/workflows/merged-pr-cache.yml') -Raw
$parts = $workflow -split '(?m)^        run: \|\r?\n'
if ($parts.Count -ne 2 -or $parts[1] -match '\$\{\{' -or $workflow -match '(?m)^\s*(- )?uses:') {
  throw 'Expected one inline script without actions or expression interpolation.'
}
$cleanup = [scriptblock]::Create(($parts[1] -replace '(?m)^          ', ''))
$env:GITHUB_REPOSITORY = 'example/project'
$env:PR_NUMBER = '42'
$env:HEAD_SHA = 'a' * 40
$apiPath = 'repos/example/project/actions'
$refName = 'refs/pull/42/merge'
$script:deletions = [Collections.Generic.List[string]]::new()
$script:inventory = '[]'
$script:busyChecks = 0

function Start-Sleep { param([int]$Seconds) }
function gh {
  $path = $args[-1]
  if ($path -ceq "$apiPath/runs?event=pull_request&head_sha=$env:HEAD_SHA&per_page=100") {
    if ($script:busyChecks -gt 0) {
      $script:busyChecks--
      return '[{"workflow_runs":[{"status":"in_progress"}]}]'
    }
    return '[{"workflow_runs":[]}]'
  }
  if ($path -ceq "$apiPath/caches?per_page=100&ref=refs%2Fpull%2F42%2Fmerge") {
    if ($args -cnotcontains '--paginate' -or $args -cnotcontains '--slurp') { throw 'Missing pagination.' }
    if ($script:deletions.Count -gt 0) { return '[{"actions_caches":[]}]' }
    return $script:inventory
  }
  if ($args -ccontains 'DELETE' -and $path -cmatch "^$apiPath/caches/([0-9]+)$") {
    $script:deletions.Add($Matches[1])
    return
  }
  throw "Unexpected request: $args"
}

function Assert-Refused([string]$Pattern) {
  try { & $cleanup } catch {
    if ($_.Exception.Message -notmatch $Pattern -or $script:deletions.Count) { throw }
    return
  }
  throw "Expected refusal matching $Pattern"
}

$script:inventory = '[{"actions_caches":[]}]'
& $cleanup
if ($script:deletions.Count) { throw 'Deleted from an empty inventory.' }
$script:busyChecks = 20
Assert-Refused 'Builds still active'
$script:busyChecks = 0
$env:PR_NUMBER = '42/other'
Assert-Refused 'Invalid pull request identity'
$env:PR_NUMBER = '42'
foreach ($ref in 'refs/heads/master', 'refs/heads/topic', 'refs/pull/43/merge') {
  $script:inventory = ConvertTo-Json -Depth 5 -InputObject @(
    @{ actions_caches = @(@{ ref = $refName; id = 100 }) },
    @{ actions_caches = @(@{ ref = $ref; id = 200 }) }
  )
  Assert-Refused 'Unexpected cache identity'
}
$script:inventory = '[{"actions_caches":[{"ref":"refs/pull/42/merge","id":"../other"}]}]'
Assert-Refused 'Unexpected cache identity'
$script:busyChecks = 1
$script:inventory = ConvertTo-Json -Depth 5 -InputObject @(
  @{ actions_caches = @(@{ ref = $refName; id = 100 }) },
  @{ actions_caches = @(@{ ref = $refName; id = 100 }, @{ ref = $refName; id = 12000000000 }) }
)
& $cleanup
& $cleanup
if (($script:deletions -join ',') -cne '100,12000000000' -or $script:busyChecks -ne 0) {
  throw 'Expected exactly two distinct safe cache deletions after the build finished.'
}
Write-Host 'Merged pull request cache tests passed with mocked GitHub responses.'
