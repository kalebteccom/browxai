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
    - Required Resources\helpers\browxai-desktop-helper.exe (strict SHA-256 verification required)
    - Packaging assets, THIRD_PARTY_NOTICES.md, sbom.cdx.json, and stamped AppxManifest.xml

  Runs scripts/windows/verify-msix-payload.mjs via the hash-checked pinned Node.js
  executable (never PATH node) to enforce zero WebView2 files, zero symlinks,
  native binary allowlist, zero signing/secret files, minimal manifest capabilities,
  and emits payload-manifest.sha256 before invoking absolute-path MakeAppx.exe pack.

  With -PackFromStaged, re-verifies an existing staged tree and payload-manifest.sha256
  using the hash-checked pinned Node.js binary and packs it with absolute-path MakeAppx.exe.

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
  [string]$MakeAppxPath = "",
  [string]$StagedDir = "",
  [string]$VerifyManifestPath = "",

  # Clearly fake placeholders by default for CI and local dev builds.
  # A release operator supplies Store-reserved values locally with -ReleaseMode.
  [string]$PackageName = "Kalebtec.Browxai.Placeholder",
  [string]$Publisher = "CN=PlaceholderPublisher",
  [string]$PublisherDisplayName = "Kalebtec (Placeholder)",

  [switch]$StageOnly,
  [switch]$PackFromStaged,
  [switch]$ReleaseMode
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

function Assert-PathChainNoReparse([string]$TargetPath, [string]$Label) {
  $full = [System.IO.Path]::GetFullPath($TargetPath)
  $current = $full
  while (-not [string]::IsNullOrEmpty($current)) {
    $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      Fail "$Label must not traverse a reparse point or symlink: $current"
    }
    $parent = [System.IO.Path]::GetDirectoryName($current)
    if ($parent -eq $current) { break }
    $current = $parent
  }
}

function Find-MakeAppx([string]$ExplicitPath = "") {
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    $trimmed = $ExplicitPath.Trim()
    if ($trimmed -notmatch '^[A-Za-z]:\\') {
      Fail "-MakeAppxPath must be an absolute local drive path: $trimmed"
    }
    if (-not (Test-Path -LiteralPath $trimmed -PathType Leaf)) {
      Fail "MakeAppx.exe not found at -MakeAppxPath: $trimmed"
    }
    $leaf = [System.IO.Path]::GetFileName($trimmed)
    if ($leaf -ne "MakeAppx.exe") {
      Fail "-MakeAppxPath must point directly to MakeAppx.exe (got '$leaf')."
    }
    Assert-PathChainNoReparse -TargetPath $trimmed -Label "MakeAppx.exe"
    return [System.IO.Path]::GetFullPath($trimmed)
  }

  $programFilesX86 = ${env:ProgramFiles(x86)}
  if ([string]::IsNullOrWhiteSpace($programFilesX86)) {
    Fail "ProgramFiles(x86) is unset; cannot locate Windows Kits 10 SDK MakeAppx.exe (pass -MakeAppxPath)."
  }
  $sdkRoot = Join-Path $programFilesX86 "Windows Kits\10\bin"
  if (Test-Path -LiteralPath $sdkRoot -PathType Container) {
    $candidates = Get-ChildItem -LiteralPath $sdkRoot -Directory |
      Where-Object { $_.Name -match '^10\.0\.' } |
      Sort-Object Name -Descending
    foreach ($dir in $candidates) {
      $exe = Join-Path $dir.FullName "x64\MakeAppx.exe"
      if (Test-Path -LiteralPath $exe -PathType Leaf) {
        Assert-PathChainNoReparse -TargetPath $exe -Label "MakeAppx.exe"
        return [System.IO.Path]::GetFullPath($exe)
      }
    }
  }
  Fail "MakeAppx.exe not found under Windows Kits 10 SDK ($sdkRoot\10.0.*\x64). PATH lookup is disabled; install Windows 11 SDK or pass an explicit absolute -MakeAppxPath."
}

function Assert-NoReparsePoints([string]$RootPath) {
  $rootItem = Get-Item -LiteralPath $RootPath -Force
  if (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    Fail "Reparse point / symlink forbidden as staged root: $RootPath"
  }
  $items = Get-ChildItem -LiteralPath $RootPath -Recurse -Force
  foreach ($item in $items) {
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail "Reparse point / symlink forbidden in staged tree: $($item.FullName)"
    }
  }
}

function Assert-Pe32PlusAmd64([string]$FilePath, [string]$Label) {
  $fs = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
  try {
    $br = [System.IO.BinaryReader]::new($fs)
    if ($fs.Length -lt 64) {
      Fail "$Label is too small to be a valid PE32+ image: $FilePath"
    }
    if ($br.ReadUInt16() -ne 0x5A4D) {
      Fail "$Label is missing PE MZ signature: $FilePath"
    }
    [void]$fs.Seek(60, [System.IO.SeekOrigin]::Begin)
    $peOffset = [int64]$br.ReadUInt32()
    if ($peOffset -lt 64 -or ($peOffset + 24) -gt $fs.Length) {
      Fail "$Label has invalid PE header offset ($peOffset): $FilePath"
    }
    [void]$fs.Seek($peOffset, [System.IO.SeekOrigin]::Begin)
    if ($br.ReadUInt32() -ne 0x00004550) {
      Fail "$Label is missing PE\0\0 signature: $FilePath"
    }
    $machine = $br.ReadUInt16()
    if ($machine -ne 0x8664) {
      Fail "$Label expected AMD64 PE machine type 0x8664, got 0x$($machine.ToString('x4')): $FilePath"
    }
    [void]$fs.Seek($peOffset + 20, [System.IO.SeekOrigin]::Begin)
    $sizeOfOptionalHeader = [int64]$br.ReadUInt16()
    $optOffset = $peOffset + 24
    if ($sizeOfOptionalHeader -lt 2 -or ($optOffset + 2) -gt $fs.Length) {
      Fail "$Label PE32+ optional header is too small: $FilePath"
    }
    [void]$fs.Seek($optOffset, [System.IO.SeekOrigin]::Begin)
    $optMagic = $br.ReadUInt16()
    if ($optMagic -ne 0x020B) {
      Fail "$Label expected PE32+ optional header magic 0x020B, got 0x$($optMagic.ToString('x4')): $FilePath"
    }
  } finally {
    $fs.Dispose()
  }
}

function Write-Sha256Sidecar([string]$Path, [string]$Hash, [string]$FileName) {
  Assert-PathChainNoReparse -TargetPath $Path -Label "SHA-256 sidecar"
  [System.IO.File]::WriteAllText($Path, "$Hash  $FileName`n", [System.Text.Encoding]::ASCII)
}

function Resolve-PinnedNodeArchive([string]$WorkDir, [string]$NodeZipOverride, [string]$NodeVersion, [string]$NodeFile, [string]$NodePinSha) {
  $zipPath = $NodeZipOverride
  if ([string]::IsNullOrWhiteSpace($zipPath)) {
    $zipPath = Join-Path $WorkDir $NodeFile
    $nodeUrl = "https://nodejs.org/dist/v$NodeVersion/$NodeFile"
    Write-Host "build-msix-unsigned: downloading $nodeUrl"
    Invoke-WebRequest -Uri $nodeUrl -OutFile $zipPath -UseBasicParsing
  }
  if (-not (Test-Path -LiteralPath $zipPath -PathType Leaf)) {
    Fail "Node archive not found: $zipPath"
  }
  Assert-PathChainNoReparse -TargetPath $zipPath -Label "Node archive"
  $actualNodeSha = Get-LowerSha256 $zipPath
  if ($actualNodeSha -ne $NodePinSha) {
    Fail "Node archive SHA-256 mismatch: expected $NodePinSha, got $actualNodeSha."
  }

  $nodeExtractDir = Join-Path $WorkDir "node-extract"
  Expand-Archive -LiteralPath $zipPath -DestinationPath $nodeExtractDir -Force
  $nodeStem = Join-Path $nodeExtractDir "node-v$NodeVersion-win-x64"
  $nodeExeSrc = Join-Path $nodeStem "node.exe"
  $nodeLicenseSrc = Join-Path $nodeStem "LICENSE"
  if (-not (Test-Path -LiteralPath $nodeExeSrc -PathType Leaf) -or -not (Test-Path -LiteralPath $nodeLicenseSrc -PathType Leaf)) {
    Fail "Extracted Node archive is missing node.exe or LICENSE."
  }
  return @{
    NodeExe = $nodeExeSrc
    NodeLicense = $nodeLicenseSrc
  }
}

if ($StageOnly -and $PackFromStaged) {
  Fail "-StageOnly and -PackFromStaged cannot be combined."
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

$WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("browxai-msix-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null
$origNpmIgnoreScripts = $env:npm_config_ignore_scripts
$hadNpmIgnoreScripts = Test-Path Env:npm_config_ignore_scripts

try {
  # Mode A: Re-verify an existing staged tree with hash-checked pinned node.exe and pack via SDK MakeAppx.exe
  if ($PackFromStaged) {
    $targetStageDir = if (-not [string]::IsNullOrWhiteSpace($StagedDir)) { $StagedDir } else { Join-Path $OutDir "staged-msix" }
    $targetManifest = if (-not [string]::IsNullOrWhiteSpace($VerifyManifestPath)) { $VerifyManifestPath } else { Join-Path $OutDir "payload-manifest.sha256" }
    Assert-PathChainNoReparse -TargetPath $targetStageDir -Label "Staged directory"
    Assert-PathChainNoReparse -TargetPath $targetManifest -Label "Payload manifest"
    Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $targetStageDir
    Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $targetManifest
    if (-not (Test-Path -LiteralPath $targetStageDir -PathType Container)) {
      Fail "Staged directory not found for -PackFromStaged: $targetStageDir"
    }
    if (-not (Test-Path -LiteralPath $targetManifest -PathType Leaf)) {
      Fail "Payload manifest not found for -PackFromStaged: $targetManifest"
    }

    Assert-NoReparsePoints -RootPath $targetStageDir
    $pinnedNode = Resolve-PinnedNodeArchive -WorkDir $WorkDir -NodeZipOverride $NodeZipPath -NodeVersion $nodeVersion -NodeFile $nodeFile -NodePinSha $nodePinSha
    $nodeExeSrc = $pinnedNode.NodeExe

    $stagedNodeExe = Join-Path $targetStageDir "Resources\node\node.exe"
    if (-not (Test-Path -LiteralPath $stagedNodeExe -PathType Leaf)) {
      Fail "Staged directory is missing Resources\node\node.exe."
    }
    if ((Get-LowerSha256 $stagedNodeExe) -ne (Get-LowerSha256 $nodeExeSrc)) {
      Fail "Staged Resources\node\node.exe does not match the pinned official Node.js $nodeVersion binary."
    }

    $verifyArgs = @($VerifierScript, "--stage", $targetStageDir, "--verify-manifest", $targetManifest)
    if ($ReleaseMode) {
      $verifyArgs += "--release-mode"
    }
    & $nodeExeSrc @verifyArgs
    if ($LASTEXITCODE -ne 0) {
      Fail "verify-msix-payload.mjs failed with exit code $LASTEXITCODE."
    }

    if ($ReleaseMode) {
      $stagedManifestXmlPath = Join-Path $targetStageDir "AppxManifest.xml"
      [xml]$stagedManifestXml = Get-Content -LiteralPath $stagedManifestXmlPath -Raw
      $stagedNsMgr = New-Object System.Xml.XmlNamespaceManager($stagedManifestXml.NameTable)
      $stagedNsMgr.AddNamespace("m", "http://schemas.microsoft.com/appx/manifest/foundation/windows10")
      $runtimeDep = $stagedManifestXml.SelectSingleNode("/m:Package/m:Dependencies/m:PackageDependency[contains(@Name, 'WindowsAppRuntime')]", $stagedNsMgr)
      if (-not $runtimeDep) {
        Write-Warning "build-msix-unsigned: -ReleaseMode staged AppxManifest.xml has no Microsoft.WindowsAppRuntime <PackageDependency>. Because Browxai.App.csproj currently uses WindowsAppSDKSelfContained=false (and framework-dependent .NET 10), verify runtime dependency declaration before Microsoft Store submission (see docs/windows-store-submission.md)."
      }
    }

    $makeAppx = Find-MakeAppx -ExplicitPath $MakeAppxPath
    Assert-PathChainNoReparse -TargetPath $OutDir -Label "OutDir"
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    $msixName = "browxai-$appVersion-windows-x64-unsigned.msix"
    $msixPath = Join-Path $OutDir $msixName
    Assert-PathChainNoReparse -TargetPath $msixPath -Label "MSIX output"
    $makeAppxArgs = @("pack", "/d", $targetStageDir, "/p", $msixPath, "/o")
    if (-not $ReleaseMode) {
      $makeAppxArgs += "/nv"
    }
    & $makeAppx @makeAppxArgs
    if ($LASTEXITCODE -ne 0) {
      Fail "MakeAppx.exe pack failed with exit code $LASTEXITCODE."
    }

    $msixSha = Get-LowerSha256 $msixPath
    Write-Sha256Sidecar -Path "$msixPath.sha256" -Hash $msixSha -FileName $msixName
    Write-Host "build-msix-unsigned: packed from verified staged tree to $msixPath ($msixSha)"
    return
  }

  # Mode B: Full stage (and optional pack)
  # Validate identity consistency and -ReleaseMode guard
  $isPlaceholderName = ($PackageName -eq "Kalebtec.Browxai.Placeholder") -or ($PackageName -imatch 'placeholder')
  $isPlaceholderPublisher = ($Publisher -eq "CN=PlaceholderPublisher") -or ($Publisher -imatch 'placeholder')
  $isPlaceholderDisplay = $PublisherDisplayName -imatch 'placeholder'
  if ($isPlaceholderName -ne $isPlaceholderPublisher) {
    Fail "Mixed placeholder and release identity is forbidden: supply both Store-reserved -PackageName and -Publisher, or keep both as placeholders."
  }
  if ((-not $isPlaceholderName) -and $isPlaceholderDisplay) {
    Fail "Mixed identity is forbidden: supply a non-placeholder -PublisherDisplayName when using Store-reserved -PackageName and -Publisher."
  }
  if ($ReleaseMode) {
    if ($isPlaceholderName -or $isPlaceholderPublisher -or $isPlaceholderDisplay -or ($msixVersion -eq "0.0.0.0")) {
      Fail "-ReleaseMode refuses placeholder identity values (Name, Publisher, PublisherDisplayName, or Version 0.0.0.0)."
    }
  }

  # Resolve REQUIRED desktop helper from parameters or BROWXAI_* environment variables (strictly paired with SHA-256)
  if ([string]::IsNullOrWhiteSpace($HelperPath) -and -not [string]::IsNullOrWhiteSpace($env:BROWXAI_WIN_DESKTOP_HELPER)) {
    $HelperPath = $env:BROWXAI_WIN_DESKTOP_HELPER.Trim()
  }
  if ([string]::IsNullOrWhiteSpace($HelperSha256) -and -not [string]::IsNullOrWhiteSpace($env:BROWXAI_WIN_DESKTOP_HELPER_SHA256)) {
    $HelperSha256 = $env:BROWXAI_WIN_DESKTOP_HELPER_SHA256.Trim()
  }
  if ([string]::IsNullOrWhiteSpace($HelperPath)) {
    Fail "browxai-desktop-helper.exe is required: pass -HelperPath and -HelperSha256 (or set BROWXAI_WIN_DESKTOP_HELPER and BROWXAI_WIN_DESKTOP_HELPER_SHA256)."
  }
  if ([string]::IsNullOrWhiteSpace($HelperSha256) -or $HelperSha256 -notmatch '^[0-9a-fA-F]{64}$') {
    Fail "Bundling browxai-desktop-helper.exe requires a 64-hex SHA-256 via -HelperSha256 or BROWXAI_WIN_DESKTOP_HELPER_SHA256."
  }
  if (-not (Test-Path -LiteralPath $HelperPath -PathType Leaf)) {
    Fail "Helper binary not found: $HelperPath"
  }
  Assert-PathChainNoReparse -TargetPath $HelperPath -Label "Helper binary"
  Assert-Pe32PlusAmd64 -FilePath $HelperPath -Label "Helper binary"
  $actualHelperSha = Get-LowerSha256 $HelperPath
  if ($actualHelperSha -ne $HelperSha256.ToLowerInvariant()) {
    Fail "Helper binary SHA-256 mismatch: expected $($HelperSha256.ToLowerInvariant()), got $actualHelperSha."
  }
  $helperByteLength = (Get-Item -LiteralPath $HelperPath).Length

  # 2. Obtain and verify official win-x64 Node archive
  $pinnedNode = Resolve-PinnedNodeArchive -WorkDir $WorkDir -NodeZipOverride $NodeZipPath -NodeVersion $nodeVersion -NodeFile $nodeFile -NodePinSha $nodePinSha
  $nodeExeSrc = $pinnedNode.NodeExe
  $nodeLicenseSrc = $pinnedNode.NodeLicense

  # 3. Verify dist/
  if ([string]::IsNullOrWhiteSpace($DistDir)) {
    $DistDir = Join-Path $RepoRoot "dist"
  }
  Assert-PathChainNoReparse -TargetPath $DistDir -Label "DistDir"
  if (-not (Test-Path -LiteralPath (Join-Path $DistDir "cli.js"))) {
    Fail "dist/cli.js not found in $DistDir. Run pnpm build first or pass -DistDir."
  }
  Assert-NoReparsePoints -RootPath $DistDir

  # 4. Build Browxai.App Release x64 unless supplied
  if ([string]::IsNullOrWhiteSpace($AppBuildDir)) {
    Push-Location (Join-Path $RepoRoot "windows")
    try {
      dotnet restore Browxai.App\Browxai.App.csproj --locked-mode --configfile nuget.config
      if ($LASTEXITCODE -ne 0) {
        Fail "dotnet restore failed with exit code $LASTEXITCODE."
      }
      dotnet build Browxai.App\Browxai.App.csproj --configuration Release --no-restore -p:Platform=x64 -p:Version=$appVersion -p:AssemblyVersion=$msixVersion -p:FileVersion=$msixVersion -p:InformationalVersion=$appVersion
      if ($LASTEXITCODE -ne 0) {
        Fail "dotnet build failed with exit code $LASTEXITCODE."
      }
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
  Assert-PathChainNoReparse -TargetPath $AppBuildDir -Label "AppBuildDir"
  if (-not (Test-Path -LiteralPath (Join-Path $AppBuildDir "Browxai.App.exe"))) {
    Fail "Browxai.App.exe not found in $AppBuildDir."
  }
  Assert-NoReparsePoints -RootPath $AppBuildDir

  # 5. Build thin CLI launcher shim unless supplied
  if ([string]::IsNullOrWhiteSpace($CliShimPath)) {
    Push-Location (Join-Path $RepoRoot "helpers\desktop")
    try {
      cargo build --release --locked --bin browxai-cli-shim
      if ($LASTEXITCODE -ne 0) {
        Fail "cargo build for browxai-cli-shim failed with exit code $LASTEXITCODE."
      }
    } finally {
      Pop-Location
    }
    $CliShimPath = Join-Path $RepoRoot "helpers\desktop\target\release\browxai-cli-shim.exe"
  }
  if (-not (Test-Path -LiteralPath $CliShimPath -PathType Leaf)) {
    Fail "CLI shim binary not found: $CliShimPath"
  }
  Assert-PathChainNoReparse -TargetPath $CliShimPath -Label "CLI shim binary"
  Assert-Pe32PlusAmd64 -FilePath $CliShimPath -Label "CLI shim binary"

  # 6. Prepare hoisted, zero-symlink production node_modules
  if ([string]::IsNullOrWhiteSpace($DeployDir)) {
    $pnpmDeploy = Join-Path $WorkDir "deploy"
    Push-Location $RepoRoot
    try {
      $env:npm_config_ignore_scripts = "true"
      # --legacy: pnpm 10 otherwise refuses a workspace that does not set inject-workspace-packages.
      pnpm --filter browxai deploy --legacy --prod $pnpmDeploy
      if ($LASTEXITCODE -ne 0) {
        Fail "pnpm deploy failed with exit code $LASTEXITCODE."
      }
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
    # Keeps only the `.` importer: a frozen install refuses the other workspace importers.
    & $nodeExeSrc (Join-Path $RepoRoot "scripts\trim-deploy-lockfile.mjs") $deployLock (Join-Path $DeployDir "pnpm-lock.yaml")
    if ($LASTEXITCODE -ne 0) {
      Fail "Could not prune the deploy lockfile."
    }
    "node-linker=hoisted`nignore-scripts=true`n" | Set-Content -LiteralPath (Join-Path $DeployDir ".npmrc") -Encoding ASCII
    Push-Location $DeployDir
    try {
      pnpm install --frozen-lockfile --prod --ignore-scripts
      if ($LASTEXITCODE -ne 0) {
        Fail "pnpm install for hoisted production node_modules failed with exit code $LASTEXITCODE."
      }
    } finally {
      Pop-Location
    }
  }
  Assert-PathChainNoReparse -TargetPath $DeployDir -Label "DeployDir"
  $prodNodeModules = Join-Path $DeployDir "node_modules"
  if (-not (Test-Path -LiteralPath $prodNodeModules)) {
    Fail "Production node_modules not found in $DeployDir."
  }
  Assert-NoReparsePoints -RootPath $prodNodeModules
  Assert-NoReparsePoints -RootPath $AssetsDir

  # 7. Stage MSIX layout
  $StageDir = Join-Path $WorkDir "stage"
  New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Assets") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\node") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\app\dist") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\app\node_modules") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\bin") -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $StageDir "Resources\helpers") -Force | Out-Null

  Copy-Item -Path (Join-Path $AppBuildDir "*") -Destination $StageDir -Recurse -Force
  Get-ChildItem -LiteralPath $StageDir -Filter "*.pdb" -Recurse -File -Force |
    Remove-Item -Force
  Copy-Item -Path (Join-Path $AssetsDir "*.png") -Destination (Join-Path $StageDir "Assets") -Force
  Copy-Item -LiteralPath $nodeExeSrc -Destination (Join-Path $StageDir "Resources\node\node.exe")
  Copy-Item -LiteralPath $nodeLicenseSrc -Destination (Join-Path $StageDir "Resources\node\node-LICENSE")
  Copy-Item -Path (Join-Path $DistDir "*") -Destination (Join-Path $StageDir "Resources\app\dist") -Recurse -Force
  Copy-Item -LiteralPath $PkgJsonPath -Destination (Join-Path $StageDir "Resources\app\package.json")
  Copy-Item -Path (Join-Path $prodNodeModules "*") -Destination (Join-Path $StageDir "Resources\app\node_modules") -Recurse -Force
  Copy-Item -LiteralPath $CliShimPath -Destination (Join-Path $StageDir "Resources\bin\browxai.exe")
  Copy-Item -LiteralPath $HelperPath -Destination (Join-Path $StageDir "Resources\helpers\browxai-desktop-helper.exe")
  "$actualHelperSha`n$helperByteLength`n" | Set-Content -LiteralPath (Join-Path $StageDir "Resources\helpers\helper-pin.txt") -Encoding ASCII -NoNewline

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
  Get-ChildItem -LiteralPath $stagedNm -File -Force -Filter ".pnpm-workspace-state*.json" |
    Remove-Item -Force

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
        if ($LASTEXITCODE -ne 0) {
          Fail "cdxgen SBOM generation failed with exit code $LASTEXITCODE."
        }
      } finally {
        Pop-Location
      }
    }
  }
  if (-not (Test-Path -LiteralPath $SbomPath -PathType Leaf)) {
    Fail "SBOM file not found: $SbomPath"
  }
  Assert-PathChainNoReparse -TargetPath $SbomPath -Label "SBOM file"
  try {
    $sbomJson = Get-Content -LiteralPath $SbomPath -Raw | ConvertFrom-Json -ErrorAction Stop
  } catch {
    Fail "SBOM file is not valid JSON ($SbomPath): $($_.Exception.Message)"
  }
  if ($null -eq $sbomJson -or -not ($sbomJson.PSObject.Properties.Name -contains "bomFormat") -or [string]$sbomJson.bomFormat -ne "CycloneDX") {
    Fail "SBOM file must be valid CycloneDX JSON with bomFormat='CycloneDX': $SbomPath"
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

  if ($ReleaseMode) {
    $runtimeDep = $manifestXml.SelectSingleNode("/m:Package/m:Dependencies/m:PackageDependency[contains(@Name, 'WindowsAppRuntime')]", $nsMgr)
    if (-not $runtimeDep) {
      Write-Warning "build-msix-unsigned: -ReleaseMode AppxManifest.xml has no Microsoft.WindowsAppRuntime <PackageDependency>. Because Browxai.App.csproj currently uses WindowsAppSDKSelfContained=false (and framework-dependent .NET 10), verify runtime dependency declaration before Microsoft Store submission (see docs/windows-store-submission.md)."
    }
  }

  # 8. Enforce Windows reparse-point gate and run cross-platform payload auditor
  #    using the hash-checked pinned Node.js binary (never PATH node).
  Assert-NoReparsePoints -RootPath $StageDir

  Assert-PathChainNoReparse -TargetPath $OutDir -Label "OutDir"
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
  $payloadManifestOut = Join-Path $OutDir "payload-manifest.sha256"
  Assert-PathChainNoReparse -TargetPath $payloadManifestOut -Label "Payload manifest"
  $verifyArgs = @($VerifierScript, "--stage", $StageDir, "--write-manifest", $payloadManifestOut)
  if ($ReleaseMode) {
    $verifyArgs += "--release-mode"
  } elseif ($isPlaceholderName -and $isPlaceholderPublisher) {
    $verifyArgs += "--require-placeholder-identity"
  }
  & $nodeExeSrc @verifyArgs
  if ($LASTEXITCODE -ne 0) {
    Fail "verify-msix-payload.mjs failed with exit code $LASTEXITCODE."
  }

  if ($StageOnly) {
    $stageDest = Join-Path $OutDir "staged-msix"
    Assert-PathChainNoReparse -TargetPath $stageDest -Label "StageOnly output"
    Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $stageDest
    if (Test-Path -LiteralPath $stageDest) { Remove-Item -LiteralPath $stageDest -Recurse -Force }
    Copy-Item -LiteralPath $StageDir -Destination $stageDest -Recurse -Force
    Write-Host "build-msix-unsigned: staged tree written to $stageDest"
    return
  }

  # 9. Pack unsigned MSIX via absolute-path MakeAppx.exe (ZERO signing, ZERO PATH lookup)
  $makeAppx = Find-MakeAppx -ExplicitPath $MakeAppxPath
  $msixName = "browxai-$appVersion-windows-x64-unsigned.msix"
  $msixPath = Join-Path $OutDir $msixName
  Assert-PathChainNoReparse -TargetPath $msixPath -Label "MSIX output"
  $makeAppxArgs = @("pack", "/d", $StageDir, "/p", $msixPath, "/o")
  if (-not $ReleaseMode) {
    $makeAppxArgs += "/nv"
  }
  & $makeAppx @makeAppxArgs
  if ($LASTEXITCODE -ne 0) {
    Fail "MakeAppx.exe pack failed with exit code $LASTEXITCODE."
  }

  $msixSha = Get-LowerSha256 $msixPath
  Write-Sha256Sidecar -Path "$msixPath.sha256" -Hash $msixSha -FileName $msixName
  Write-Host "build-msix-unsigned: wrote $msixPath ($msixSha)"
} finally {
  if ($hadNpmIgnoreScripts) {
    $env:npm_config_ignore_scripts = $origNpmIgnoreScripts
  } else {
    Remove-Item Env:npm_config_ignore_scripts -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $WorkDir) {
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
