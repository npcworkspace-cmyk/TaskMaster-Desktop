[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $BuildDirectory,
    [ValidateRange(1, 64)]
    [int] $Jobs = 10
)

$ErrorActionPreference = 'Stop'
$out = (Resolve-Path -LiteralPath $BuildDirectory).Path
if (-not (Test-Path -LiteralPath (Join-Path $out 'build.ninja') -PathType Leaf)) {
    throw 'The native build directory does not contain a generated Ninja graph.'
}

$names = @('page_content_proto_provider', 'inspector_dom_agent', 'ai_page_content_agent',
    'inspector_accessibility_agent', 'electron_api_web_contents')
$pattern = '^build (obj/[A-Za-z0-9_./-]+/(?:' + ($names -join '|') + ')\.obj):'
# GN adds an ignore rule for the entire output directory.
$found = @(& rg.exe --no-ignore --no-filename --no-heading --only-matching --replace '$1' -g '*.ninja' $pattern $out | Sort-Object -Unique)
if ($LASTEXITCODE -gt 1) { throw 'Could not read the generated Ninja graph.' }

$targets = foreach ($name in $names) {
    $matchesForName = @($found | Where-Object { $_.EndsWith('/' + $name + '.obj', [StringComparison]::Ordinal) })
    if ($matchesForName.Count -ne 1) {
        throw "Expected one default-toolchain object for $name, found $($matchesForName.Count)."
    }
    $matchesForName[0]
}

$autoninja = Get-Command autoninja.bat -CommandType Application -ErrorAction Stop
& $autoninja.Source -C $out --offline "-j$Jobs" @targets
if ($LASTEXITCODE -ne 0) { throw "Native object preflight failed (exit $LASTEXITCODE)." }
