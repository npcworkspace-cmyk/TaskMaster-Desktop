[CmdletBinding()]
param(
    [string] $ChromiumSrc,
    [string] $ElectronSrc
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$profileRoot = Join-Path ([IO.Path]::GetTempPath()) ('taskmaster-preflight-' + [guid]::NewGuid().ToString('N'))
$oldProfile = $env:TASKMASTER_DATA_DIR
$oldBackend = $env:TASKMASTER_AX_BACKEND

if ($ChromiumSrc) {
    & (Join-Path $PSScriptRoot 'apply.ps1') -ChromiumSrc $ChromiumSrc -ElectronSrc $ElectronSrc -CheckOnly
}

Push-Location -LiteralPath $repo
try {
    & node.exe --check (Join-Path $PSScriptRoot 'native-smoke.cjs')
    if ($LASTEXITCODE -ne 0) { throw 'The native acceptance script failed its syntax check.' }
    foreach ($test in 'test', 'test:focused', 'test:semantic', 'test:frames', 'test:desktop') {
        $env:TASKMASTER_DATA_DIR = Join-Path $profileRoot ($test.Replace(':', '-'))
        $env:TASKMASTER_AX_BACKEND = if ($test -eq 'test') { $null } else { 'standard' }
        & npm.cmd run $test
        if ($LASTEXITCODE -ne 0) { throw "Preflight failed in $test (exit $LASTEXITCODE)." }
    }
    Write-Output 'Application preflight passed using the standard Chromium backend.'
} finally {
    $env:TASKMASTER_DATA_DIR = $oldProfile
    $env:TASKMASTER_AX_BACKEND = $oldBackend
    Pop-Location
}
