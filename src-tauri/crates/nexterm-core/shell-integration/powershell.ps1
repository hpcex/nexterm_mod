# Nexterm shell integration for local PowerShell, passed with -NoExit -EncodedCommand
# (runs after the profile, so the profile's prompt is kept). OSC 133 A/C/D + OSC 633 E.
if ($Host.Name -eq 'ConsoleHost' -and -not $Global:__wtSi) {
    $Global:__wtSi = $true
    $Global:__wtPrompt = $function:prompt
    # $LASTEXITCODE keeps a native program's code until the next one runs, so
    # remember what the previous prompt saw: the code and the newest error.
    $Global:__wtExit = Get-Variable LASTEXITCODE -Scope Global -ValueOnly -ErrorAction Ignore
    $Global:__wtError = if ($Error.Count) { $Error[0] } else { $null }
    function Global:prompt {
        $ok = $?
        $native = Get-Variable LASTEXITCODE -Scope Global -ValueOnly -ErrorAction Ignore
        $newest = if ($Error.Count) { $Error[0] } else { $null }
        # A native program set a new code, or failed again with the same one
        # (no new error record). Otherwise PowerShell itself failed: 1.
        $code = if ($ok) { 0 }
            elseif ($native -and ($native -ne $Global:__wtExit -or [object]::ReferenceEquals($newest, $Global:__wtError))) { $native }
            else { 1 }
        $e = [char]27; $b = [char]7
        $cwd = ''
        if ($PWD.Provider.Name -eq 'FileSystem' -and $PWD.ProviderPath -match '^[a-z]:\\') {
            $path = $PWD.ProviderPath.Replace('\', '/').Replace('%', '%25').Replace(' ', '%20').Replace('#', '%23')
            $cwd = "$e]7;file:///$path$b"
        }
        $text = & $Global:__wtPrompt
        # After the profile's prompt: an error it records is not the next command's.
        $Global:__wtExit = $native
        $Global:__wtError = if ($Error.Count) { $Error[0] } else { $null }
        "$e]133;D;$code$b$cwd$e]133;A$b" + $text
    }
    # PSReadLine 2.0 calls its history filter (AddToHistoryHandler) for every saved
    # line on startup. Wrap the host's interactive read instead: only the line
    # returned to ConsoleHost is about to run. Leave the profile's history policy
    # and the module's own ReadLine overload intact, and never wrap twice.
    if ((Get-Module PSReadLine) -and $function:PSConsoleHostReadLine -and -not (Test-Path variable:global:__wtReadLine)) {
        $Global:__wtReadLine = $function:PSConsoleHostReadLine
        function Global:PSConsoleHostReadLine {
            [System.Diagnostics.DebuggerHidden()]
            param()
            $line = & $Global:__wtReadLine
            if ($line -is [string] -and ![string]::IsNullOrWhiteSpace($line)) {
                $bs = [string][char]92
                $c = $line.Replace($bs, $bs + $bs).Replace(';', $bs + 'x3b') -replace "`r?`n", ' '
                [Console]::Write("$([char]27)]633;E;$c$([char]7)$([char]27)]133;C$([char]7)")
            }
            return $line
        }
    }
}
