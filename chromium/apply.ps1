[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $ChromiumSrc,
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

$sourcePatch = Join-Path $PSScriptRoot 'compact-ax-tree.patch'
& git -C $sourceRoot apply --check --verbose $sourcePatch
if ($LASTEXITCODE -ne 0) {
    throw 'The patch failed its preflight against the Chromium checkout.'
}
if ($CheckOnly) {
    return
}

& git -C $sourceRoot apply --verbose $sourcePatch
if ($LASTEXITCODE -ne 0) {
    throw 'Could not apply the Chromium patch.'
}
