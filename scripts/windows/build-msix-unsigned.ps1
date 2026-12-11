#Requires -Version 7.0
<#
.SYNOPSIS
  Build a reproducible unsigned Windows x64 MSIX package for Browxai
  (RFC 0028 sections 7.1, 7.2, 8.2, 8.3).

.DESCRIPTION
  Stages:
    - Browxai.App Release x64 WinUI 3 output (verified zero WebView2 files)
    - Pinned official win-x64 Node.js runtime (SHA-256 verified against packaging/node-pins.json)
    - Hoisted zero-symlink production node_modules and dist/
    - Resources\bin\browxai.exe CLI launcher shim (browxai-cli-shim)
    - Optional Resources\helpers\browxai-desktop-helper.exe (strict SHA-256 verification required)
    - Packaging assets, THIRD_PARTY_NOTICES.md, sbom.cdx.json, and stamped AppxManifest.xml

  Runs scripts/windows/verify-msix-payload.mjs to enforce zero WebView2 files,
  zero symlinks, zero signing/secret files, minimal manifest capabilities, and
  emits payload-manifest.sha256 before invoking MakeAppx.exe pack.

  SECURITY: This script NEVER signs binaries or packages and NEVER accepts
  certificates, private keys, or Microsoft Partner Center credentials.
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$OutDir,

  [string]$AppBuildDir = "",
  [string]$DistDir = "",
  [string]$NodeZipPath = "",
  [string]$DeployDir = "",
  [string]$CliShimPath = "",
  [string]$HelperPath = "",
  [string]$HelperSha256 = "",
  [string]$SbomPath = "",

  # Clearly fake placeholders by default for CI and local dev builds.
  # A release operator supplies Store-reserved values locally at submission time.
  [string]$PackageName = "Kalebtec.Browxai.Placeholder",
  [string]$Publisher = "CN=PlaceholderPublisher",
  [string]$PublisherDisplayName = "Kalebtec (Placeholder)",

  [switch]$StageOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true

function Fail([string]$Message) {
  throw "build-msix-unsigned: $Message"
}

function Get-LowerSha256([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-OutsideRepo([string]$RepoRoot, [string]$Candidate) {
  $resolvedRepo = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  $resolvedOut = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  if ($resolvedOut.StartsWith($resolvedRepo, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail "OutDir must be outside the repository tree so build artifacts are never committed: $Candidate"
  }
}

function Find-MakeAppx {
  $onPath = Get-Command MakeAppx.exe -ErrorAction SilentlyContinue
  if ($onPath) { return $onPath.Source }
  $sdkRoot = Join-Path ${env:ProgramFiles(x86)} "Windows Kits\10\bin"
  if (Test-Path -LiteralPath $sdkRoot) {
    $candidates = Get-ChildItem -LiteralPath $sdkRoot -Directory |
      Where-Object { $_.Name -match '^10\.0\.' } |
      Sort-Object Name -Descending
    foreach ($dir in $candidates) {
      $exe = Join-Path $dir.FullName "x64\MakeAppx.exe"
      if (Test-Path -LiteralPath $exe) { return $exe }
    }
  }
  Fail "MakeAppx.exe not found on PATH or under Windows Kits 10 SDK bin\10.0.*\x64."
}

function Assert-NoReparsePoints([string]$RootPath) {
  $items = Get-ChildItem -LiteralPath $RootPath -Recurse -Force
  foreach ($item in $items) {
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail "Reparse point / symlink forbidden in staged tree: $($item.FullName)"
    }
  }
}

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $OutDir

$PkgJsonPath = Join-Path $RepoRoot "package.json"
$PinsPath = Join-Path $RepoRoot "packaging\node-pins.json"
$ManifestTemplatePath = Join-Path $RepoRoot "packaging\windows\Package.appxmanifest.template"
$AssetsDir = Join-Path $RepoRoot "packaging\windows\Assets"
$VerifierScript = Join-Path $RepoRoot "scripts\windows\verify-msix-payload.mjs"

foreach ($req in @($PkgJsonPath, $PinsPath, $ManifestTemplatePath, $AssetsDir, $VerifierScript)) {
  if (-not (Test-Path -LiteralPath $req)) {
    Fail "Required repository file/directory missing: $req"
  }
}

# 1. Read app version and win-x64 Node pin
$pkg = Get-Content -LiteralPath $PkgJsonPath -Raw | ConvertFrom-Json
$appVersion = [string]$pkg.version
if ($appVersion -notmatch '^(\d+)\.(\d+)\.(\d+)$') {
  Fail "package.json version '$appVersion' must be strict X.Y.Z for MSIX packaging."
}
$msixVersion = "$appVersion.0"

$pins = Get-Content -LiteralPath $PinsPath -Raw | ConvertFrom-Json
$nodeVersion = [string]$pins.version
$winPin = $pins.tarballs.'win-x64'
if (-not $winPin) {
  Fail "packaging/node-pins.json is missing tarballs.win-x64."
}
$nodeFile = [string]$winPin.filename
$nodePinSha = ([string]$winPin.sha256).ToLowerInvariant()
if ($nodeFile -ne "node-v$nodeVersion-win-x64.zip") {
  Fail "Unexpected win-x64 pin filename '$nodeFile' for Node $nodeVersion."
}
if ($nodePinSha -notmatch '^[0-9a-f]{64}$') {
  Fail "Invalid win-x64 SHA-256 pin in packaging/node-pins.json."
}

# Resolve optional helper from parameters or BROWXAI_* environment variables (strictly paired with SHA-256)
if ([string]::IsNullOrWhiteSpace($HelperPath) -and -not [string]::IsNullOrWhiteSpace($env:BROWXAI_WIN_DESKTOP_HELPER)) {
  $HelperPath = $env:BROWXAI_WIN_DESKTOP_HELPER.Trim()
}
if ([string]::IsNullOrWhiteSpace($HelperSha256) -and -not [string]::IsNullOrWhiteSpace($env:BROWXAI_WIN_DESKTOP_HELPER_SHA256)) {
  $HelperSha256 = $env:BROWXAI_WIN_DESKTOP_HELPER_SHA256.Trim()
}
if (-not [string]::IsNullOrWhiteSpace($HelperPath)) {
  if ([string]::IsNullOrWhiteSpace($HelperSha256) -or $HelperSha256 -notmatch '^[0-9a-fA-F]{64}$') {
    Fail "Bundling browxai-desktop-helper.exe requires a 64-hex SHA-256 via -HelperSha256 or BROWXAI_WIN_DESKTOP_HELPER_SHA256."
  }
  if (-not (Test-Path -LiteralPath $HelperPath)) {
    Fail "Helper binary not found: $HelperPath"
  }
  $actualHelperSha = Get-LowerSha256 $HelperPath
  if ($actualHelperSha -ne $HelperSha256.ToLowerInvariant()) {
    Fail "Helper binary SHA-256 mismatch: expected $($HelperSha256.ToLowerInvariant()), got $actualHelperSha."
  }
}

$WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("browxai-msix-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null

try {
  # 2. Obtain and verify official win-x64 Node archive
  if ([string]::IsNullOrWhiteSpace($NodeZipPath)) {
    $NodeZipPath = Join-Path $WorkDir $nodeFile
    $nodeUrl = "https://nodejs.org/dist/v$nodeVersion/$nodeFile"
    Write-Host "build-msix-unsigned: downloading $nodeUrl"
    Invoke-WebRequest -Uri $nodeUrl -OutFile $NodeZipPath -UseBasicParsing
  }
  if (-not (Test-Path -LiteralPath $NodeZipPath)) {
    Fail "Node archive not found: $NodeZipPath"
  }
  $actualNodeSha = Get-LowerSha256 $NodeZipPath
  if ($actualNodeSha -ne $nodePinSha) {
    Fail "Node archive SHA-256 mismatch: expected $nodePinSha, got $actualNodeSha."
  }

  $nodeExtractDir = Join-Path $WorkDir "node-extract"
  Expand-Archive -LiteralPath $NodeZipPath -DestinationPath $nodeExtractDir -Force
  $nodeStem = Join-Path $nodeExtractDir "node-v$nodeVersion-win-x64"
  $nodeExeSrc = Join-Path $nodeStem "node.exe"
  $nodeLicenseSrc = Join-Path $nodeStem "LICENSE"
  if (-not (Test-Path -LiteralPath $nodeExeSrc) -or -not (Test-Path -LiteralPath $nodeLicenseSrc)) {
    Fail "Extracted Node archive is missing node.exe or LICENSE."
  }

  # 3. Verify or build dist/
  if ([string]::IsNullOrWhiteSpace($DistDir)) {
    $DistDir = Join-Path $RepoRoot "dist"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $DistDir "cli.js"))) {
    Fail "dist/cli.js not found in $DistDir. Run pnpm build first or pass -DistDir."
  }

  # 4. Build Browxai.App Release x64 unless supplied
  if ([string]::IsNullOrWhiteSpace($AppBuildDir)) {
    Push-Location (Join-Path $RepoRoot "windows")
    try {
      dotnet restore Browxai.App\Browxai.App.csproj --locked-mode --configfile nuget.config
      dotnet build Browxai.App\Browxai.App.csproj --configuration Release --no-restore -p:Platform=x64
    } finally {
      Pop-Location
    }
    $AppBuildDir = Join-Path $RepoRoot "windows\Browxai.App\bin\x64\Release\net10.0-windows10.0.26100.0\win-x64"
    if (-not (Test-Path -LiteralPath (Join-Path $AppBuildDir "Browxai.App.exe"))) {
      $fallbackDir = Join-Path $RepoRoot "windows\Browxai.App\bin\x64\Release\net10.0-windows10.0.26100.0"
      if (Test-Path -LiteralPath (Join-Path $fallbackDir "Browxai.App.exe")) {
        $AppBuildDir = $fallbackDir
      }
    }
  }
  if (-not (Test-Path -LiteralPath (Join-Path $AppBuildDir "Browxai.App.exe"))) {
    Fail "Browxai.App.exe not found in $AppBuildDir."
  }

  # 5. Build thin CLI launcher shim unless supplied
  if ([string]::IsNullOrWhiteSpace($CliShimPath)) {
    Push-Location (Join-Path $RepoRoot "helpers\desktop")
    try {
      cargo build --release --locked --bin browxai-cli-shim
    } finally {
      Pop-Location
    }
    $CliShimPath = Join-Path $RepoRoot "helpers\desktop\target\release\browxai-cli-shim.exe"
  }
  if (-not (Test-Path -LiteralPath $CliShimPath)) {
    Fail "CLI shim binary not found: $CliShimPath"
  }

  # 6. Prepare hoisted, zero-symlink production node_modules
  if ([string]::IsNullOrWhiteSpace($DeployDir)) {
    $pnpmDeploy = Join-Path $WorkDir "deploy"
    Push-Location $RepoRoot
    try {
      $env:npm_config_ignore_scripts = "true"
      pnpm --filter browxai deploy --prod $pnpmDeploy
    } finally {
      Pop-Location
    }
    $deployLock = Join-Path $pnpmDeploy "node_modules\.pnpm\lock.yaml"
    if (-not (Test-Path -LiteralPath $deployLock)) {
      Fail "pnpm deploy did not emit node_modules\.pnpm\lock.yaml."
    }
    $DeployDir = Join-Path $WorkDir "prod"
    New-Item -ItemType Directory -Path $DeployDir -Force | Out-Null
    $prodPkg = [ordered]@{
      name = $pkg.name
      version = $pkg.version
      private = $true
      dependencies = $pkg.dependencies
      pnpm = $pkg.pnpm
    }
    ($prodPkg | ConvertTo-Json -Depth 10) | Set-Content -LiteralPath (Join-Path $DeployDir "package.json") -Encoding UTF8
    Copy-Item -LiteralPath $deployLock -Destination (Join-Path $DeployDir "pnpm-lock.yaml")
    "node-linker=hoisted`nignore-scripts=true`n" | Set-Content -LiteralPath (Join-Path $DeployDir ".npmrc") -Encoding ASCII
    Push-Location $DeployDir
    try {
      pnpm install --frozen-lockfile --prod --ignore-scripts
    } finally {
      Pop-Location
    }
  }
  $prodNodeModules = Join-Path $DeployDir "node_modules"
  if (-not (Test-Path -LiteralPath $prodNodeModules)) {
    Fail "Production node_modules not found in $DeployDir."
  }

  # 7. Stage MSIX layout
  $StageDir = Join-Path $WorkDir "stage"
  New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Assets") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\node") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\app\dist") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\app\node_modules") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\bin") -Force | Out-Null

  Copy-Item -Path (Join-Path $AppBuildDir "*") -Destination $StageDir -Recurse -Force
  Copy-Item -Path (Join-Path $AssetsDir "*.png") -Destination (Join-Path $StageDir "Assets") -Force
  Copy-Item -LiteralPath $nodeExeSrc -Destination (Join-Path $StageDir "Resources\node\node.exe")
  Copy-Item -LiteralPath $nodeLicenseSrc -Destination (Join-Path $StageDir "Resources\node\node-LICENSE")
  Copy-Item -Path (Join-Path $DistDir "*") -Destination (Join-Path $StageDir "Resources\app\dist") -Recurse -Force
  Copy-Item -LiteralPath $PkgJsonPath -Destination (Join-Path $StageDir "Resources\app\package.json")
  Copy-Item -Path (Join-Path $prodNodeModules "*") -Destination (Join-Path $StageDir "Resources\app\node_modules") -Recurse -Force
  Copy-Item -LiteralPath $CliShimPath -Destination (Join-Path $StageDir "Resources\bin\browxai.exe")

  if (-not [string]::IsNullOrWhiteSpace($HelperPath)) {
    New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\helpers") -Force | Out-Null
    Copy-Item -LiteralPath $HelperPath -Destination (Join-Path $StageDir "Resources\helpers\browxai-desktop-helper.exe")
  }

  # Strip pnpm metadata / .bin from hoisted node_modules
  $stagedNm = Join-Path $StageDir "Resources\app\node_modules"
  $stagedPnpmDir = Join-Path $stagedNm ".pnpm"
  if (Test-Path -LiteralPath $stagedPnpmDir) {
    $nonLock = Get-ChildItem -LiteralPath $stagedPnpmDir -Force | Where-Object { $_.Name -ne "lock.yaml" }
    if ($nonLock) {
      Fail "Resources\app\node_modules\.pnpm holds packages; node_modules is not hoisted."
    }
    Remove-Item -LiteralPath $stagedPnpmDir -Recurse -Force
  }
  Get-ChildItem -LiteralPath $stagedNm -Directory -Recurse -Filter ".bin" -Force |
    Remove-Item -Recurse -Force
  foreach ($meta in @(".modules.yaml", ".package-lock.json")) {
    $metaPath = Join-Path $stagedNm $meta
    if (Test-Path -LiteralPath $metaPath) { Remove-Item -LiteralPath $metaPath -Force }
  }

  # Compose THIRD_PARTY_NOTICES.md with bundled Node.js notice
  $noticesOut = Join-Path $StageDir "Resources\THIRD_PARTY_NOTICES.md"
  $noticesBody = ""
  $repoNotices = Join-Path $RepoRoot "THIRD_PARTY_NOTICES.md"
  if (Test-Path -LiteralPath $repoNotices) {
    $noticesBody = (Get-Content -LiteralPath $repoNotices -Raw) + "`n"
  }
  $noticesBody += @"
## Bundled runtime: Node.js $nodeVersion

This MSIX package bundles the unmodified official Node.js $nodeVersion binary for win-x64,
taken from https://nodejs.org/dist/v$nodeVersion/$nodeFile (SHA-256 $nodePinSha).
Node.js is released under the MIT license. Its full license text is in Resources\node\node-LICENSE.
"@
  Set-Content -LiteralPath $noticesOut -Value $noticesBody -Encoding UTF8

  # Stage SBOM (pre-generated or generated via pnpm sbom)
  if ([string]::IsNullOrWhiteSpace($SbomPath)) {
    $repoSbom = Join-Path $RepoRoot "sbom.cdx.json"
    if (Test-Path -LiteralPath $repoSbom) {
      $SbomPath = $repoSbom
    } else {
      $SbomPath = Join-Path $WorkDir "sbom.cdx.json"
      Push-Location $RepoRoot
      try {
        pnpm exec cdxgen -t pnpm -o $SbomPath --no-recurse .
      } finally {
        Pop-Location
      }
    }
  }
  if (-not (Test-Path -LiteralPath $SbomPath)) {
    Fail "SBOM file not found: $SbomPath"
  }
  Copy-Item -LiteralPath $SbomPath -Destination (Join-Path $StageDir "Resources\sbom.cdx.json")

  # Stamp AppxManifest.xml via XML DOM (no brittle regex edits)
  [xml]$manifestXml = Get-Content -LiteralPath $ManifestTemplatePath -Raw
  $nsMgr = New-Object System.Xml.XmlNamespaceManager($manifestXml.NameTable)
  $nsMgr.AddNamespace("m", "http://schemas.microsoft.com/appx/manifest/foundation/windows10")
  $identityNode = $manifestXml.SelectSingleNode("/m:Package/m:Identity", $nsMgr)
  $pubDisplayNode = $manifestXml.SelectSingleNode("/m:Package/m:Properties/m:PublisherDisplayName", $nsMgr)
  if (-not $identityNode -or -not $pubDisplayNode) {
    Fail "Package.appxmanifest.template is missing Identity or PublisherDisplayName."
  }
  $identityNode.SetAttribute("Name", $PackageName)
  $identityNode.SetAttribute("Publisher", $Publisher)
  $identityNode.SetAttribute("Version", $msixVersion)
  $pubDisplayNode.InnerText = $PublisherDisplayName
  $manifestOut = Join-Path $StageDir "AppxManifest.xml"
  $manifestXml.Save($manifestOut)

  # 8. Enforce Windows reparse-point gate and run cross-platform payload auditor
  Assert-NoReparsePoints -RootPath $StageDir

  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
  $payloadManifestOut = Join-Path $OutDir "payload-manifest.sha256"
  $verifyArgs = @($VerifierScript, "--stage", $StageDir, "--write-manifest", $payloadManifestOut)
  if ($PackageName -eq "Kalebtec.Browxai.Placeholder" -and $Publisher -eq "CN=PlaceholderPublisher") {
    $verifyArgs += "--require-placeholder-identity"
  }
  & node @verifyArgs

  if ($StageOnly) {
    $stageDest = Join-Path $OutDir "staged-msix"
    if (Test-Path -LiteralPath $stageDest) { Remove-Item -LiteralPath $stageDest -Recurse -Force }
    Copy-Item -LiteralPath $StageDir -Destination $stageDest -Recurse -Force
    Write-Host "build-msix-unsigned: staged tree written to $stageDest"
    return
  }

  # 9. Pack unsigned MSIX via MakeAppx.exe (ZERO signing)
  $makeAppx = Find-MakeAppx
  $msixName = "browxai-$appVersion-windows-x64-unsigned.msix"
  $msixPath = Join-Path $OutDir $msixName
  & $makeAppx pack /d $StageDir /p $msixPath /nv /o

  $msixSha = Get-LowerSha256 $msixPath
  "$msixSha  $msixName" | Set-Content -LiteralPath "$msixPath.sha256" -Encoding ASCII
  Write-Host "build-msix-unsigned: wrote $msixPath ($msixSha)"
} finally {
  if (Test-Path -LiteralPath $WorkDir) {
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
