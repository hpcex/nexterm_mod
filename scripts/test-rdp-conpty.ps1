# Windows PowerShell 5.1, x64. Exercise the actual terminal host with local
# pipes instead of WTS. No RDP login, network, or remote session is needed.
[CmdletBinding()]
param([string]$TraceDirectory, [switch]$CheckLauncher)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../src-tauri')).Path
$runtime = Join-Path $root 'resources/conpty'
$script = Join-Path $root 'resources/rdp/nexterm-rdp-console.ps1'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$tokens, [ref]$errors)
if ($errors) { throw $errors[0] }
if ($CheckLauncher) {
    # Use the production entry point but replace the WTS host with a local
    # worker. Its parent must exit while the worker still serves the terminal.
    $launch = $ast.EndBlock.Statements | Where-Object { $_.Extent.Text.StartsWith('if ($Launch)') }
    if (!$launch) { throw 'Missing launcher' }
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('Nexterm launch ' + [Guid]::NewGuid().ToString('N'))
    $null = [IO.Directory]::CreateDirectory($dir)
    $probe = Join-Path $dir 'test launcher.ps1'
    $ready = Join-Path $dir 'ready'
    $release = Join-Path $dir 'release'
    $worker = $null
    try {
        $prefix = [IO.File]::ReadAllText($script).Substring(0, $launch.Extent.EndOffset)
        [IO.File]::WriteAllText($probe, $prefix + [Environment]::NewLine + @'
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'pid'), "$PID")
[IO.File]::Move((Join-Path $PSScriptRoot 'pid'), (Join-Path $PSScriptRoot 'ready'))
for ($i = 0; $i -lt 200 -and !(Test-Path (Join-Path $PSScriptRoot 'release')); $i++) { Start-Sleep -Milliseconds 50 }
'@)
        $launcher = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -PassThru -ArgumentList (
            '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $probe + '" -Launch')
        if (!$launcher.WaitForExit(10000) -or $launcher.ExitCode -ne 0) { throw 'Launcher did not exit cleanly' }
        for ($i = 0; $i -lt 100 -and !(Test-Path $ready); $i++) { Start-Sleep -Milliseconds 50 }
        $worker = Get-Process -Id ([int][IO.File]::ReadAllText($ready))
        if ($worker.HasExited -or $worker.Id -eq $launcher.Id -or $worker.MainWindowHandle -ne 0) { throw 'Expected a separate background worker' }
        Write-Host 'Launcher exited while its windowless worker was still running'
    } finally {
        [IO.File]::WriteAllText($release, '')
        if ($worker) { $null = $worker.WaitForExit(3000) }
        foreach ($file in $probe, $ready, $release, (Join-Path $dir 'pid')) { [IO.File]::Delete($file) }
        [IO.Directory]::Delete($dir)
    }
}
$code = ($tokens | Where-Object Kind -eq HereStringLiteral).Value
# Only substitute the channel. The production loader, spawn, resize, reader,
# 512-byte output messages, input and disposal all run unmodified.
Add-Type -TypeDefinition ($code + @'

namespace Nexterm {
    public sealed partial class DvcConPty {
        public DvcConPty(string folder) { api = new ConsoleApi(folder); }
        public string NextMessage() {
            string item;
            return outbound.TryTake(out item, 100) ? item : null;
        }
    }
}
'@)
$startup = @'
Set-PSReadLineOption -HistorySaveStyle SaveNothing
function prompt { 'PS C:\Users\Administrator> ' }
'@ + [Environment]::NewLine + (Get-Content (Join-Path $root 'crates/nexterm-core/shell-integration/powershell.ps1') -Raw -Encoding UTF8)
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($startup))
$esc = [char]27
$bel = [char]7

function Read-ConsoleFrame($session, $name, $until) {
    $data = [IO.MemoryStream]::new()
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $answered = $false
    try {
        $complete = $false
        while ($watch.Elapsed.TotalSeconds -lt 12) {
            $line = $session.NextMessage()
            if (!$line) {
                if ($complete) { break }
                continue
            }
            $msg = $line | ConvertFrom-Json
            if ($msg.t -ne 'o') { throw "Unexpected host message $line" }
            $bytes = [Convert]::FromBase64String($msg.d)
            if ($bytes.Length -gt 512) { throw 'Oversized frame' }
            $data.Write($bytes, 0, $bytes.Length)
            $text = [Text.Encoding]::UTF8.GetString($data.ToArray())
            if (!$answered -and $text.Contains("$esc[6n")) {
                $session.WriteInput([Text.Encoding]::ASCII.GetBytes("$esc[1;1R"))
                $answered = $true
            }
            $complete = $text.Contains($until)
        }
        if (!$complete) { throw "Missing $name in $($data.Length) bytes" }
        if ($TraceDirectory) { [IO.File]::WriteAllBytes((Join-Path $TraceDirectory "$name.bin"), $data.ToArray()) }
        Write-Host "$name $($data.Length) bytes"
        return $text
    } finally { $data.Dispose() }
}

# $expected: 'bundled' or the whole fallback report, e.g. 'system (load)'.
function Test-ConsoleRuntime([string]$folder, [string]$expected) {
    $session = [Nexterm.DvcConPty]::new($folder)
    $staged = $null
    try {
        $session.Start($encoded, 120, 30)
        $report = $session.NextMessage() | ConvertFrom-Json
        $source, $version = "$($report.pty)" -split ' ', 2
        $match = if ($expected -eq 'bundled') { $source -eq 'bundled' } else { $report.pty -eq $expected }
        if ($report.t -ne 'pty' -or -not $match) {
            throw "Unexpected ConPTY runtime $($report | ConvertTo-Json -Compress)"
        }
        Write-Host ($report | ConvertTo-Json -Compress)
        if ($source -eq 'bundled') {
            $module = (Get-Process -Id $PID).Modules | Where-Object ModuleName -eq 'conpty.dll'
            if (!$module -or $module.FileVersionInfo.FileVersion -ne $version) { throw 'Unexpected DLL' }
            $staged = Split-Path -Parent $module.FileName
            $hostPath = Join-Path $staged 'x64/OpenConsole.exe'
            $running = @(Get-Process -Name OpenConsole -ErrorAction SilentlyContinue | Where-Object Path -eq $hostPath)
            if ($running.Count -ne 1) { throw 'Bundled OpenConsole process not found' }
            Write-Host "OpenConsole PID $($running[0].Id) version $($running[0].FileVersion)"
        }
        $null = Read-ConsoleFrame $session "$source-start" "$esc]133;A$bel"
        $session.Resize(119, 42)
        $session.WriteInput([Text.Encoding]::UTF8.GetBytes('"{0}x{1}" -f [Console]::WindowWidth,[Console]::WindowHeight' + [char]13))
        $result = Read-ConsoleFrame $session "$source-size" "$esc]133;A$bel"
        if (!$result.Contains('119x42')) { throw 'Resize failed' }
        if ($source -eq 'bundled') {
            $session.WriteInput([Text.Encoding]::UTF8.GetBytes('1..80 | ForEach-Object { "SCROLL-{0:D3}" -f $_ }' + [char]13))
            $null = Read-ConsoleFrame $session 'rows' "$esc]133;A$bel"
            $long = '"WRAPPED-A"; Start-Sleep -Seconds 2; "WRAPPED-B"; Start-Sleep -Seconds 2; "WRAPPED-C"; "done"'
            $session.WriteInput([Text.Encoding]::UTF8.GetBytes($long + [char]13))
            $all = Read-ConsoleFrame $session 'wrapped' "$esc]133;A$bel"
            if (!$all.Contains("$esc]133;D;0$bel")) { throw 'Missing exit code' }
            $session.WriteInput([Text.Encoding]::UTF8.GetBytes('& { $a=Read-Host "q1"; "answer=[$a]"; "line-2"; "line-3" }' + [char]13))
            $null = Read-ConsoleFrame $session 'ask' 'q1:'
            $session.WriteInput([Text.Encoding]::UTF8.GetBytes("yes" + [char]13))
            $result = Read-ConsoleFrame $session 'answer' "$esc]133;A$bel"
            if (!$result.Contains('answer=[yes]')) { throw 'Read-Host failed' }
        }
    } finally { $session.Dispose() }
    if ($staged -and (Test-Path -LiteralPath $staged)) { throw "Temporary runtime left at $staged" }
}

$folder = Join-Path ([IO.Path]::GetTempPath()) ('Nexterm-Test-' + [Guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($folder)
$dll = Join-Path $folder 'conpty.dll'
$exe = Join-Path $folder 'OpenConsole.exe'
try {
    Copy-Item -LiteralPath (Join-Path $runtime 'conpty.dll') -Destination $dll
    Copy-Item -LiteralPath (Join-Path $runtime 'x64/OpenConsole.exe') -Destination $exe
    Test-ConsoleRuntime $folder 'bundled'
    [IO.File]::WriteAllText($exe, 'not an executable')
    Test-ConsoleRuntime $folder 'system (create)'
    [IO.File]::WriteAllText($dll, 'not a library')
    Test-ConsoleRuntime $folder 'system (load)'
    [IO.File]::Delete($dll)
    Test-ConsoleRuntime $folder 'system (copy)'
    Write-Host 'Verified bundle, resize, interactive shell, fallback and cleanup'
} finally {
    [IO.File]::Delete($exe)
    [IO.File]::Delete($dll)
    [IO.Directory]::Delete($folder)
}
