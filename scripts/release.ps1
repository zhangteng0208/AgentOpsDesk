param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^\d+\.\d+\.\d+$')]
    [string]$Version,
    [switch]$Publish,
    [string]$Repo = 'zhangteng0208/AgentOpsDesk'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$distRoot = Join-Path $root '_dist'
$dist = Join-Path $distRoot "v$Version"
$payload = Join-Path $dist 'payload'

Write-Host "==> Building AgentOps Desk v$Version"
if (Test-Path -LiteralPath $dist) { Remove-Item -LiteralPath $dist -Recurse -Force }
New-Item -ItemType Directory -Force -Path $payload | Out-Null

$env:CARGO_TARGET_DIR = Join-Path $root 'rust\target'
cargo test --manifest-path (Join-Path $root 'rust\Cargo.toml') --workspace --quiet
if ($LASTEXITCODE -ne 0) { throw 'Rust tests failed.' }
cargo build --manifest-path (Join-Path $root 'rust\Cargo.toml') --release --locked -p desk-app -p desk-updater
if ($LASTEXITCODE -ne 0) { throw 'Rust release build failed.' }
Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'release\desk-app.exe') -Destination (Join-Path $payload 'AgentOpsDesk.exe')
Copy-Item -LiteralPath (Join-Path $env:CARGO_TARGET_DIR 'release\desk-updater.exe') -Destination (Join-Path $payload 'AgentOpsDesk.Updater.exe')

# Runtime resources. The host, bridge, collectors and updater are native Rust.
# Only the unmodified UI assets and the existing foreground-window OCR helpers are shipped.
foreach ($dir in @('app', 'skin', 'tools')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $payload $dir) | Out-Null
}
foreach ($file in @('app\index.html', 'tools\wecom-watch.ps1', 'tools\wecom-ocr.ps1', 'tools\wecom-crop.ps1')) {
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $payload $file)
}
Get-ChildItem -LiteralPath (Join-Path $root 'skin') -Filter '*.js' -File |
    Copy-Item -Destination (Join-Path $payload 'skin')

# Refuse to package a tree with missing runtime files or local secrets.
foreach ($required in @('AgentOpsDesk.exe', 'AgentOpsDesk.Updater.exe',
    'app\index.html', 'skin\00-hud-frame.js', 'skin\sys-panel.js', 'skin\git-panel.js', 'skin\mail-panel.js',
    'skin\usage-panel.js', 'skin\sysproc-panel.js', 'tools\wecom-watch.ps1')) {
    if (-not (Test-Path -LiteralPath (Join-Path $payload $required) -PathType Leaf)) {
        throw "Package is missing $required"
    }
}
foreach ($private in @('config.json', 'mail.json', 'wecom.json', 'od-session.json', 'git-repos.json', 'app.log')) {
    if (Test-Path -LiteralPath (Join-Path $payload $private)) { throw "Private file entered package: $private" }
}

$assetName = 'AgentOpsDesk-win-x64.zip'
$zip = Join-Path $dist $assetName
$checksum = "$zip.sha256"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $false)
$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
[System.IO.File]::WriteAllText($checksum, "$hash  $assetName`n", [System.Text.Encoding]::ASCII)
Write-Host ("==> Packaged {0:N1} MB  SHA256 {1}" -f ((Get-Item -LiteralPath $zip).Length / 1MB), $hash)

if (-not $Publish) {
    Write-Host "Staged at $dist (not uploaded)."
    exit 0
}

$tag = "v$Version"
$notes = Join-Path $root "release-notes\$tag.md"
$args = @('release', 'create', $tag, $zip, $checksum, '--repo', $Repo, '--title', "AgentOps Desk $tag", '--latest')
if (Test-Path -LiteralPath $notes) {
    $args += @('--notes-file', $notes)
} else {
    $args += '--generate-notes'
}
& gh @args
if ($LASTEXITCODE -ne 0) { throw 'GitHub release creation failed.' }
Write-Host "Published https://github.com/$Repo/releases/tag/$tag"
