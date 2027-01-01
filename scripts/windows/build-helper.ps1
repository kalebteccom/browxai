<#
.SYNOPSIS
    Builds the Windows UI Automation desktop helper (browxai-desktop-helper.exe)
    for local development and manual QA.

.DESCRIPTION
    Compatible with Windows PowerShell 5.1 and PowerShell 7+.
    Performs zero registry writes and requires zero Administrator privileges.

    NOTE: This script is unverified on Windows hardware until run on a
    Windows 10 (version 2004, build 19041+) or Windows 11 host.

    Steps performed:
      1. Verifies the host OS is Windows.
      2. Verifies rustc and cargo are installed and checks the active Rust
         toolchain against helpers/desktop/rust-toolchain.toml.
      3. Verifies Visual Studio Build Tools (MSVC C++ toolchain) prerequisites.
      4. Runs `cargo build --release --locked --bin browxai-desktop-helper`
         inside helpers/desktop.
      5. Verifies the output binary exists and satisfies the local override
         safety rules expected by assertSafeHelperOverride (absolute drive path,
         regular file, not a symlink/reparse point, outside temp/public dirs).
      6. Optionally copies the binary to a user-owned local directory
         ($env:LOCALAPPDATA\browxai\dev-helper\browxai-desktop-helper.exe) when
         -InstallLocal is passed.
      7. Computes and prints SHA-256 and exact byte length for pin tracking.
      8. Prints PowerShell and cmd.exe environment commands, and sets
         $env:BROWX_DESKTOP_HELPER_PATH in the current session when dot-sourced.

.PARAMETER InstallLocal
    Copy the built helper binary into a clean user-owned directory
    ($env:LOCALAPPDATA\browxai\dev-helper\browxai-desktop-helper.exe) and
    validate that path for BROWX_DESKTOP_HELPER_PATH.

.PARAMETER InstallDir
    Custom user-owned directory to use with -InstallLocal. Ignored unless
    -InstallLocal is specified.

.PARAMETER AllowToolchainMismatch
    Warn instead of failing if the active rustc version does not match the
    channel pinned in helpers/desktop/rust-toolchain.toml.

.PARAMETER SkipMsvcCheck
    Skip the Visual Studio Build Tools (MSVC) prerequisite check.

.PARAMETER NoSetEnv
    When dot-sourced, do not modify $env:BROWX_DESKTOP_HELPER_PATH in the
    current PowerShell session.

.EXAMPLE
    .\scripts\windows\build-helper.ps1

.EXAMPLE
    . .\scripts\windows\build-helper.ps1 -InstallLocal
#>
[CmdletBinding()]
param(
    [switch]$InstallLocal,
    [string]$InstallDir,
    [switch]$AllowToolchainMismatch,
    [switch]$SkipMsvcCheck,
    [switch]$NoSetEnv
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-IsWindowsHost {
    return ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
}

function Get-PinnedToolchainChannel {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ToolchainFile
    )

    if (-not (Test-Path -LiteralPath $ToolchainFile -PathType Leaf)) {
        throw "Rust toolchain pin file not found: $ToolchainFile"
    }

    $lines = Get-Content -LiteralPath $ToolchainFile -Encoding UTF8
    foreach ($line in $lines) {
        if ($line -match '^\s*channel\s*=\s*"([^"]+)"') {
            return $Matches[1].Trim()
        }
    }

    throw "Could not parse pinned channel from $ToolchainFile"
}

function Test-MsvcBuildTools {
    # Check 1: vswhere.exe for Visual Studio 2017+ or Build Tools with C++ x64/x86 tools.
    $pf86 = [System.Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if (-not [string]::IsNullOrWhiteSpace($pf86)) {
        $vswhere = Join-Path $pf86 'Microsoft Visual Studio\Installer\vswhere.exe'
        if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $rawOut = & $vswhere -latest -products * `
                    -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
                    -property installationPath 2>$null
                $exitCode = $LASTEXITCODE
                $installPath = ''
                if ($null -ne $rawOut) {
                    $firstLine = $rawOut | Select-Object -First 1
                    if ($null -ne $firstLine) {
                        $installPath = $firstLine.ToString().Trim()
                    }
                }
                if ($exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($installPath)) {
                    return @{
                        Found  = $true
                        Detail = "Visual Studio C++ Build Tools found at $installPath"
                    }
                }
            } catch {
                # Fall through to environment and PATH checks.
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
    }

    # Check 2: Active Developer PowerShell / vcvars environment.
    if (-not [string]::IsNullOrWhiteSpace($env:VCToolsInstallDir) -and
        (Test-Path -LiteralPath $env:VCToolsInstallDir -PathType Container)) {
        return @{
            Found  = $true
            Detail = "VCToolsInstallDir set to $($env:VCToolsInstallDir)"
        }
    }

    # Check 3: cl.exe on PATH (avoid matching Git's /usr/bin/link.exe).
    $clCmd = Get-Command -Name 'cl.exe' -ErrorAction SilentlyContinue
    if ($null -ne $clCmd) {
        return @{
            Found  = $true
            Detail = "MSVC compiler found on PATH: $($clCmd.Source)"
        }
    }

    return @{
        Found  = $false
        Detail = 'Visual Studio C++ Build Tools (MSVC linker + Windows SDK) not detected.'
    }
}

function Test-PathUnderDirectory {
    param(
        [Parameter(Mandatory = $true)]
        [string]$CandidatePath,
        [Parameter(Mandatory = $true)]
        [string]$DirectoryPath
    )

    if ([string]::IsNullOrWhiteSpace($DirectoryPath)) {
        return $false
    }

    try {
        $fullCandidate = [System.IO.Path]::GetFullPath($CandidatePath).TrimEnd('\')
        $fullDir = [System.IO.Path]::GetFullPath($DirectoryPath).TrimEnd('\')
    } catch {
        return $false
    }

    if ($fullCandidate.Equals($fullDir, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $true
    }

    return $fullCandidate.StartsWith(($fullDir + '\'), [System.StringComparison]::OrdinalIgnoreCase)
}

function Get-ForbiddenParentRoots {
    $roots = New-Object System.Collections.Generic.List[string]

    $candidates = @(
        $env:TEMP,
        $env:TMP,
        [System.IO.Path]::GetTempPath(),
        $env:PUBLIC
    )

    if (-not [string]::IsNullOrWhiteSpace($env:SystemRoot)) {
        $candidates += (Join-Path $env:SystemRoot 'Temp')
    } elseif (-not [string]::IsNullOrWhiteSpace($env:WINDIR)) {
        $candidates += (Join-Path $env:WINDIR 'Temp')
    }

    foreach ($entry in $candidates) {
        if (-not [string]::IsNullOrWhiteSpace($entry)) {
            try {
                $normalized = [System.IO.Path]::GetFullPath($entry).TrimEnd('\')
                if (-not $roots.Contains($normalized)) {
                    [void]$roots.Add($normalized)
                }
            } catch {
                # Ignore unparseable environment entries.
            }
        }
    }

    return $roots
}

function Test-AclHasBroadWriteAccess {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    # Read-only ACL inspection (never mutates permissions or registry).
    $broadSids = @(
        'S-1-1-0',      # Everyone
        'S-1-5-32-545', # BUILTIN\Users
        'S-1-5-11'      # Authenticated Users
    )

    $writeMask = [int][System.Security.AccessControl.FileSystemRights]::Write `
        -bor [int][System.Security.AccessControl.FileSystemRights]::WriteData `
        -bor [int][System.Security.AccessControl.FileSystemRights]::AppendData `
        -bor [int][System.Security.AccessControl.FileSystemRights]::Modify `
        -bor [int][System.Security.AccessControl.FileSystemRights]::FullControl `
        -bor [int][System.Security.AccessControl.FileSystemRights]::ChangePermissions `
        -bor [int][System.Security.AccessControl.FileSystemRights]::TakeOwnership `
        -bor 0x40000000 `
        -bor 0x10000000

    try {
        $acl = Get-Acl -LiteralPath $Path
        foreach ($rule in $acl.Access) {
            if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) {
                continue
            }
            if (([int]$rule.FileSystemRights -band $writeMask) -eq 0) {
                continue
            }
            $sid = $null
            try {
                $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
            } catch {
                $sid = $rule.IdentityReference.Value
            }
            if ($broadSids -contains $sid) {
                return $rule.IdentityReference.Value
            }
        }
    } catch {
        return $null
    }

    return $null
}

function Assert-PathChainNoReparse {
    param(
        [Parameter(Mandatory = $true)]
        [string]$TargetPath,
        [Parameter(Mandatory = $true)]
        [string]$Label
    )

    $full = [System.IO.Path]::GetFullPath($TargetPath)
    $current = $full
    while (-not [string]::IsNullOrEmpty($current)) {
        $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
        if ($null -ne $item -and (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
            throw "$Label must not traverse a symlink or reparse point: $current"
        }
        $parent = [System.IO.Path]::GetDirectoryName($current)
        if ($parent -eq $current) {
            break
        }
        $current = $parent
    }
}

function Assert-SafeHelperPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath
    )

    $trimmed = $FilePath.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) {
        throw 'Helper path is empty.'
    }

    # Must be a local absolute Windows drive-letter path (matches assertSafeHelperOverride + no UNC).
    if ($trimmed -notmatch '^[A-Za-z]:\\') {
        throw "Helper path must be an absolute local drive path (for example C:\...), got: $trimmed"
    }

    # Reject raw traversal segments before normalization.
    $segments = $trimmed -split '[\\/]'
    foreach ($seg in $segments) {
        if ($seg -eq '..') {
            throw "Helper path must not contain '..' traversal segments: $trimmed"
        }
    }

    $fullPath = [System.IO.Path]::GetFullPath($trimmed)
    if (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
        throw "Helper binary does not exist or is not a regular file: $fullPath"
    }

    Assert-PathChainNoReparse -TargetPath $fullPath -Label 'Helper binary'
    $parentDir = Split-Path -Path $fullPath -Parent

    foreach ($forbidden in @(Get-ForbiddenParentRoots)) {
        if (Test-PathUnderDirectory -CandidatePath $fullPath -DirectoryPath $forbidden) {
            throw "Helper binary must not reside under shared or temp directory ($forbidden): $fullPath. Use -InstallLocal to copy it to a user-owned folder."
        }
    }

    $broadFileWriter = Test-AclHasBroadWriteAccess -Path $fullPath
    if ($null -ne $broadFileWriter) {
        Write-Warning "Helper file appears writable by '$broadFileWriter': $fullPath. Consider -InstallLocal under %LOCALAPPDATA%."
    }

    $broadDirWriter = Test-AclHasBroadWriteAccess -Path $parentDir
    if ($null -ne $broadDirWriter) {
        Write-Warning "Helper parent directory appears writable by '$broadDirWriter': $parentDir. Consider -InstallLocal under %LOCALAPPDATA%."
    }

    return $fullPath
}

function Assert-SafeInstallDirectory {
    param(
        [Parameter(Mandatory = $true)]
        [string]$DirectoryPath
    )

    $trimmed = $DirectoryPath.Trim()
    if ($trimmed -notmatch '^[A-Za-z]:\\') {
        throw "InstallDir must be an absolute local drive path, got: $trimmed"
    }

    $segments = $trimmed -split '[\\/]'
    foreach ($seg in $segments) {
        if ($seg -eq '..') {
            throw "InstallDir must not contain '..' traversal segments: $trimmed"
        }
    }

    $fullDir = [System.IO.Path]::GetFullPath($trimmed)
    foreach ($forbidden in @(Get-ForbiddenParentRoots)) {
        if (Test-PathUnderDirectory -CandidatePath $fullDir -DirectoryPath $forbidden) {
            throw "InstallDir must not reside under shared or temp directory ($forbidden): $fullDir"
        }
    }

    Assert-PathChainNoReparse -TargetPath $fullDir -Label 'InstallDir'
    if (Test-Path -LiteralPath $fullDir) {
        $existing = Get-Item -LiteralPath $fullDir -Force
        if (-not $existing.PSIsContainer) {
            throw "InstallDir path exists and is not a directory: $fullDir"
        }
    }

    return $fullDir
}

# --- Main flow ---

if (-not (Test-IsWindowsHost)) {
    throw 'scripts/windows/build-helper.ps1 must be run on Windows (Windows 10 build 19041+ or Windows 11).'
}

$isDotSourced = ($MyInvocation.InvocationName -eq '.')
$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$desktopDir = Join-Path $repoRoot 'helpers\desktop'
$cargoToml = Join-Path $desktopDir 'Cargo.toml'
$toolchainToml = Join-Path $desktopDir 'rust-toolchain.toml'
$binaryName = 'browxai-desktop-helper'
$binaryFileName = "$binaryName.exe"

if (-not (Test-Path -LiteralPath $cargoToml -PathType Leaf)) {
    throw "Desktop helper workspace Cargo.toml not found at: $cargoToml"
}

Write-Host '=== browxai Windows Desktop Helper Dev Build ==='
Write-Host "PowerShell : $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"
Write-Host "Workspace  : $desktopDir"
Write-Host 'Status     : Local dev build script (unverified on Windows hardware until run on Windows)'
Write-Host ''

# 1. Verify rustc / cargo and pinned toolchain channel.
$pinnedChannel = Get-PinnedToolchainChannel -ToolchainFile $toolchainToml
$cargoCmd = Get-Command -Name 'cargo' -ErrorAction SilentlyContinue
$rustcCmd = Get-Command -Name 'rustc' -ErrorAction SilentlyContinue

if ($null -eq $cargoCmd -or $null -eq $rustcCmd) {
    Write-Host 'ERROR: Rust toolchain (cargo / rustc) not found on PATH.' -ForegroundColor Red
    Write-Host ''
    Write-Host 'Install rustup and the pinned toolchain (no Administrator rights required):'
    Write-Host '  winget install --id Rustlang.Rustup -e'
    Write-Host '  # Or download rustup-init.exe from https://rustup.rs/'
    Write-Host "  rustup toolchain install $pinnedChannel --component rustfmt --component clippy"
    throw 'Missing cargo or rustc.'
}

$activeRustcVersion = $null
Push-Location -LiteralPath $desktopDir
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    $rustcOut = @(& rustc --version 2>&1)
    $rustcExit = $LASTEXITCODE
    $rustcLines = @($rustcOut | ForEach-Object { $_.ToString() })
    if ($rustcExit -ne 0 -or $rustcLines.Count -eq 0) {
        Write-Host "ERROR: 'rustc --version' failed inside $desktopDir." -ForegroundColor Red
        if ($rustcLines.Count -gt 0) {
            Write-Host ($rustcLines -join [Environment]::NewLine)
        }
        Write-Host ''
        Write-Host 'Install the pinned toolchain channel with:'
        Write-Host "  rustup toolchain install $pinnedChannel --component rustfmt --component clippy"
        throw "Active Rust toolchain unavailable for pinned channel $pinnedChannel."
    }
    $activeRustcVersion = $rustcLines[0].Trim()
} finally {
    $ErrorActionPreference = $prevEap
    Pop-Location
}

Write-Host "Pinned Rust: $pinnedChannel (from helpers/desktop/rust-toolchain.toml)"
Write-Host "Active Rust: $activeRustcVersion"

if ($activeRustcVersion -notmatch ("^rustc\s+" + [regex]::Escape($pinnedChannel) + "\b")) {
    $mismatchMsg = "Active rustc ($activeRustcVersion) does not match pinned channel '$pinnedChannel' in helpers/desktop/rust-toolchain.toml."
    if ($AllowToolchainMismatch) {
        Write-Warning "$mismatchMsg Continuing because -AllowToolchainMismatch was set."
    } else {
        Write-Host "ERROR: $mismatchMsg" -ForegroundColor Red
        Write-Host 'Install the pinned toolchain with:'
        Write-Host "  rustup toolchain install $pinnedChannel --component rustfmt --component clippy"
        Write-Host 'Or re-run with -AllowToolchainMismatch to build with the active toolchain.'
        throw $mismatchMsg
    }
}

# 2. Verify VS Build Tools MSVC prerequisite.
if (-not $SkipMsvcCheck) {
    $msvc = Test-MsvcBuildTools
    if (-not $msvc.Found) {
        Write-Host "ERROR: $($msvc.Detail)" -ForegroundColor Red
        Write-Host ''
        Write-Host 'Install Visual Studio Build Tools with the "Desktop development with C++" workload'
        Write-Host '(MSVC v143 C++ build tools + Windows 10/11 SDK):'
        Write-Host '  https://visualstudio.microsoft.com/visual-cpp-build-tools/'
        Write-Host '  # Or via winget:'
        Write-Host '  winget install --id Microsoft.VisualStudio.2022.BuildTools -e'
        Write-Host ''
        Write-Host 'If your MSVC toolchain is installed in a custom path, re-run with -SkipMsvcCheck.'
        throw 'Visual Studio C++ Build Tools (MSVC) prerequisite missing.'
    }
    Write-Host "MSVC Check : $($msvc.Detail)"
} else {
    Write-Host 'MSVC Check : skipped (-SkipMsvcCheck)'
}

Write-Host ''
Write-Host "Building $binaryFileName (cargo build --release --locked --bin $binaryName)..."

# 3. Run locked release build inside helpers/desktop.
Push-Location -LiteralPath $desktopDir
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
try {
    & cargo build --release --locked --bin $binaryName
    $buildExit = $LASTEXITCODE
} finally {
    $ErrorActionPreference = $prevEap
    Pop-Location
}
if ($buildExit -ne 0) {
    throw "cargo build failed with exit code $buildExit."
}

$builtExe = Join-Path $desktopDir "target\release\$binaryFileName"
$effectiveExe = Assert-SafeHelperPath -FilePath $builtExe

# 4. Optional clean user-owned local install under %LOCALAPPDATA%.
if ($InstallLocal) {
    if ([string]::IsNullOrWhiteSpace($InstallDir)) {
        if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
            throw 'LOCALAPPDATA is unset; pass -InstallDir with an explicit user-owned directory.'
        }
        $targetDir = Join-Path $env:LOCALAPPDATA 'browxai\dev-helper'
    } else {
        $targetDir = $InstallDir
    }

    $safeTargetDir = Assert-SafeInstallDirectory -DirectoryPath $targetDir
    if (-not (Test-Path -LiteralPath $safeTargetDir -PathType Container)) {
        [void](New-Item -ItemType Directory -Path $safeTargetDir -Force)
    }

    $destExe = Join-Path $safeTargetDir $binaryFileName
    Assert-PathChainNoReparse -TargetPath $destExe -Label 'Install target'
    if (Test-Path -LiteralPath $destExe) {
        $destItem = Get-Item -LiteralPath $destExe -Force
        if ($destItem.PSIsContainer) {
            throw "Install target path exists and is a directory: $destExe"
        }
        if (($destItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Install target must not be a symlink or reparse point: $destExe"
        }
    }
    Copy-Item -LiteralPath $effectiveExe -Destination $destExe -Force
    $effectiveExe = Assert-SafeHelperPath -FilePath $destExe
    Write-Host "Installed  : $effectiveExe (user-owned dev copy, zero admin, zero registry writes)"
}

# 5. Compute SHA-256 and exact byte length for future pin tracking.
$fileHash = (Get-FileHash -LiteralPath $effectiveExe -Algorithm SHA256).Hash.ToLowerInvariant()
$byteLength = (Get-Item -LiteralPath $effectiveExe).Length

Write-Host ''
Write-Host '=== Build Artifact Summary ==='
Write-Host "Target     : win32-x64"
Write-Host "Binary     : $effectiveExe"
Write-Host "SHA-256    : $fileHash"
Write-Host "Bytes      : $byteLength"
Write-Host ''

# 6. Optionally set session env var when dot-sourced.
if ($isDotSourced -and (-not $NoSetEnv)) {
    $env:BROWX_DESKTOP_HELPER_PATH = $effectiveExe
    Write-Host "Session env: set `$env:BROWX_DESKTOP_HELPER_PATH = `"$effectiveExe`""
    Write-Host ''
}

$exampleApps = 'path:C:\Windows\System32\notepad.exe'

Write-Host '=== Session Environment Commands ==='
Write-Host 'PowerShell (current session only):'
Write-Host '  $env:BROWX_CAPABILITIES = "native-desktop"'
Write-Host '  $env:BROWX_ENGINE = "windows-app"'
Write-Host "  `$env:BROWX_DESKTOP_HELPER_PATH = `"$effectiveExe`""
Write-Host "  `$env:BROWX_DESKTOP_APPS = `"$exampleApps`""
Write-Host ''
Write-Host 'cmd.exe (current session only):'
Write-Host '  set BROWX_CAPABILITIES=native-desktop'
Write-Host '  set BROWX_ENGINE=windows-app'
Write-Host "  set BROWX_DESKTOP_HELPER_PATH=$effectiveExe"
Write-Host "  set BROWX_DESKTOP_APPS=$exampleApps"
Write-Host ''
Write-Host 'Tip: Dot-source this script to set $env:BROWX_DESKTOP_HELPER_PATH automatically:'
Write-Host '  . .\scripts\windows\build-helper.ps1 -InstallLocal'
Write-Host ''
Write-Host 'SECURITY WARNING:' -ForegroundColor Yellow
Write-Host '  BROWX_DESKTOP_HELPER_PATH is for local development and QA only.'
Write-Host '  It skips D20 SHA-256 digest pinning and Authenticode release signing.'
Write-Host '  Unset BROWX_DESKTOP_HELPER_PATH once signed release binaries ship'
Write-Host '  and `browxai desktop helper install` is available.'
