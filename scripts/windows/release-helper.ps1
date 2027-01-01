#Requires -Version 7.0
<#
.SYNOPSIS
  Off-CI Authenticode signing and verification script for the Windows desktop
  helper binary (`browxai-desktop-helper-win32-x64.exe`, RFC 0027 Slice HS1).

.DESCRIPTION
  Runs strictly on an operator-controlled Windows signing workstation. Holds
  zero embedded certificates, `.pfx` paths, passwords, thumbprints, or tokens.

  Enforces:
    - Clean git working tree (unless `-AllowDirtyRepo` is explicitly passed)
    - Output directory strictly outside the repository tree
    - Non-reparse regular PE32+ AMD64 input file matching `-ExpectedUnsignedSha256`
      (strict 64-hex SHA-256; weak hashes rejected)
    - Signing via either Windows Certificate Store / hardware token thumbprint
      (`-CertThumbprint`) using absolute-path Windows Kits 10 SDK `signtool.exe`
      OR an explicit external signing command (`-ExternalSignCommand`) such as
      cloud HSM / Azure Trusted Signing
    - Mandatory SHA-256 file digest (`/fd SHA256`) and HTTPS RFC 3161 SHA-256
      timestamping (`/tr <https-url> /td SHA256`); refuses weak/legacy flags
      (`/t`, `/fd sha1`, `/td sha1`, `/fd md5`, `/td md5`, cleartext `/p`)
    - Full post-signing verification of PE32+ Authenticode certificate table,
      `Get-AuthenticodeSignature` status (`Valid`, `Authenticode`), signer
      subject DN, leaf certificate SHA-256 thumbprint (`SHA256(RawData)`),
      required RFC 3161 timestamp, and SHA-256+ digest/signature algorithms
      across signer cert, PE PKCS#7 file digest, timestamp cert, and timestamp
      digest (refusing SHA-1 and MD5)
    - Writes `browxai-desktop-helper-win32-x64.exe.sha256` outside the repo tree
      and prints (or optionally runs) `scripts/render-helper-pins-snippet.mjs`
      with the exact post-signing values.

  NOTE: Unverified on live Windows signing hardware until run during HS1 release
  execution.

.EXAMPLE
  pwsh -NoProfile -File scripts\windows\release-helper.ps1 `
    -InputExe C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64-unsigned.exe `
    -ExpectedUnsignedSha256 <64-hex-unsigned-sha256> `
    -OutDir C:\browxai-release\helpers-v0.1.0 `
    -Version 0.1.0 `
    -CertThumbprint <cert-store-thumbprint-or-leaf-sha256> `
    -TimestampUrl https://timestamp.digicert.com `
    -ExpectedSignerSubject "CN=Example Publisher, O=Example Corp, C=US" `
    -AllowedLeafSha256Thumbprints "<64-hex-leaf-sha256>"
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$InputExe,

  [Parameter(Mandatory = $true)]
  [string]$ExpectedUnsignedSha256,

  [Parameter(Mandatory = $true)]
  [string]$OutDir,

  [Parameter(Mandatory = $true)]
  [string]$Version,

  [string]$TimestampUrl = "https://timestamp.digicert.com",

  [string]$CertThumbprint = "",
  [switch]$UseLocalMachineStore,
  [string]$SignToolPath = "",
  [string[]]$AdditionalSignToolArgs = @(),

  [string]$ExternalSignCommand = "",
  [string[]]$ExternalSignArgs = @(),

  [string]$ExpectedSignerSubject = "",
  [string[]]$AllowedLeafSha256Thumbprints = @(),
  [string]$ReleaseBaseUrl = "",

  [switch]$RunPinRenderer,
  [switch]$AllowDirtyRepo
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$PSNativeCommandUseErrorActionPreference = $true

$SignedAssetName = "browxai-desktop-helper-win32-x64.exe"
$RequiredBaseUrlPrefix = "https://github.com/kalebteccom/browxai/releases/download/"

$StrongHashOids = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
foreach ($oid in @(
  "2.16.840.1.101.3.4.2.1",   # SHA-256
  "2.16.840.1.101.3.4.2.2",   # SHA-384
  "2.16.840.1.101.3.4.2.3",   # SHA-512
  "1.2.840.113549.1.1.11",    # sha256WithRSAEncryption
  "1.2.840.113549.1.1.12",    # sha384WithRSAEncryption
  "1.2.840.113549.1.1.13",    # sha512WithRSAEncryption
  "1.2.840.10045.4.3.2",      # ecdsa-with-SHA256
  "1.2.840.10045.4.3.3",      # ecdsa-with-SHA384
  "1.2.840.10045.4.3.4"       # ecdsa-with-SHA512
)) {
  [void]$StrongHashOids.Add($oid)
}

function Fail([string]$Message) {
  throw "release-helper: $Message"
}

function Test-ControlChars([string]$Value) {
  foreach ($ch in $Value.ToCharArray()) {
    $code = [int]$ch
    if ($code -le 0x1F -or $code -eq 0x7F) {
      return $true
    }
  }
  return $false
}

function Test-StrongAlgorithm([string]$Algorithm) {
  if ([string]::IsNullOrWhiteSpace($Algorithm)) {
    return $false
  }
  $trimmed = $Algorithm.Trim()
  if ($StrongHashOids.Contains($trimmed)) {
    return $true
  }
  $normalized = ($trimmed.ToLowerInvariant() -replace '[\s_-]+', '')
  return $normalized -match '^(?:sha(?:256|384|512)(?:rsa|ecdsa|dsa|withrsaencryption|withecdsa)?|(?:ecdsa|rsa)withsha(?:256|384|512))$'
}

function Get-LowerSha256File([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-CertSha256Hex([byte[]]$RawData) {
  if ($null -eq $RawData -or $RawData.Length -eq 0) {
    Fail "Certificate RawData is empty."
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hashBytes = $sha.ComputeHash($RawData)
    return ([System.BitConverter]::ToString($hashBytes)).Replace("-", "").ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Test-ConstantTimeHexEqual([string]$Left, [string]$Right) {
  $a = [System.Text.Encoding]::ASCII.GetBytes($Left.ToLowerInvariant())
  $b = [System.Text.Encoding]::ASCII.GetBytes($Right.ToLowerInvariant())
  if ($a.Length -ne $b.Length) {
    return $false
  }
  $diff = 0
  for ($i = 0; $i -lt $a.Length; $i++) {
    $diff = $diff -bor ($a[$i] -bxor $b[$i])
  }
  return ($diff -eq 0)
}

function Assert-OutsideRepo([string]$RepoRoot, [string]$Candidate, [string]$Label) {
  $resolvedRepo = [System.IO.Path]::GetFullPath($RepoRoot).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  $resolvedTarget = [System.IO.Path]::GetFullPath($Candidate).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  if ($resolvedTarget.StartsWith($resolvedRepo, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail "$Label must be outside the repository tree so signed artifacts are never committed: $Candidate"
  }
}

function Assert-PathChainNoReparse([string]$TargetPath, [string]$Label) {
  $full = [System.IO.Path]::GetFullPath($TargetPath)
  $current = $full
  while (-not [string]::IsNullOrEmpty($current)) {
    if (Test-Path -LiteralPath $current) {
      $item = Get-Item -LiteralPath $current -Force
      if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        Fail "$Label must not traverse a reparse point or symlink: $current"
      }
    }
    $parent = [System.IO.Path]::GetDirectoryName($current)
    if ($parent -eq $current) { break }
    $current = $parent
  }
}

function Assert-HttpsTimestampUrl([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url) -or (Test-ControlChars $Url)) {
    Fail "TimestampUrl must be a non-empty HTTPS URL without control characters."
  }
  if ($Url -match '[\s"''\\]') {
    Fail "TimestampUrl must not contain whitespace, quotes, or backslashes."
  }
  $uri = $null
  if (-not [System.Uri]::TryCreate($Url, [System.UriKind]::Absolute, [ref]$uri)) {
    Fail "TimestampUrl is not a valid absolute URI: $Url"
  }
  if ($uri.Scheme -ne "https") {
    Fail "TimestampUrl must use https:// (refusing '$($uri.Scheme)://'): $Url"
  }
  if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
    Fail "TimestampUrl must not contain userinfo credentials."
  }
  if (-not [string]::IsNullOrEmpty($uri.Query) -or -not [string]::IsNullOrEmpty($uri.Fragment)) {
    Fail "TimestampUrl must not contain query parameters or fragments."
  }
  if ($Url -match '(?i)(?:^|[^a-z0-9])(sha-?1|md5)(?:$|[^a-z0-9])') {
    Fail "TimestampUrl appears to reference a weak hash algorithm (SHA-1/MD5): $Url"
  }
  return $uri.AbsoluteUri
}

function Assert-ReleaseBaseUrl([string]$Url) {
  if ([string]::IsNullOrWhiteSpace($Url) -or (Test-ControlChars $Url)) {
    Fail "ReleaseBaseUrl must be a non-empty HTTPS GitHub release URL."
  }
  if ($Url -match '[\s"''\\]' -or $Url.Contains("..")) {
    Fail "ReleaseBaseUrl must not contain whitespace, quotes, backslashes, or traversal segments."
  }
  $uri = $null
  if (-not [System.Uri]::TryCreate($Url, [System.UriKind]::Absolute, [ref]$uri)) {
    Fail "Invalid ReleaseBaseUrl: $Url"
  }
  if ($uri.Scheme -ne "https" -or -not [string]::IsNullOrEmpty($uri.UserInfo) -or -not [string]::IsNullOrEmpty($uri.Query) -or -not [string]::IsNullOrEmpty($uri.Fragment)) {
    Fail "ReleaseBaseUrl must be a clean https:// URL without userinfo, query, or fragment."
  }
  $normalized = $Url.TrimEnd('/')
  if (-not $normalized.StartsWith($RequiredBaseUrlPrefix, [System.StringComparison]::Ordinal)) {
    Fail "ReleaseBaseUrl must start with '$RequiredBaseUrlPrefix'."
  }
  $tag = $normalized.Substring($RequiredBaseUrlPrefix.Length)
  if ($tag -notmatch '^[A-Za-z0-9._-]+$') {
    Fail "ReleaseBaseUrl must reference a single release tag segment."
  }
  return $normalized
}

function Assert-Pe32PlusAmd64([string]$FilePath, [switch]$RequireAuthenticodeTable) {
  $fs = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
  try {
    $br = [System.IO.BinaryReader]::new($fs)
    if ($fs.Length -lt 64) {
      Fail "Binary is too small to be a valid PE32+ image: $FilePath"
    }
    if ($br.ReadUInt16() -ne 0x5A4D) {
      Fail "Binary is missing PE MZ signature: $FilePath"
    }
    [void]$fs.Seek(60, [System.IO.SeekOrigin]::Begin)
    $peOffset = [int64]$br.ReadUInt32()
    if ($peOffset -lt 64 -or ($peOffset + 24) -gt $fs.Length) {
      Fail "Binary has invalid PE header offset ($peOffset): $FilePath"
    }
    [void]$fs.Seek($peOffset, [System.IO.SeekOrigin]::Begin)
    if ($br.ReadUInt32() -ne 0x00004550) {
      Fail "Binary is missing PE\0\0 signature: $FilePath"
    }
    $machine = $br.ReadUInt16()
    if ($machine -ne 0x8664) {
      Fail "Expected AMD64 PE machine type 0x8664, got 0x$($machine.ToString('x4')): $FilePath"
    }
    [void]$fs.Seek($peOffset + 20, [System.IO.SeekOrigin]::Begin)
    $sizeOfOptionalHeader = [int64]$br.ReadUInt16()
    $optOffset = $peOffset + 24
    if ($sizeOfOptionalHeader -lt 152 -or ($optOffset + 152) -gt $fs.Length) {
      Fail "PE32+ optional header is too small: $FilePath"
    }
    [void]$fs.Seek($optOffset, [System.IO.SeekOrigin]::Begin)
    $optMagic = $br.ReadUInt16()
    if ($optMagic -ne 0x020B) {
      Fail "Expected PE32+ optional header magic 0x020B, got 0x$($optMagic.ToString('x4')): $FilePath"
    }
    [void]$fs.Seek($optOffset + 108, [System.IO.SeekOrigin]::Begin)
    $numRvaAndSizes = $br.ReadUInt32()
    if ($numRvaAndSizes -le 4) {
      Fail "PE32+ optional header has NumberOfRvaAndSizes=$numRvaAndSizes (must be > 4): $FilePath"
    }
    [void]$fs.Seek($optOffset + 144, [System.IO.SeekOrigin]::Begin)
    $certOffset = [int64]$br.ReadUInt32()
    $certSize = [int64]$br.ReadUInt32()
    if ($RequireAuthenticodeTable) {
      if ($certOffset -eq 0 -or $certSize -lt 8) {
        Fail "Signed PE32+ binary has no Authenticode certificate table."
      }
      if ($certOffset -lt ($optOffset + $sizeOfOptionalHeader)) {
        Fail "PE32+ Authenticode certificate table overlaps PE headers."
      }
      if (($certOffset + $certSize) -gt $fs.Length) {
        Fail "PE32+ Authenticode certificate table exceeds file length."
      }
      [void]$fs.Seek($certOffset, [System.IO.SeekOrigin]::Begin)
      $dwLen = [int64]$br.ReadUInt32()
      [void]$br.ReadUInt16() # wRevision
      $wType = $br.ReadUInt16()
      if ($wType -ne 2 -or $dwLen -lt 8 -or $dwLen -gt $certSize -or $dwLen -gt 10485760) {
        Fail "PE32+ Authenticode WIN_CERTIFICATE record is invalid."
      }
      $pkcs7 = $br.ReadBytes([int]($dwLen - 8))
      return ,$pkcs7
    }
    return $null
  } finally {
    $fs.Dispose()
  }
}

function Format-PsSingleQuoted([string]$Value) {
  return "'" + $Value.Replace("'", "''") + "'"
}

function Assert-RegularFileTargetIfExists([string]$TargetPath, [string]$Label) {
  Assert-PathChainNoReparse -TargetPath $TargetPath -Label $Label
  if (Test-Path -LiteralPath $TargetPath) {
    $existing = Get-Item -LiteralPath $TargetPath -Force
    if ($existing.PSIsContainer) {
      Fail "$Label already exists as a directory: $TargetPath"
    }
    if (($existing.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      Fail "$Label must not be a reparse point or symlink: $TargetPath"
    }
  }
}

function Assert-NoWeakOrSecretArgs([string[]]$ArgList, [string]$Label, [bool]$ForSignTool = $false) {
  if ($null -eq $ArgList) {
    return
  }
  $items = @($ArgList)
  if ($items.Count -eq 0) {
    return
  }
  for ($i = 0; $i -lt $items.Count; $i++) {
    $arg = $items[$i]
    if ($null -eq $arg -or (Test-ControlChars $arg)) {
      Fail "$Label contains null or control characters."
    }
    if ($arg -match '(?i)^(?:/|--?)(?:p|pass|password|pfx|[^:=\s]*(?:password|secret|token|api[-_]?key|private[-_]?key|pfx)[^:=\s]*)(?:$|[:=])') {
      Fail "$Label must not pass cleartext secret/password/token/key/pfx flags ('$arg'). Use a hardware token, cert store, or cloud HSM."
    }
    if ($arg -match '(?i)^(?:/|--?)t(?:$|[:=])') {
      Fail "$Label must not use legacy Authenticode SHA-1 timestamp flag '/t'. RFC 3161 '/tr <https-url> /td SHA256' is enforced."
    }
    if ($ForSignTool) {
      if ($arg -match '(?i)^(?:/|--?)(?:fd|td|h|[^:=\s]*(?:digest|hash|alg)[^:=\s]*)(?:$|[:=])') {
        Fail "$Label must not override enforced '/fd SHA256' or '/td SHA256' digest/hash/algorithm flags."
      }
      if ($arg -match '(?i)^(?:/|--?)(?:tr|sha1|f|a|n|s|sm)(?:$|[:=])') {
        Fail "$Label must not override enforced signtool cert-selection or timestamp flags ('$arg')."
      }
    } else {
      if ($arg -match '(?i)^(?:/|--?)(?:fd|td|h|[^:=\s]*(?:digest|hash|alg)[^:=\s]*)[:=](.*)$') {
        $algValue = $Matches[1].Trim()
        if ($algValue -notmatch '(?i)^sha-?(?:256|384|512)$') {
          Fail "$Label specifies a weak or unsupported hash algorithm ('$arg'; SHA-256/384/512 required)."
        }
      } elseif ($arg -match '(?i)^(?:/|--?)(?:fd|td|h|[^:=\s]*(?:digest|hash|alg)[^:=\s]*)$') {
        if (($i + 1) -ge $items.Count) {
          Fail "$Label flag '$arg' is missing its required SHA-256/384/512 algorithm value."
        }
        $nextValue = $items[$i + 1]
        if ($null -eq $nextValue -or (Test-ControlChars $nextValue) -or $nextValue.Trim() -notmatch '(?i)^sha-?(?:256|384|512)$') {
          Fail "$Label flag '$arg' requires a strong SHA-256/384/512 algorithm value (got '$nextValue')."
        }
      }
    }
    if ($arg -match '(?i)http://') {
      Fail "$Label must not pass plain http:// URLs."
    }
    if ($arg -match '(?i)^(?:sha-?1|md[245]|sha-?224)$' -and $i -gt 0 -and $items[$i - 1] -match '(?i)(?:digest|hash|alg|fd|td|h)$') {
      Fail "$Label attempts to specify a weak hash algorithm (SHA-1/MD5/SHA-224)."
    }
  }
}

function Find-SignTool([string]$ExplicitPath = "") {
  if (-not [string]::IsNullOrWhiteSpace($ExplicitPath)) {
    $trimmed = $ExplicitPath.Trim()
    if ($trimmed -notmatch '^[A-Za-z]:\\') {
      Fail "-SignToolPath must be an absolute local drive path: $trimmed"
    }
    if (-not (Test-Path -LiteralPath $trimmed -PathType Leaf)) {
      Fail "signtool.exe not found at -SignToolPath: $trimmed"
    }
    if ([System.IO.Path]::GetFileName($trimmed) -ne "signtool.exe") {
      Fail "-SignToolPath must point directly to signtool.exe."
    }
    Assert-PathChainNoReparse -TargetPath $trimmed -Label "signtool.exe"
    return [System.IO.Path]::GetFullPath($trimmed)
  }

  $programFilesX86 = ${env:ProgramFiles(x86)}
  if ([string]::IsNullOrWhiteSpace($programFilesX86)) {
    Fail "ProgramFiles(x86) is unset; cannot locate Windows Kits 10 SDK signtool.exe (pass -SignToolPath)."
  }
  $sdkRoot = Join-Path $programFilesX86 "Windows Kits\10\bin"
  if (Test-Path -LiteralPath $sdkRoot -PathType Container) {
    $candidates = Get-ChildItem -LiteralPath $sdkRoot -Directory |
      Where-Object { $_.Name -match '^10\.0\.' } |
      Sort-Object Name -Descending
    foreach ($dir in $candidates) {
      $exe = Join-Path $dir.FullName "x64\signtool.exe"
      if (Test-Path -LiteralPath $exe -PathType Leaf) {
        Assert-PathChainNoReparse -TargetPath $exe -Label "signtool.exe"
        return [System.IO.Path]::GetFullPath($exe)
      }
    }
  }
  Fail "signtool.exe not found under Windows Kits 10 SDK ($sdkRoot\10.0.*\x64). PATH lookup is disabled; install Windows 11 SDK or pass -SignToolPath."
}

function Resolve-CertStoreSha1Selector([string]$RequestedThumbprint, [bool]$LocalMachine) {
  $cleaned = ($RequestedThumbprint.Trim() -replace '[\s:]', '').ToLowerInvariant()
  if ($cleaned -notmatch '^[0-9a-f]{40}$' -and $cleaned -notmatch '^[0-9a-f]{64}$') {
    Fail "-CertThumbprint must be a 64-hex leaf SHA-256 thumbprint or 40-hex Windows Certificate Store selector."
  }
  $storePath = if ($LocalMachine) { "Cert:\LocalMachine\My" } else { "Cert:\CurrentUser\My" }
  $certs = @(Get-ChildItem -LiteralPath $storePath)
  foreach ($cert in $certs) {
    if (-not $cert.HasPrivateKey) {
      continue
    }
    if ($cleaned.Length -eq 64) {
      $leafSha256 = Get-CertSha256Hex $cert.RawData
      if (Test-ConstantTimeHexEqual $leafSha256 $cleaned) {
        return @{
          StoreSelector = $cert.Thumbprint
          LeafSha256 = $leafSha256
        }
      }
    } else {
      if (Test-ConstantTimeHexEqual $cert.Thumbprint $cleaned) {
        $leafSha256 = Get-CertSha256Hex $cert.RawData
        return @{
          StoreSelector = $cert.Thumbprint
          LeafSha256 = $leafSha256
        }
      }
    }
  }
  Fail "No certificate with an accessible private key matched the supplied selector in $storePath."
}

function Assert-SignedPkcs7Digests([byte[]]$Pkcs7Bytes) {
  Add-Type -AssemblyName System.Security.Cryptography.Pkcs
  if ($null -eq ('System.Formats.Asn1.AsnReader' -as [type])) {
    Add-Type -AssemblyName System.Formats.Asn1
  }
  $cms = [System.Security.Cryptography.Pkcs.SignedCms]::new()
  try {
    $cms.Decode($Pkcs7Bytes)
  } catch {
    Fail "Failed to decode PKCS#7 Authenticode block: $($_.Exception.Message)"
  }
  if ($cms.SignerInfos.Count -lt 1) {
    Fail "PKCS#7 Authenticode block contains no SignerInfo entries."
  }
  $si = $cms.SignerInfos[0]
  $fileDigestAlg = if (-not [string]::IsNullOrWhiteSpace($si.DigestAlgorithm.Value)) {
    $si.DigestAlgorithm.Value
  } else {
    $si.DigestAlgorithm.FriendlyName
  }
  if (-not (Test-StrongAlgorithm $fileDigestAlg)) {
    Fail "Authenticode file digest algorithm is weak or unsupported: '$fileDigestAlg' (SHA-256+ required)."
  }

  # Verify SpcIndirectDataContent (1.3.6.1.4.1.311.2.1.4) messageDigest.digestAlgorithm.algorithm
  $spcContentType = $cms.ContentInfo.ContentType.Value
  if ($spcContentType -ne "1.3.6.1.4.1.311.2.1.4") {
    Fail "Unexpected Authenticode ContentInfo type '$spcContentType' (expected SpcIndirectDataContent 1.3.6.1.4.1.311.2.1.4)."
  }
  try {
    $spcReader = [System.Formats.Asn1.AsnReader]::new($cms.ContentInfo.Content, [System.Formats.Asn1.AsnEncodingRules]::BER)
    $spcSeq = $spcReader.ReadSequence()
    $null = $spcSeq.ReadSequence() # SpcAttributeTypeAndOptionalValue data
    $digestInfoSeq = $spcSeq.ReadSequence() # DigestInfo messageDigest
    $digestAlgSeq = $digestInfoSeq.ReadSequence() # AlgorithmIdentifier digestAlgorithm
    $spcDigestAlgOid = $digestAlgSeq.ReadObjectIdentifier()
    $null = $digestInfoSeq.ReadOctetString() # digest
    $digestInfoSeq.ThrowIfNotEmpty()
    $spcSeq.ThrowIfNotEmpty()
    $spcReader.ThrowIfNotEmpty()
  } catch {
    Fail "Failed to parse SpcIndirectDataContent ASN.1 messageDigest: $($_.Exception.Message)"
  }
  if (-not (Test-StrongAlgorithm $spcDigestAlgOid)) {
    Fail "Authenticode SpcIndirectDataContent messageDigest algorithm is weak or unsupported: '$spcDigestAlgOid' (SHA-256+ required)."
  }

  # Require RFC 3161 timestamp token ONLY (no CounterSignerInfos fallback), validating ALL present tokens.
  $foundTimestampCount = 0
  $tsDigestAlg = $null
  $tstImprintAlgOid = $null
  foreach ($attr in $si.UnsignedAttributes) {
    if (($attr.Oid.Value -eq "1.3.6.1.4.1.311.3.3.1" -or $attr.Oid.Value -eq "1.2.840.113549.1.9.16.2.14") -and $attr.Values.Count -gt 0) {
      foreach ($attrVal in $attr.Values) {
        $foundTimestampCount++
        $tsCms = [System.Security.Cryptography.Pkcs.SignedCms]::new()
        try {
          $tsCms.Decode($attrVal.RawData)
        } catch {
          Fail "Failed to decode RFC 3161 timestamp SignedCms token #$foundTimestampCount`: $($_.Exception.Message)"
        }
        if ($tsCms.SignerInfos.Count -lt 1) {
          Fail "RFC 3161 timestamp token #$foundTimestampCount contains no SignerInfo entries."
        }
        $tsSi = $tsCms.SignerInfos[0]
        $curTsDigestAlg = if (-not [string]::IsNullOrWhiteSpace($tsSi.DigestAlgorithm.Value)) {
          $tsSi.DigestAlgorithm.Value
        } else {
          $tsSi.DigestAlgorithm.FriendlyName
        }

        # Verify TSTInfo (1.2.840.113549.1.9.16.1.4) messageImprint.hashAlgorithm.algorithm
        $tstContentType = $tsCms.ContentInfo.ContentType.Value
        if ($tstContentType -ne "1.2.840.113549.1.9.16.1.4") {
          Fail "Unexpected RFC 3161 timestamp ContentInfo type '$tstContentType' in token #$foundTimestampCount (expected id-ct-TSTInfo 1.2.840.113549.1.9.16.1.4)."
        }
        try {
          $tstReader = [System.Formats.Asn1.AsnReader]::new($tsCms.ContentInfo.Content, [System.Formats.Asn1.AsnEncodingRules]::BER)
          $tstSeq = $tstReader.ReadSequence()
          $null = $tstSeq.ReadInteger() # version
          $null = $tstSeq.ReadObjectIdentifier() # policy
          $imprintSeq = $tstSeq.ReadSequence() # MessageImprint messageImprint
          $imprintAlgSeq = $imprintSeq.ReadSequence() # AlgorithmIdentifier hashAlgorithm
          $curTstImprintAlgOid = $imprintAlgSeq.ReadObjectIdentifier()
          $null = $imprintSeq.ReadOctetString() # hashedMessage
          $imprintSeq.ThrowIfNotEmpty()
          $tstReader.ThrowIfNotEmpty()
        } catch {
          Fail "Failed to parse RFC 3161 TSTInfo ASN.1 messageImprint in token #$foundTimestampCount`: $($_.Exception.Message)"
        }

        if (-not (Test-StrongAlgorithm $curTsDigestAlg)) {
          Fail "Authenticode RFC 3161 timestamp token #$foundTimestampCount digest algorithm is weak or unsupported: '$curTsDigestAlg' (RFC 3161 SHA-256+ required)."
        }
        if (-not (Test-StrongAlgorithm $curTstImprintAlgOid)) {
          Fail "Authenticode RFC 3161 TSTInfo token #$foundTimestampCount messageImprint hash algorithm is weak or unsupported: '$curTstImprintAlgOid' (SHA-256+ required)."
        }
        $tsDigestAlg = $curTsDigestAlg
        $tstImprintAlgOid = $curTstImprintAlgOid
      }
    }
  }
  if ($foundTimestampCount -lt 1) {
    Fail "Authenticode RFC 3161 timestamp token is missing (RFC 3161 SHA-256+ required)."
  }
  return @{
    FileDigestAlgorithm = $fileDigestAlg
    SpcMessageDigestAlgorithm = $spcDigestAlgOid
    TimestampDigestAlgorithm = $tsDigestAlg
    TimestampImprintAlgorithm = $tstImprintAlgOid
  }
}

# 1. Host & parameter validation
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  Fail "This script must run on a Windows host."
}

if ($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$') {
  Fail "Invalid -Version '$Version' (expected semver like 0.1.0)."
}

$expectedUnsigned = $ExpectedUnsignedSha256.Trim().ToLowerInvariant()
if ($expectedUnsigned -notmatch '^[0-9a-f]{64}$') {
  Fail "-ExpectedUnsignedSha256 must be exactly 64 hexadecimal characters (SHA-256)."
}

$validatedTimestampUrl = Assert-HttpsTimestampUrl $TimestampUrl

$effectiveBaseUrl = if ([string]::IsNullOrWhiteSpace($ReleaseBaseUrl)) {
  "${RequiredBaseUrlPrefix}helpers-v$Version"
} else {
  $ReleaseBaseUrl
}
$effectiveBaseUrl = Assert-ReleaseBaseUrl $effectiveBaseUrl

$hasThumbprint = -not [string]::IsNullOrWhiteSpace($CertThumbprint)
$hasExternalCmd = -not [string]::IsNullOrWhiteSpace($ExternalSignCommand)
if ($hasThumbprint -eq $hasExternalCmd) {
  Fail "Supply exactly one signing mode: -CertThumbprint OR -ExternalSignCommand."
}

$normalizedAllowlist = @()
foreach ($rawTp in $AllowedLeafSha256Thumbprints) {
  $tp = $rawTp.Trim().ToLowerInvariant()
  if ($tp -notmatch '^[0-9a-f]{64}$') {
    Fail "Each entry in -AllowedLeafSha256Thumbprints must be a 64-hex SHA-256 leaf cert thumbprint."
  }
  $normalizedAllowlist += $tp
}

if (-not [string]::IsNullOrWhiteSpace($ExpectedSignerSubject) -and (Test-ControlChars $ExpectedSignerSubject)) {
  Fail "-ExpectedSignerSubject must not contain control characters."
}

if ($OutDir -notmatch '^[A-Za-z]:\\') {
  Fail "-OutDir must be an absolute local drive path: $OutDir"
}
Assert-PathChainNoReparse -TargetPath $OutDir -Label "-OutDir"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $OutDir -Label "-OutDir"

if (-not $AllowDirtyRepo) {
  $gitCmd = Get-Command git -CommandType Application -ErrorAction SilentlyContinue
  if ($null -eq $gitCmd) {
    Fail "git not found; cannot verify clean repository state (pass -AllowDirtyRepo only if intentional)."
  }
  $dirtyLines = @(& $gitCmd.Source -C $RepoRoot status --porcelain)
  if ($LASTEXITCODE -ne 0) {
    Fail "git status failed (exit $LASTEXITCODE); cannot verify clean repository state."
  }
  if ($dirtyLines.Count -gt 0) {
    Fail "Repository working tree is dirty. Commit or clean changes before signing (or pass -AllowDirtyRepo)."
  }
}

# 2. Validate unsigned input binary
if ($InputExe -notmatch '^[A-Za-z]:\\') {
  Fail "-InputExe must be an absolute local drive path: $InputExe"
}
if (-not (Test-Path -LiteralPath $InputExe -PathType Leaf)) {
  Fail "Unsigned input binary not found: $InputExe"
}
Assert-PathChainNoReparse -TargetPath $InputExe -Label "-InputExe"
$resolvedInputExe = [System.IO.Path]::GetFullPath($InputExe)
$null = Assert-Pe32PlusAmd64 -FilePath $resolvedInputExe

$inputItem = Get-Item -LiteralPath $resolvedInputExe -Force
$unsignedBytes = [int64]$inputItem.Length
$actualUnsignedSha = Get-LowerSha256File $resolvedInputExe
if (-not (Test-ConstantTimeHexEqual $actualUnsignedSha $expectedUnsigned)) {
  Fail "Input binary SHA-256 mismatch: expected $expectedUnsigned, got $actualUnsignedSha."
}

# 3. Stage copy outside repository tree (never sign in place)
Assert-PathChainNoReparse -TargetPath $OutDir -Label "-OutDir"
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
Assert-PathChainNoReparse -TargetPath $OutDir -Label "-OutDir"
$signedPath = Join-Path ([System.IO.Path]::GetFullPath($OutDir)) $SignedAssetName
$signedShaPath = "$signedPath.sha256"
Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $signedPath -Label "signed output"
Assert-OutsideRepo -RepoRoot $RepoRoot -Candidate $signedShaPath -Label "SHA-256 sidecar"
if ([string]::Equals($resolvedInputExe, $signedPath, [System.StringComparison]::OrdinalIgnoreCase)) {
  Fail "Refusing to sign -InputExe in place; choose a separate -OutDir."
}

Assert-RegularFileTargetIfExists -TargetPath $signedPath -Label "signed output"
Assert-RegularFileTargetIfExists -TargetPath $signedShaPath -Label "SHA-256 sidecar"

$verified = $false
$stagedCopyCreated = $false
$sidecarWritten = $false
$selectedLeafSha256 = $null
try {
  Copy-Item -LiteralPath $resolvedInputExe -Destination $signedPath -Force
  $stagedCopyCreated = $true
  if ((Get-LowerSha256File $signedPath) -ne $actualUnsignedSha) {
    Fail "Staged copy SHA-256 mismatch prior to signing."
  }

  # 4. Perform off-CI Authenticode signing with zero string concatenation / Invoke-Expression
  if ($hasThumbprint) {
    Assert-NoWeakOrSecretArgs -ArgList @($AdditionalSignToolArgs) -Label "-AdditionalSignToolArgs" -ForSignTool $true
    $signTool = Find-SignTool -ExplicitPath $SignToolPath
    $certSelection = Resolve-CertStoreSha1Selector -RequestedThumbprint $CertThumbprint -LocalMachine $UseLocalMachineStore.IsPresent
    $selectedLeafSha256 = $certSelection.LeafSha256
    $signArgs = @(
      "sign",
      "/fd", "SHA256",
      "/tr", $validatedTimestampUrl,
      "/td", "SHA256",
      "/sha1", $certSelection.StoreSelector
    )
    if ($UseLocalMachineStore.IsPresent) {
      $signArgs += "/sm"
    }
    $extraSignArgs = @($AdditionalSignToolArgs)
    if ($extraSignArgs.Count -gt 0) {
      $signArgs += $extraSignArgs
    }
    $signArgs += $signedPath

    Write-Host "release-helper: signing copy with Windows Kits signtool (SHA-256 + RFC 3161 HTTPS timestamp)..."
    & $signTool @signArgs
    if ($LASTEXITCODE -ne 0) {
      Fail "signtool exited with status $LASTEXITCODE."
    }
  } else {
    if ($ExternalSignCommand -notmatch '^[A-Za-z]:\\') {
      Fail "-ExternalSignCommand must be an absolute local drive path."
    }
    if (-not (Test-Path -LiteralPath $ExternalSignCommand -PathType Leaf)) {
      Fail "External signing command not found: $ExternalSignCommand"
    }
    Assert-PathChainNoReparse -TargetPath $ExternalSignCommand -Label "-ExternalSignCommand"
    $rawExternalArgs = @($ExternalSignArgs)
    Assert-NoWeakOrSecretArgs -ArgList $rawExternalArgs -Label "-ExternalSignArgs" -ForSignTool $false

    $expandedArgs = @()
    foreach ($arg in $rawExternalArgs) {
      $expanded = $arg.Replace("{INPUT}", $resolvedInputExe).Replace("{OUTPUT}", $signedPath).Replace("{TIMESTAMP_URL}", $validatedTimestampUrl)
      $expandedArgs += $expanded
    }
    if ($expandedArgs.Count -eq 0) {
      Fail "-ExternalSignArgs must be provided when using -ExternalSignCommand."
    }

    Write-Host "release-helper: invoking external signing command..."
    & ([System.IO.Path]::GetFullPath($ExternalSignCommand)) @expandedArgs
    if ($LASTEXITCODE -ne 0) {
      Fail "External signing command exited with status $LASTEXITCODE."
    }
    if ((Get-LowerSha256File $resolvedInputExe) -ne $actualUnsignedSha) {
      Fail "External signing command modified the unsigned input binary in place; refusing altered input."
    }
  }

  # 5. Strict post-signing verification
  if (-not (Test-Path -LiteralPath $signedPath -PathType Leaf)) {
    Fail "Expected signed output binary was not produced: $signedPath"
  }
  Assert-PathChainNoReparse -TargetPath $signedPath -Label "signed output"
  $pkcs7Bytes = Assert-Pe32PlusAmd64 -FilePath $signedPath -RequireAuthenticodeTable

  $signedItem = Get-Item -LiteralPath $signedPath -Force
  $signedBytes = [int64]$signedItem.Length
  $signedSha = Get-LowerSha256File $signedPath
  if (Test-ConstantTimeHexEqual $signedSha $actualUnsignedSha) {
    Fail "Signed output SHA-256 equals unsigned input SHA-256; refusing unsigned artifact."
  }
  if ($signedBytes -le $unsignedBytes) {
    Fail "Signed output byte length ($signedBytes) is not greater than unsigned input ($unsignedBytes)."
  }

  $sig = Get-AuthenticodeSignature -LiteralPath $signedPath -ErrorAction Stop
  if ($null -eq $sig -or $sig.Status.ToString() -ne "Valid") {
    $statusText = if ($null -ne $sig -and $null -ne $sig.Status) { $sig.Status.ToString() } else { "Unknown" }
    Fail "Authenticode signature status is not Valid (status=$statusText)."
  }
  if ($sig.SignatureType.ToString() -ne "Authenticode") {
    Fail "Expected embedded Authenticode signature (got '$($sig.SignatureType)')."
  }
  if ($null -eq $sig.SignerCertificate) {
    Fail "Authenticode SignerCertificate is missing."
  }
  $signerAlg = if (-not [string]::IsNullOrWhiteSpace($sig.SignerCertificate.SignatureAlgorithm.Value)) {
    $sig.SignerCertificate.SignatureAlgorithm.Value
  } else {
    $sig.SignerCertificate.SignatureAlgorithm.FriendlyName
  }
  if (-not (Test-StrongAlgorithm $signerAlg)) {
    Fail "Signer certificate uses a weak or unsupported signature algorithm: '$signerAlg' (SHA-256+ required)."
  }

  $signerSubject = [string]$sig.SignerCertificate.Subject
  if (-not [string]::IsNullOrWhiteSpace($ExpectedSignerSubject)) {
    if (-not [string]::Equals($signerSubject.Trim(), $ExpectedSignerSubject.Trim(), [System.StringComparison]::OrdinalIgnoreCase)) {
      Fail "Signer Subject DN does not match -ExpectedSignerSubject."
    }
  }

  $leafSha256 = Get-CertSha256Hex $sig.SignerCertificate.RawData
  if ($null -ne $selectedLeafSha256 -and -not (Test-ConstantTimeHexEqual $leafSha256 $selectedLeafSha256)) {
    Fail "Signed binary leaf certificate SHA-256 thumbprint does not match the certificate selected for signing."
  }
  if ($normalizedAllowlist.Count -gt 0) {
    $matched = $false
    foreach ($allowed in $normalizedAllowlist) {
      if (Test-ConstantTimeHexEqual $leafSha256 $allowed) {
        $matched = $true
        break
      }
    }
    if (-not $matched) {
      Fail "Leaf certificate SHA-256 thumbprint does not match -AllowedLeafSha256Thumbprints."
    }
  }

  if ($null -eq $sig.TimeStamperCertificate) {
    Fail "Authenticode signature is missing a required RFC 3161 timestamp."
  }
  $tsAlg = if (-not [string]::IsNullOrWhiteSpace($sig.TimeStamperCertificate.SignatureAlgorithm.Value)) {
    $sig.TimeStamperCertificate.SignatureAlgorithm.Value
  } else {
    $sig.TimeStamperCertificate.SignatureAlgorithm.FriendlyName
  }
  if (-not (Test-StrongAlgorithm $tsAlg)) {
    Fail "Timestamp certificate uses a weak or unsupported signature algorithm: '$tsAlg' (SHA-256+ required)."
  }

  $pkcs7Digests = Assert-SignedPkcs7Digests -Pkcs7Bytes $pkcs7Bytes

  # 6. Write sidecar SHA-256 digest file outside repo tree
  Assert-RegularFileTargetIfExists -TargetPath $signedShaPath -Label "SHA-256 sidecar"
  $shaBytes = [System.Text.UTF8Encoding]::new($false).GetBytes("$signedSha  $SignedAssetName`n")
  $shaStream = [System.IO.File]::Open($signedShaPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
  $sidecarWritten = $true
  try {
    $shaStream.Write($shaBytes, 0, $shaBytes.Length)
    $shaStream.Flush()
  } finally {
    $shaStream.Dispose()
  }
  $verified = $true

  Write-Host "release-helper: verified signed binary"
  Write-Host "  file:                $signedPath"
  Write-Host "  sha256:              $signedSha"
  Write-Host "  bytes:               $signedBytes"
  Write-Host "  signerSubject:       $signerSubject"
  Write-Host "  leafThumbprintSha256: $leafSha256"
  Write-Host "  fileDigestAlg:       $($pkcs7Digests.FileDigestAlgorithm)"
  Write-Host "  spcMessageDigestAlg: $($pkcs7Digests.SpcMessageDigestAlgorithm)"
  Write-Host "  timestampDigestAlg:  $($pkcs7Digests.TimestampDigestAlgorithm)"
  Write-Host "  timestampImprintAlg: $($pkcs7Digests.TimestampImprintAlgorithm)"
  Write-Host "  sha256File:          $signedShaPath"

  $rendererPath = Join-Path $RepoRoot "scripts\render-helper-pins-snippet.mjs"
  $rendererArgs = @(
    $rendererPath,
    "--version", $Version,
    "--base-url", $effectiveBaseUrl,
    "--win32-x64-signed", $signedPath,
    "--win32-x64-unsigned-sha256", $actualUnsignedSha,
    "--win-signer-subject", $signerSubject,
    "--win-signer-thumbprint", $leafSha256,
    "--win-require-timestamp", "true"
  )

  if ($RunPinRenderer) {
    $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) {
      Fail "node not found on PATH; omit -RunPinRenderer or install Node.js 22+ to invoke render-helper-pins-snippet.mjs."
    }
    Write-Host ""
    Write-Host "release-helper: HELPER_PINS snippet:"
    & $nodeCmd.Source @rendererArgs
    if ($LASTEXITCODE -ne 0) {
      Fail "render-helper-pins-snippet.mjs exited with status $LASTEXITCODE."
    }
  } else {
    Write-Host ""
    Write-Host "Next step (render HELPER_PINS snippet in PowerShell):"
    Write-Host "  node scripts/render-helper-pins-snippet.mjs ``"
    Write-Host "    --version $(Format-PsSingleQuoted $Version) ``"
    Write-Host "    --base-url $(Format-PsSingleQuoted $effectiveBaseUrl) ``"
    Write-Host "    --win32-x64-signed $(Format-PsSingleQuoted $signedPath) ``"
    Write-Host "    --win32-x64-unsigned-sha256 $(Format-PsSingleQuoted $actualUnsignedSha) ``"
    Write-Host "    --win-signer-subject $(Format-PsSingleQuoted $signerSubject) ``"
    Write-Host "    --win-signer-thumbprint $(Format-PsSingleQuoted $leafSha256) ``"
    Write-Host "    --win-require-timestamp true"
  }
} finally {
  if (-not $verified -and $stagedCopyCreated) {
    if (Test-Path -LiteralPath $signedPath -PathType Leaf) {
      Remove-Item -LiteralPath $signedPath -Force -ErrorAction SilentlyContinue
    }
  }
  if (-not $verified -and $sidecarWritten) {
    if (Test-Path -LiteralPath $signedShaPath -PathType Leaf) {
      Remove-Item -LiteralPath $signedShaPath -Force -ErrorAction SilentlyContinue
    }
  }
}
