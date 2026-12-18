$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/observe.ps1"

# Exercise the same projection, JSON serialization and native process as Require-Candidate.
# Distinct non-ASCII identifiers would collide if converted to ASCII question marks.
$session = [string][char]0x65E5
$state = [pscustomobject]@{
    sessionId=$session; action='standalone'; compositionId=3; composing=$true; sequence=178
    events=@([pscustomobject]@{
        type='compositionstart'; trusted=$true; sessionId=$session; action='standalone'
        compositionId=3; sequence=160
    })
}
$candidate = [pscustomobject]@{
    sessionId=$session; action='standalone'; compositionId=3; composingBefore=$true
    observationSequence=177; time=[DateTime]::UtcNow.ToString('o')
}
Assert-That ((Get-CandidateCorrelation $candidate $state) -ceq 'matched') 'Unanchored correlation failed'
$anchor = $state.PSObject.Copy()
$anchor.sequence = 176
Assert-That ((Get-CandidateCorrelation $candidate $state $anchor) -ceq 'matched') 'Anchored correlation failed'
$candidate.sessionId = [string][char]0x672C
Assert-That ((Get-CandidateCorrelation $candidate $state $anchor) -ceq 'session-mismatch') 'Foreign session accepted'
$rejected = $false
try { [void](Invoke-CandidateCorrelation '{') } catch {
    $rejected = $_.Exception.Message -ceq 'Candidate correlation unavailable: exit=2'
}
Assert-That $rejected 'Malformed request did not fail with the expected status'
