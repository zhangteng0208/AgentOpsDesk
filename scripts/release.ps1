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

$mainPublish = Join-Path $dist 'publish-main'
$updaterPublish = Join-Path $dist 'publish-updater'
$common = @('-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
    '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-p:EnableCompressionInSingleFile=true', '-p:DebugType=None', '-p:DebugSymbols=false',
    "-p:Version=$Version", '-o')

dotnet publish (Join-Path $root 'src\AgentOpsDesk.csproj') @common $mainPublish --nologo -v:minimal
if ($LASTEXITCODE -ne 0) { throw 'Main application publish failed.' }
dotnet publish (Join-Path $root 'updater\AgentOpsDesk.Updater.csproj') @common $updaterPublish --nologo -v:minimal
if ($LASTEXITCODE -ne 0) { throw 'Updater publish failed.' }

Copy-Item -LiteralPath (Join-Path $mainPublish 'AgentOpsDesk.exe') -Destination $payload
Copy-Item -LiteralPath (Join-Path $updaterPublish 'AgentOpsDesk.Updater.exe') -Destination $payload

# Runtime resources. Development backups and local configuration never enter a package.
foreach ($dir in @('app', 'app\lib', 'app\sources', 'skin', 'node', 'tools')) {
    New-Item -ItemType Directory -Force -Path (Join-Path $payload $dir) | Out-Null
}
foreach ($file in @('app\dsh-bridge.mjs', 'app\index.html', 'app\lib\core.mjs', 'app\lib\imap.mjs',
    'node\node.exe', 'tools\wecom-watch.ps1', 'tools\wecom-ocr.ps1', 'tools\wecom-crop.ps1',
    'tools\dsh-usage.mjs', 'tools\od-usage.mjs')) {
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination (Join-Path $payload $file)
}
Get-ChildItem -LiteralPath (Join-Path $root 'app\sources') -Filter '*.mjs' -File |
    Copy-Item -Destination (Join-Path $payload 'app\sources')
Get-ChildItem -LiteralPath (Join-Path $root 'skin') -Filter '*.js' -File |
    Copy-Item -Destination (Join-Path $payload 'skin')

# Refuse to package a tree with missing runtime files or local secrets.
foreach ($required in @('AgentOpsDesk.exe', 'AgentOpsDesk.Updater.exe', 'node\node.exe',
    'app\dsh-bridge.mjs', 'app\lib\core.mjs', 'skin\sys-panel.js')) {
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
