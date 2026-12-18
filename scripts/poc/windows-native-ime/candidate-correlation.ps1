function Invoke-CandidateCorrelation([string]$Json) {
    # Windows PowerShell 5.1 native pipelines can transcode text. Write the bytes
    # directly and keep both child streams out of the transcript.
    $child = New-Object System.Diagnostics.Process
    $stage = 'launch'
    $started = $false
    try {
        $child.StartInfo.FileName = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $child.StartInfo.Arguments = '"' + (Join-Path $PSScriptRoot 'candidate-correlation.mjs') + '"'
        $child.StartInfo.UseShellExecute = $false
        $child.StartInfo.CreateNoWindow = $true
        $child.StartInfo.RedirectStandardInput = $true
        $child.StartInfo.RedirectStandardOutput = $true
        $child.StartInfo.RedirectStandardError = $true
        $started = $child.Start()
        if (-not $started) { throw }
        $stage = 'input'
        $bytes = [Text.Encoding]::UTF8.GetBytes($Json)
        $stream = $child.StandardInput.BaseStream
        if (-not $stream.WriteAsync($bytes, 0, $bytes.Length).Wait(5000)) { throw }
        $child.StandardInput.Close()
        $stage = 'timeout'
        if (-not $child.WaitForExit(10000)) { throw }
        $stage = "exit=$($child.ExitCode)"
        if ($child.ExitCode -ne 0) { throw }
        # The helper writes at most one short code. Oversized streams time out
        # above or fail the bounded read below. Never forward arbitrary text.
        $stage = 'stderr'
        if ($child.StandardError.Peek() -ne -1) { throw }
        $stage = 'output'
        $buffer = New-Object char[] 49
        $length = $child.StandardOutput.ReadBlock($buffer, 0, $buffer.Length)
        $reason = [string]::new($buffer, 0, $length)
        if ($reason -cnotmatch '\A[a-z-]{1,48}\z' -or $reason -cnotin @('matched','session-mismatch','action-mismatch','generation-mismatch',
            'inactive-composition','invalid-sequence','before-anchor','after-state','stale-observation',
            'missing-or-ambiguous-start','before-start')) { throw }
        return $reason
    } catch {
        throw "Candidate correlation unavailable: $stage"
    } finally {
        if ($started -and -not $child.HasExited) { $child.Kill() }
        $child.Dispose()
    }
}
