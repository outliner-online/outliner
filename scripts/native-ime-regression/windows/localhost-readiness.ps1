# Windows PowerShell 5.1 uses HttpWebRequest. Use its async operations directly
# because Invoke-WebRequest's whole-second timeout cannot bound each body read
# by the remaining fraction of the original request and round budgets.
function Test-LocalhostService($Url, $Clock, [long]$End) {
    $request = $null
    $response = $null
    $drained = $false
    try {
        $request = [Net.WebRequest]::CreateHttp($Url)
        $request.MaximumAutomaticRedirections = 5
        if ($Clock.ElapsedMilliseconds -ge $End) { return @{ result='timeout' } }
        $pending = $request.GetResponseAsync()
        $remaining = $End - $Clock.ElapsedMilliseconds
        if ($remaining -le 0 -or -not $pending.Wait([int]$remaining)) { return @{ result='timeout' } }
        $response = $pending.Result
        $status = [int]$response.StatusCode
        if ($status -ne 200) { return @{ result='non-200'; statusCode=$status } }

        # Drain to EOF without retaining content. Headers alone cannot establish readiness.
        $stream = $response.GetResponseStream()
        $buffer = [byte[]]::new(8192)
        $length = 0L
        do {
            if ($Clock.ElapsedMilliseconds -ge $End) { return @{ result='timeout' } }
            $read = $stream.ReadAsync($buffer, 0, $buffer.Length)
            $remaining = $End - $Clock.ElapsedMilliseconds
            if ($remaining -le 0 -or -not $read.Wait([int]$remaining)) { return @{ result='timeout' } }
            $length += $read.Result
        } while ($read.Result -gt 0)
        if ($Clock.ElapsedMilliseconds -ge $End) { return @{ result='timeout' } }
        if ($response.ContentLength -ge 0 -and $length -ne $response.ContentLength) {
            return @{ result='transport' }
        }
        $drained = $true
        return @{ result='ok'; statusCode=200 }
    } catch {
        # Task.Wait wraps WebException. Never emit exception text, headers or bodies.
        for ($ex = $_.Exception; $ex; $ex = $ex.InnerException) {
            if ($ex -is [Net.WebException]) {
                if ($ex.Response -is [Net.HttpWebResponse]) {
                    $response = $ex.Response
                    if ([int]$response.StatusCode -ne 200) {
                        return @{ result='non-200'; statusCode=[int]$response.StatusCode }
                    }
                }
                if ($ex.Status -eq [Net.WebExceptionStatus]::Timeout) { return @{ result='timeout' } }
            }
            if ($ex -is [TimeoutException]) { return @{ result='timeout' } }
        }
        return @{ result='transport' }
    } finally {
        if ($request -and -not $drained) { $request.Abort() }
        if ($response) { $response.Close() }
    }
}

function Wait-LocalhostReadiness {
    param(
        [ValidateCount(5,5)][string[]]$Urls,
        [string]$Source,
        [string]$EvidencePath,
        [ValidateRange(1,300)][int]$DeadlineSeconds
    )
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $deadlineMs = $DeadlineSeconds * 1000
    do {
        $services = @{}
        $diagnostics = @{}
        foreach ($url in $Urls) {
            $start = $clock.ElapsedMilliseconds
            $sample = if ($start -lt $deadlineMs) {
                $end = [Math]::Min([long]$deadlineMs, $start + 3000)
                $probe = Test-LocalhostService $url $clock $end
                if ($probe.result -eq 'ok' -and $clock.ElapsedMilliseconds -ge $end) {
                    @{ result='timeout' }
                } else { $probe }
            } else {
                @{ result='deadline' }
            }
            $services[$url] = $sample.result -eq 'ok'
            $diagnostics[$url] = $sample
        }
        $ready = $services.Count -eq 5 -and -not $services.ContainsValue($false) -and
            $clock.ElapsedMilliseconds -lt $deadlineMs
        if ($ready -or $clock.ElapsedMilliseconds + 250 -ge $deadlineMs) { break }
        Start-Sleep -Milliseconds 250
    } while ($clock.ElapsedMilliseconds -lt $deadlineMs)

    @{source=$Source; services=$services; deadlineSeconds=$DeadlineSeconds; diagnostics=$diagnostics; ready=$ready} |
        ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $EvidencePath -ErrorAction Stop
    if (-not $ready) { throw 'Windows localhost did not reach every Linux Compose service' }
}
