param([switch]$Repack, [switch]$Test)
$ErrorActionPreference = 'Stop'
$sourceRoot = $PSScriptRoot
$outputRoot = Join-Path (Split-Path $sourceRoot -Parent) 'artifacts'
New-Item -ItemType Directory -Path $outputRoot -Force | Out-Null
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$references = @('/r:System.Management.dll','/r:System.Windows.Forms.dll','/r:System.Drawing.dll','/r:System.Web.Extensions.dll','/r:System.IO.Compression.dll','/r:System.IO.Compression.FileSystem.dll','/r:System.Security.dll')
$sources = @('VersionWatch.cs','Monitor.cs','Runtime.cs','TrayApp.cs','SecuritySettings.cs','CloudflareSite.cs','OpenCodeService.cs','Preview.cs') | ForEach-Object { Join-Path $sourceRoot $_ }
if ($Test) {
    foreach ($name in @('VersionWatchTests','MonitorTests','SecurityTests','DualServiceTests')) {
        & $compiler /nologo /target:exe /platform:x64 "/main:CodexWebTray.$name" "/out:$outputRoot\$name.exe" @references @sources "$sourceRoot\$name.cs"
        if ($LASTEXITCODE -ne 0) { throw "$name compilation failed" }
        & "$outputRoot\$name.exe"
        if ($LASTEXITCODE -ne 0) { throw "$name failed" }
    }
}
& $compiler /nologo /target:exe /platform:x64 /main:CodexWebTray.BuildAssets "/out:$outputRoot\BuildAssets.exe" @references @sources "$sourceRoot\BuildAssets.cs"
if ($LASTEXITCODE -ne 0) { throw 'Icon build failed' }
& "$outputRoot\BuildAssets.exe" $outputRoot
$archive = Join-Path $outputRoot 'payload.zip'
if ($Repack -and (Test-Path $archive)) { Remove-Item -LiteralPath $archive }
if (-not (Test-Path $archive)) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory("$sourceRoot\payload", $archive, [IO.Compression.CompressionLevel]::Optimal, $false)
}
$hash = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText("$outputRoot\payload.id",$hash.Substring(0,16))
Add-Type -AssemblyName System.IO.Compression.FileSystem
$trayVersion = [regex]::Match([IO.File]::ReadAllText("$sourceRoot\TrayApp.cs"), 'internal const string Version = "([^"]+)";').Groups[1].Value
$payload = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    $entry = ($payload.Entries | Where-Object { $_.FullName -replace '\\','/' -eq 'app/dist/index.html' })
    if (-not $entry) { throw 'Missing app/dist/index.html in payload' }
    $reader = [IO.StreamReader]::new($entry.Open())
    try { $entryAsset = [regex]::Match($reader.ReadToEnd(), 'src="(/assets/[^"]+\.js)"').Groups[1].Value }
    finally { $reader.Dispose() }
    if (-not $trayVersion -or -not $entryAsset) { throw 'Missing tray version or frontend entry asset' }
    $assetEntry = ($payload.Entries | Where-Object { $_.FullName -replace '\\','/' -eq ('app/dist' + $entryAsset) })
    if (-not $assetEntry) { throw "Missing entry asset $entryAsset in payload" }
    $reader = [IO.StreamReader]::new($assetEntry.Open())
    try { $matchingVersion = $reader.ReadToEnd().Contains('"' + $trayVersion + '"') }
    finally { $reader.Dispose() }
    if (-not $matchingVersion) { throw "Payload frontend does not match tray $trayVersion. Rebuild the frontend, run tray/package.cjs with a fresh tray/payload, then build with -Repack." }
} finally { $payload.Dispose() }
& $compiler /nologo /target:winexe /platform:x64 /optimize+ "/out:$outputRoot\CodexWebTray.exe" "/win32icon:$outputRoot\app.ico" "/win32manifest:$sourceRoot\app.manifest" "/resource:$archive,payload.zip" "/resource:$outputRoot\payload.id,payload.id" "/resource:$sourceRoot\github-mark.png,github-mark.png" @references @sources
if ($LASTEXITCODE -ne 0) { throw 'Tray build failed' }
Get-FileHash "$outputRoot\CodexWebTray.exe" -Algorithm SHA256
