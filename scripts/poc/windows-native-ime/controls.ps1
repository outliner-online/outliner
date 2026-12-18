function Get-StandaloneIdentity($Observation) {
    Assert-That ($Observation.sessionId -ceq $standaloneSessionId -and $Observation.action -ceq 'standalone') 'Standalone observation identity mismatch'
    return @{
        sha=$harnessSha; run="https://github.com/$env:GITHUB_REPOSITORY/actions/runs/$env:GITHUB_RUN_ID"
        attempt=$env:GITHUB_RUN_ATTEMPT; sessionId=$Observation.sessionId; action=$Observation.action
    }
}

function Expect-Rejection($Name, [scriptblock]$Action, [string]$ExpectedReason, $Observation) {
    $rejected = $false
    $reason = ''
    try { & $Action | Out-Null } catch { $rejected = $true; $reason = $_.Exception.Message }
    $record = @{rejected=$rejected; reason=$reason}
    if ($ExpectedReason) {
        Assert-That ($reason -ceq $ExpectedReason) "Control $Name did not reject for $ExpectedReason"
        $record += Get-StandaloneIdentity $Observation
        $record.control = $Name
    }
    Save-Json "control-$Name" $record
    Assert-That $rejected "Negative control $Name unexpectedly passed"
}
function Require-Navigation($Before, $After) {
    Assert-That ($After.runtimeId -ne $Before.runtimeId -and $After.name -ne $Before.name) 'Unchanged selection cannot count as navigation'
}
