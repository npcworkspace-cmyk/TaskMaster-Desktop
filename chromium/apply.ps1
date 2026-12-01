[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $ChromiumSrc,
    [string] $ElectronSrc,
    [switch] $AxOnly,
    [switch] $CheckOnly
)

$ErrorActionPreference = 'Stop'
$sourceRoot = (Resolve-Path -LiteralPath $ChromiumSrc).Path
$versionFile = Join-Path $sourceRoot 'chrome/VERSION'
$actualVersion = ConvertFrom-StringData -StringData (Get-Content -LiteralPath $versionFile -Raw)
$version = @($actualVersion.MAJOR, $actualVersion.MINOR, $actualVersion.BUILD, $actualVersion.PATCH) -join '.'
if ($version -ne '156.0.8078.109') {
    throw "Expected Chromium 156.0.8078.109. This checkout reports $version."
}

$patches = @(
    [PSCustomObject]@{ Root = $sourceRoot; Path = (Join-Path $PSScriptRoot 'compact-ax-tree.patch') }
)
if (-not $AxOnly) {
    if (-not $ElectronSrc) {
        $ElectronSrc = Join-Path $sourceRoot 'electron'
    }
    $electronRoot = (Resolve-Path -LiteralPath $ElectronSrc).Path
    $electronDeps = Get-Content -LiteralPath (Join-Path $electronRoot 'DEPS') -Raw
    if ($electronDeps -notmatch "'chromium_version'\s*:\s*'156\.0\.8078\.109'") {
        throw 'The expected Electron v45.5.0 Chromium pin was not found.'
    }
    $patches += [PSCustomObject]@{ Root = $sourceRoot; Path = (Join-Path $PSScriptRoot 'bound-apc-and-validate-target.patch') }
    $patches += [PSCustomObject]@{ Root = $electronRoot; Path = (Join-Path $PSScriptRoot 'electron-apc-bridge.patch') }
}

foreach ($patch in $patches) {
    & git -C $patch.Root apply --check --verbose $patch.Path
    if ($LASTEXITCODE -ne 0) {
        throw "Patch preflight failed for $($patch.Path)."
    }
}
if ($CheckOnly) {
    return
}

foreach ($patch in $patches) {
    & git -C $patch.Root apply --verbose $patch.Path
    if ($LASTEXITCODE -ne 0) {
        throw "Could not apply $($patch.Path)."
    }
}
