$ErrorActionPreference = "Stop"

function Test-RespireEndpointUrl {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [bool]$AllowInsecureLocal = $false
    )
    $uri = [Uri]$Url
    if ($uri.Scheme -eq "https" -and -not [string]::IsNullOrWhiteSpace($uri.Host)) {
        return
    }
    if ($AllowInsecureLocal -and $uri.Scheme -eq "http" -and ($uri.Host -in @("127.0.0.1", "localhost", "::1"))) {
        return
    }
    throw "Unsupported or insecure URL rejected: $Url"
}

function Get-RespireTargetKey {
    if ($env:OS -ne "Windows_NT" -and -not $IsWindows) {
        throw "install.ps1 requires Windows"
    }
    $arch = $env:PROCESSOR_ARCHITEW6432
    if ([string]::IsNullOrWhiteSpace($arch)) {
        $arch = $env:PROCESSOR_ARCHITECTURE
    }
    switch -Regex ($arch.ToUpperInvariant()) {
        "ARM64" { return "windows-arm64" }
        "AMD64|X86_64|X64" { return "windows-amd64" }
        default { throw "Unsupported Windows architecture: $arch" }
    }
}

function Test-HtmlPrefix {
    param([byte[]]$Bytes)
    $len = [Math]::Min($Bytes.Length, 128)
    $txt = [System.Text.Encoding]::ASCII.GetString($Bytes, 0, $len).TrimStart().ToLowerInvariant()
    return $txt.StartsWith("<!doctype") -or $txt.StartsWith("<html") -or $txt.StartsWith("<head") -or $txt.StartsWith("<body")
}

function Send-RespireHttpGet {
    param(
        [Parameter(Mandatory = $true)][System.Net.Http.HttpClient]$Client,
        [Parameter(Mandatory = $true)][string]$Url,
        [bool]$AllowInsecureLocal = $false,
        [System.Net.Http.Headers.RangeHeaderValue]$Range = $null,
        [System.Net.Http.HttpCompletionOption]$Completion = [System.Net.Http.HttpCompletionOption]::ResponseContentRead
    )
    $current = $Url
    for ($hop = 0; $hop -lt 10; $hop++) {
        Test-RespireEndpointUrl -Url $current -AllowInsecureLocal $AllowInsecureLocal
        $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $current)
        if ($null -ne $Range) { $req.Headers.Range = $Range }
        $resp = $Client.SendAsync($req, $Completion).GetAwaiter().GetResult()
        $code = [int]$resp.StatusCode
        if ($code -ge 300 -and $code -lt 400 -and $null -ne $resp.Headers.Location) {
            $nextUri = if ($resp.Headers.Location.IsAbsoluteUri) { $resp.Headers.Location } else { [Uri]::new([Uri]$current, $resp.Headers.Location) }
            $resp.Dispose()
            $current = $nextUri.AbsoluteUri
            continue
        }
        return $resp
    }
    throw "Too many HTTP redirects for $Url"
}

function Invoke-RespireInstall {
    $allowInsecure = ($env:RSRS_ALLOW_INSECURE_LOCAL -eq "1")
    $manifestUrl = if ([string]::IsNullOrWhiteSpace($env:RSRS_MANIFEST_URL)) { "https://rsrs.rs/releases/latest.json" } else { $env:RSRS_MANIFEST_URL }
    Test-RespireEndpointUrl -Url $manifestUrl -AllowInsecureLocal $allowInsecure

    $targetKey = Get-RespireTargetKey
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(30)

    try {
        $manifestResp = Send-RespireHttpGet -Client $client -Url $manifestUrl -AllowInsecureLocal $allowInsecure
        try {
            if (-not $manifestResp.IsSuccessStatusCode) {
                throw "Manifest HTTP $([int]$manifestResp.StatusCode)"
            }
            $manifestJson = $manifestResp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        } finally {
            $manifestResp.Dispose()
        }
        $manifest = $manifestJson | ConvertFrom-Json
        if ($manifest.schemaVersion -ne 1) {
            throw "Unsupported manifest schemaVersion: $($manifest.schemaVersion)"
        }
        $target = $manifest.targets.$targetKey
        if ($null -eq $target) {
            throw "No installer target for $targetKey"
        }
        $targetUrl = [string]$target.url
        $expectedSha = ([string]$target.sha256).Trim().ToLowerInvariant()
        $expectedSize = [int64]$target.size
        Test-RespireEndpointUrl -Url $targetUrl -AllowInsecureLocal $allowInsecure
        if ($expectedSize -le 0 -or $expectedSha -notmatch "^[0-9a-f]{64}$") {
            throw "Invalid target metadata for $targetKey"
        }

        $candidates = New-Object System.Collections.Generic.List[string]
        foreach ($m in ($manifest.mirrors | Where-Object { $null -ne $_ -and -not [string]::IsNullOrWhiteSpace($_.prefix) })) {
            try {
                Test-RespireEndpointUrl -Url $m.prefix -AllowInsecureLocal $allowInsecure
                $prefix = ([string]$m.prefix).TrimEnd("/") + "/"
                $candidates.Add($prefix + $targetUrl)
            } catch {
                continue
            }
        }
        $candidates.Add($targetUrl)

        $probeLen = [int][Math]::Min(65536, $expectedSize)
        $probeRange = New-Object System.Net.Http.Headers.RangeHeaderValue(0, ($probeLen - 1))
        $probeTasks = @()
        foreach ($candUrl in $candidates) {
            $probeClient = New-Object System.Net.Http.HttpClient($handler, $false)
            $probeClient.Timeout = [TimeSpan]::FromSeconds(5)
            $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $candUrl)
            $req.Headers.Range = $probeRange
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            $probeTasks += [PSCustomObject]@{
                Url = $candUrl
                Client = $probeClient
                Stopwatch = $sw
                Task = $probeClient.SendAsync($req, [System.Net.Http.HttpCompletionOption]::ResponseContentRead)
            }
        }

        $healthy = New-Object System.Collections.Generic.List[object]
        foreach ($p in $probeTasks) {
            try {
                $resp = $p.Task.GetAwaiter().GetResult()
                try {
                    $code = [int]$resp.StatusCode
                    if ($code -ge 300 -and $code -lt 400 -and $null -ne $resp.Headers.Location) {
                        $nextUri = if ($resp.Headers.Location.IsAbsoluteUri) { $resp.Headers.Location } else { [Uri]::new([Uri]$p.Url, $resp.Headers.Location) }
                        $resp.Dispose()
                        $resp = Send-RespireHttpGet -Client $p.Client -Url $nextUri.AbsoluteUri -AllowInsecureLocal $allowInsecure -Range $probeRange
                    }
                    if ($resp.StatusCode -ne [System.Net.HttpStatusCode]::PartialContent -and $resp.StatusCode -ne [System.Net.HttpStatusCode]::OK) {
                        continue
                    }
                    $ct = if ($resp.Content.Headers.ContentType) { $resp.Content.Headers.ContentType.MediaType } else { "" }
                    if ($ct -match "text/html|xhtml") {
                        continue
                    }
                    $bytes = $resp.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
                    $p.Stopwatch.Stop()
                    if ($bytes.Length -ne $probeLen -or (Test-HtmlPrefix -Bytes $bytes)) {
                        continue
                    }
                    $healthy.Add([PSCustomObject]@{
                        Url = $p.Url
                        ElapsedMs = $p.Stopwatch.Elapsed.TotalMilliseconds
                    })
                } finally {
                    $resp.Dispose()
                }
            } catch {
                continue
            } finally {
                $p.Client.Dispose()
            }
        }

        if ($healthy.Count -eq 0) {
            throw "No healthy download candidates"
        }

        $ranked = $healthy | Sort-Object -Property ElapsedMs
        $installDir = if ([string]::IsNullOrWhiteSpace($env:RSRS_INSTALL_DIR)) { Join-Path $env:LocalAppData "Respire" } else { $env:RSRS_INSTALL_DIR }
        New-Item -ItemType Directory -Force -Path $installDir | Out-Null
        $tmpPayload = Join-Path $installDir (".respire-download-" + [Guid]::NewGuid().ToString("N") + ".tmp")

        $dlClient = New-Object System.Net.Http.HttpClient($handler, $false)
        $dlClient.Timeout = [TimeSpan]::FromMinutes(10)
        $verified = $false
        $idleTimeoutMs = if ([string]::IsNullOrWhiteSpace($env:RSRS_IDLE_TIMEOUT_MS)) { 15000 } else { [int]$env:RSRS_IDLE_TIMEOUT_MS }
        try {
            foreach ($cand in $ranked) {
                if (Test-Path $tmpPayload) { Remove-Item -Force $tmpPayload }
                try {
                    $resp = Send-RespireHttpGet -Client $dlClient -Url $cand.Url -AllowInsecureLocal $allowInsecure -Completion ([System.Net.Http.HttpCompletionOption]::ResponseHeadersRead)
                    try {
                        if (-not $resp.IsSuccessStatusCode) { continue }
                        $ct = if ($resp.Content.Headers.ContentType) { $resp.Content.Headers.ContentType.MediaType } else { "" }
                        if ($ct -match "text/html|xhtml") { continue }
                        $fs = [System.IO.File]::Open($tmpPayload, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
                        try {
                            $stream = $resp.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                            try {
                                $buf = New-Object byte[] 65536
                                while ($true) {
                                    $cts = New-Object System.Threading.CancellationTokenSource($idleTimeoutMs)
                                    try {
                                        $n = $stream.ReadAsync($buf, 0, $buf.Length, $cts.Token).GetAwaiter().GetResult()
                                    } finally {
                                        $cts.Dispose()
                                    }
                                    if ($n -le 0) { break }
                                    $fs.Write($buf, 0, $n)
                                }
                            } finally {
                                $stream.Dispose()
                            }
                        } finally {
                            $fs.Dispose()
                        }
                        $actualSize = (Get-Item $tmpPayload).Length
                        $actualSha = (Get-FileHash -Path $tmpPayload -Algorithm SHA256).Hash.ToLowerInvariant()
                        if ($actualSize -eq $expectedSize -and $actualSha -eq $expectedSha) {
                            $verified = $true
                            break
                        }
                    } finally {
                        $resp.Dispose()
                    }
                } catch {
                    continue
                }
            }
        } finally {
            $dlClient.Dispose()
        }

        if (-not $verified) {
            if (Test-Path $tmpPayload) { Remove-Item -Force $tmpPayload }
            throw "All download candidates failed SHA256 or size verification"
        }

        $destExe = Join-Path $installDir "Respire.exe"
        $backupExe = Join-Path $installDir (".Respire.exe.old." + $PID + "." + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
        $hadOld = $false
        if (Test-Path $destExe) {
            Move-Item -Force $destExe $backupExe
            $hadOld = $true
        }
        try {
            Move-Item -Force $tmpPayload $destExe
        } catch {
            if ($hadOld -and (Test-Path $backupExe)) {
                Move-Item -Force $backupExe $destExe -ErrorAction SilentlyContinue
            }
            throw
        }
        if ($hadOld -and (Test-Path $backupExe)) {
            Remove-Item -Force $backupExe -ErrorAction SilentlyContinue
        }
        Write-Output "Installed Respire to $destExe"
    } finally {
        $client.Dispose()
        $handler.Dispose()
    }
}

Invoke-RespireInstall
