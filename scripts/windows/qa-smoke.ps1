<#
.SYNOPSIS
  Non-destructive Windows QA smoke runner for browxai (PowerShell 5.1 and PowerShell 7+).

.DESCRIPTION
  Runs a repeatable Windows smoke suite against an installed `browxai` CLI or a built
  source checkout (`dist\cli.js`). Zero admin privileges required, zero registry writes,
  and all temporary files plus the child stdio server process are cleaned up in `finally`.

  `browxai serve` is unavailable on Windows until a signed helper pin exists, so the script
  never starts a daemon. Step 3 asserts the refusal. Step 4 drives the managed browser
  through `browxai --stdio`, speaking MCP JSON-RPC over the child's stdin and stdout.

  Hardware verification status (unverified on Windows hardware until executed on a real
  Windows host and a redacted report is attached):
    Step 1 - Environment, Node >= 22, and `browxai --version` : unverified on Windows hardware
    Step 2 - `browxai doctor --json` parse and redaction      : unverified on Windows hardware
    Step 3 - `browxai serve` refusal on a Windows named pipe  : unverified on Windows hardware
    Step 4 - Real browser session smoke over stdio            : unverified on Windows hardware
    Step 5 - Clipboard write smoke (`clip.exe`, opt-in)       : unverified on Windows hardware
    Step 6 - Isolated `browxai init` in spaced dir (opt-in)   : unverified on Windows hardware

  See `docs/ai-context/testing/windows-qa-smoke.md` for invocation, flags, and redaction details.

.PARAMETER OutDir
  Directory where redacted JSON and Markdown reports are written. Defaults to the current directory.

.PARAMETER BrowxaiPath
  Optional explicit path to `browxai.exe`, `browxai.cmd`, or `dist\cli.js`.

.PARAMETER Channel
  Optional browser channel passed to `open_session` (for example `chrome`, `chromium`, or `msedge`).

.PARAMETER Headed
  Launch the smoke browser headed instead of headless (`BROWX_HEADLESS=0`).

.PARAMETER TestClipboard
  Opt-in switch to test live `clip.exe` stdin write and unique-marker round-trip.
  Disabled by default so the user clipboard is never modified unexpectedly.

.PARAMETER CheckInit
  Opt-in switch to run an isolated `browxai init` inside a temporary directory whose path
  contains spaces, using `--no-write-user-config --no-smoke`.

.PARAMETER CommandTimeoutSeconds
  Per-command timeout in seconds for CLI and browser calls. Default: 120.
#>
[CmdletBinding()]
param(
  [string]$OutDir = "",
  [string]$BrowxaiPath = "",
  [string]$Channel = "",
  [switch]$Headed,
  [switch]$TestClipboard,
  [switch]$CheckInit,
  [int]$CommandTimeoutSeconds = 120
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# -----------------------------------------------------------------------------
# Helpers (compatible with Windows PowerShell 5.1 and PowerShell 7+)
# -----------------------------------------------------------------------------

function Get-ObjectProperty {
  param(
    [object]$InputObject,
    [string]$Name,
    [object]$Default = $null
  )
  if ($null -eq $InputObject) {
    return $Default
  }
  $prop = $InputObject.PSObject.Properties[$Name]
  if ($null -eq $prop) {
    return $Default
  }
  return $prop.Value
}

function Write-Utf8NoBomFile {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$Content
  )
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Format-WindowsArg {
  param([string]$Value)
  if ($null -eq $Value -or $Value.Length -eq 0) {
    return '""'
  }
  if ($Value -notmatch '[\s"]') {
    return $Value
  }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashes = 0
  for ($i = 0; $i -lt $Value.Length; $i++) {
    $ch = $Value[$i]
    if ($ch -eq '\') {
      $backslashes++
    } elseif ($ch -eq '"') {
      if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes * 2)
        $backslashes = 0
      }
      [void]$sb.Append('\"')
    } else {
      if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes)
        $backslashes = 0
      }
      [void]$sb.Append($ch)
    }
  }
  if ($backslashes -gt 0) {
    [void]$sb.Append('\', $backslashes * 2)
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

function Join-WindowsArgs {
  param([string[]]$Arguments)
  $parts = @()
  foreach ($arg in @($Arguments)) {
    $parts += (Format-WindowsArg -Value $arg)
  }
  return ($parts -join " ")
}

function Assert-SafeCmdBatchArgs {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @()
  )
  $metaPattern = '[&|<>^%!"\r\n\0]'
  if ($FilePath -match $metaPattern) {
    throw "Refusing to invoke .cmd/.bat shim via cmd.exe because path contains cmd metacharacters: $FilePath (prefer browxai.exe or dist\cli.js)."
  }
  foreach ($arg in @($Arguments)) {
    if ($null -ne $arg -and $arg -match $metaPattern) {
      throw "Refusing to invoke .cmd/.bat shim via cmd.exe because an argument contains cmd metacharacters (prefer browxai.exe or dist\cli.js)."
    }
  }
}

function Build-RedactionContext {
  $secretValues = @()
  $envVars = [System.Environment]::GetEnvironmentVariables()
  foreach ($entry in $envVars.GetEnumerator()) {
    $key = [string]$entry.Key
    $val = [string]$entry.Value
    if ([string]::IsNullOrEmpty($val) -or $val.Length -lt 4) {
      continue
    }
    if ($key -match '(?i)^BROWX_.*(TOKEN|SECRET|PASSWORD|PASS|KEY|AUTH|COOKIE)' -or
        $key -match '(?i)(^|_)(TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|CLIENT_SECRET|API_KEY|PRIVATE_KEY|PASSWORD)$') {
      $secretValues += [PSCustomObject]@{
        Name  = $key
        Value = $val
      }
    }
  }
  $secretValues = @($secretValues | Sort-Object -Property { $_.Value.Length } -Descending)

  return [PSCustomObject]@{
    UserProfile  = [string]$env:USERPROFILE
    AppData      = [string]$env:APPDATA
    LocalAppData = [string]$env:LOCALAPPDATA
    UserName     = [string]$env:USERNAME
    UserDomain   = [string]$env:USERDOMAIN
    Secrets      = $secretValues
  }
}

function Redact-Text {
  param(
    [AllowNull()][string]$Text,
    [Parameter(Mandatory = $true)][object]$Context
  )
  if ([string]::IsNullOrEmpty($Text)) {
    return $Text
  }
  $result = $Text

  # 1. Scrub env-based token and secret values first (longest first).
  foreach ($sec in @($Context.Secrets)) {
    if (-not [string]::IsNullOrEmpty($sec.Value)) {
      $pattern = [regex]::Escape($sec.Value)
      $result = [regex]::Replace($result, $pattern, "<REDACTED_TOKEN>")
    }
  }

  # 2. Scrub inline BROWX_*TOKEN* assignments, generic credential keys, and auth/cookie headers.
  $result = [regex]::Replace(
    $result,
    '(?i)(BROWX_[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)[A-Z0-9_]*\s*[=:]\s*)([^\s''",;}\]]+)',
    '$1<REDACTED_TOKEN>'
  )
  $result = [regex]::Replace(
    $result,
    '(?i)(\b(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PRIVATE_KEY|AUTH_TOKEN|SESSION_TOKEN)\s*[=:]\s*)(?:([''"])[^''"]*\2|[^\s''",;}\]]+)',
    '$1<REDACTED_TOKEN>'
  )
  $result = [regex]::Replace(
    $result,
    '(?i)(\bAuthorization\s*:\s*)(?:(?:Bearer|Basic|Token)\s+)?([^\r\n''",;}\]]+)',
    '$1<REDACTED_TOKEN>'
  )
  $result = [regex]::Replace(
    $result,
    '(?i)(\b(?:Set-)?Cookie\s*:\s*)([^\r\n]+)',
    '$1<REDACTED_COOKIE>'
  )
  $result = [regex]::Replace(
    $result,
    '(?i)(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})',
    '$1<REDACTED_TOKEN>'
  )

  # 3. Scrub known profile paths in raw, forward-slash, and JSON-escaped forms.
  $pathPairs = @(
    @{ Path = $Context.AppData; Token = "<APPDATA>" },
    @{ Path = $Context.LocalAppData; Token = "<LOCALAPPDATA>" },
    @{ Path = $Context.UserProfile; Token = "<USERPROFILE>" }
  )
  foreach ($pair in $pathPairs) {
    $rawPath = [string]$pair.Path
    if ([string]::IsNullOrEmpty($rawPath)) {
      continue
    }
    $variants = @(
      $rawPath,
      ($rawPath -replace '\\', '/'),
      ($rawPath -replace '\\', '\\')
    )
    foreach ($variant in $variants) {
      if (-not [string]::IsNullOrEmpty($variant)) {
        $result = [regex]::Replace($result, [regex]::Escape($variant), $pair.Token, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
      }
    }
  }

  # 4. Scrub any remaining C:\Users\<name> style paths.
  $result = [regex]::Replace($result, '(?i)[A-Z]:\\\\Users\\\\[^\\/:*?"<>|\r\n''"\s]+', '<USERPROFILE>')
  $result = [regex]::Replace($result, '(?i)[A-Z]:\\Users\\[^\\/:*?"<>|\r\n''"\s]+', '<USERPROFILE>')
  $result = [regex]::Replace($result, '(?i)[A-Z]:/Users/[^/:*?"<>|\r\n''"\s]+', '<USERPROFILE>')

  # 5. Scrub DOMAIN\USERNAME and standalone USERNAME (avoiding short/keyword collisions).
  $user = [string]$Context.UserName
  $domain = [string]$Context.UserDomain
  if (-not [string]::IsNullOrEmpty($user)) {
    if (-not [string]::IsNullOrEmpty($domain)) {
      $domUserEsc = [regex]::Escape("$domain\\$user")
      $result = [regex]::Replace($result, $domUserEsc, "<DOMAIN>\\<USERNAME>", [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
      $domUser = [regex]::Escape("$domain\$user")
      $result = [regex]::Replace($result, $domUser, "<DOMAIN>\<USERNAME>", [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
    $reserved = @(
      "node", "pipe", "pass", "fail", "skip", "info", "true", "false",
      "browxai", "chrome", "chromium", "windows", "user", "test", "temp", "data"
    )
    $isReserved = $reserved -contains $user.ToLowerInvariant()
    if ($user.Length -ge 3 -and -not $isReserved) {
      $userPattern = '\b' + [regex]::Escape($user) + '\b'
      $result = [regex]::Replace($result, $userPattern, "<USERNAME>", [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
  }

  return $result
}

function Redact-Object {
  param(
    [AllowNull()][object]$InputObject,
    [Parameter(Mandatory = $true)][object]$Context
  )
  if ($null -eq $InputObject) {
    return $null
  }
  if ($InputObject -is [string]) {
    return (Redact-Text -Text $InputObject -Context $Context)
  }
  if ($InputObject -is [ValueType]) {
    return $InputObject
  }
  if ($InputObject -is [System.Collections.IDictionary]) {
    $outDict = [ordered]@{}
    foreach ($key in $InputObject.Keys) {
      $k = Redact-Text -Text ([string]$key) -Context $Context
      $outDict[$k] = Redact-Object -InputObject $InputObject[$key] -Context $Context
    }
    return $outDict
  }
  if ($InputObject -is [System.Collections.IEnumerable]) {
    $list = @()
    foreach ($item in $InputObject) {
      $list += ,(Redact-Object -InputObject $item -Context $Context)
    }
    return ,$list
  }
  if ($InputObject -is [PSCustomObject]) {
    $outObj = [ordered]@{}
    foreach ($prop in $InputObject.PSObject.Properties) {
      $outObj[$prop.Name] = Redact-Object -InputObject $prop.Value -Context $Context
    }
    return [PSCustomObject]$outObj
  }
  return (Redact-Text -Text ([string]$InputObject) -Context $Context)
}

function Stop-ProcessTree {
  param([int]$ProcessId)
  if ($ProcessId -le 0) {
    return
  }
  try {
    $tk = New-Object System.Diagnostics.ProcessStartInfo
    $tk.FileName = "taskkill.exe"
    $tk.Arguments = "/PID $ProcessId /T /F"
    $tk.UseShellExecute = $false
    $tk.RedirectStandardOutput = $true
    $tk.RedirectStandardError = $true
    $tk.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($tk)
    if ($null -ne $p) {
      [void]$p.WaitForExit(5000)
      $p.Dispose()
    }
  } catch {
    # Best effort cleanup only.
  }
}

function Invoke-CapturedProcess {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [hashtable]$EnvOverrides = @{},
    [string]$WorkingDirectory = "",
    [int]$TimeoutSeconds = 120,
    [AllowNull()][string]$StdinText = $null
  )

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.RedirectStandardInput = ($null -ne $StdinText)
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  if (-not [string]::IsNullOrEmpty($WorkingDirectory)) {
    $psi.WorkingDirectory = $WorkingDirectory
  }

  $ext = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
  if ($ext -eq ".cmd" -or $ext -eq ".bat") {
    Assert-SafeCmdBatchArgs -FilePath $FilePath -Arguments $Arguments
    $comSpec = $env:ComSpec
    if ([string]::IsNullOrEmpty($comSpec)) {
      $comSpec = "cmd.exe"
    }
    $inner = (Format-WindowsArg -Value $FilePath)
    if (@($Arguments).Count -gt 0) {
      $inner = $inner + " " + (Join-WindowsArgs -Arguments $Arguments)
    }
    $psi.FileName = $comSpec
    $psi.Arguments = '/d /s /c "' + $inner + '"'
  } else {
    $psi.FileName = $FilePath
    $psi.Arguments = Join-WindowsArgs -Arguments $Arguments
  }

  if ($null -ne $EnvOverrides) {
    foreach ($key in $EnvOverrides.Keys) {
      $val = $EnvOverrides[$key]
      if ($null -eq $val) {
        if ($psi.EnvironmentVariables.ContainsKey($key)) {
          $psi.EnvironmentVariables.Remove($key)
        }
      } else {
        $psi.EnvironmentVariables[$key] = [string]$val
      }
    }
  }

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  $timedOut = $false
  $sw = [System.Diagnostics.Stopwatch]::StartNew()

  try {
    [void]$proc.Start()
    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()

    if ($null -ne $StdinText) {
      $proc.StandardInput.Write($StdinText)
      $proc.StandardInput.Close()
    }

    $exited = $proc.WaitForExit($TimeoutSeconds * 1000)
    if (-not $exited) {
      $timedOut = $true
      Stop-ProcessTree -ProcessId $proc.Id
      try { $proc.Kill() } catch {}
      [void]$proc.WaitForExit(3000)
    }

    [void]$stdoutTask.Wait(3000)
    [void]$stderrTask.Wait(3000)

    $stdoutVal = ""
    if ($stdoutTask.IsCompleted) { $stdoutVal = $stdoutTask.Result }
    $stderrVal = ""
    if ($stderrTask.IsCompleted) { $stderrVal = $stderrTask.Result }

    $code = -1
    if ($proc.HasExited) {
      $code = $proc.ExitCode
    }
    $sw.Stop()

    return [PSCustomObject]@{
      ExitCode  = $code
      StdOut    = $stdoutVal
      StdErr    = $stderrVal
      TimedOut  = $timedOut
      ElapsedMs = [int]$sw.ElapsedMilliseconds
    }
  } finally {
    $proc.Dispose()
  }
}

function Resolve-BrowxaiTarget {
  param(
    [string]$ExplicitPath,
    [string]$NodeExe
  )

  if (-not [string]::IsNullOrEmpty($ExplicitPath)) {
    if (-not (Test-Path -LiteralPath $ExplicitPath)) {
      return [PSCustomObject]@{
        Found      = $false
        Error      = "Explicit -BrowxaiPath does not exist: $ExplicitPath"
        FilePath   = ""
        PrefixArgs = @()
        ShimPath   = $ExplicitPath
        Kind       = "explicit"
      }
    }
    $resolved = (Resolve-Path -LiteralPath $ExplicitPath).Path
    $ext = [System.IO.Path]::GetExtension($resolved).ToLowerInvariant()
    if ($ext -eq ".js" -or $ext -eq ".mjs" -or $ext -eq ".cjs") {
      if ([string]::IsNullOrEmpty($NodeExe)) {
        return [PSCustomObject]@{
          Found      = $false
          Error      = "node.exe is required to run -BrowxaiPath script: $resolved"
          FilePath   = ""
          PrefixArgs = @()
          ShimPath   = $resolved
          Kind       = "node-script"
        }
      }
      return [PSCustomObject]@{
        Found      = $true
        Error      = ""
        FilePath   = $NodeExe
        PrefixArgs = @($resolved)
        ShimPath   = $resolved
        Kind       = "node-script"
      }
    }
    if ($ext -eq ".ps1") {
      $psHost = if ($PSVersionTable.PSVersion.Major -ge 6) { "pwsh.exe" } else { "powershell.exe" }
      return [PSCustomObject]@{
        Found      = $true
        Error      = ""
        FilePath   = $psHost
        PrefixArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $resolved)
        ShimPath   = $resolved
        Kind       = "ps1-shim"
      }
    }
    return [PSCustomObject]@{
      Found      = $true
      Error      = ""
      FilePath   = $resolved
      PrefixArgs = @()
      ShimPath   = $resolved
      Kind       = "explicit"
    }
  }

  $cmdExe = Get-Command "browxai.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $cmdExe -and -not [string]::IsNullOrEmpty($cmdExe.Source)) {
    return [PSCustomObject]@{
      Found      = $true
      Error      = ""
      FilePath   = $cmdExe.Source
      PrefixArgs = @()
      ShimPath   = $cmdExe.Source
      Kind       = "exe"
    }
  }

  $cmdBatch = Get-Command "browxai.cmd" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $cmdBatch -and -not [string]::IsNullOrEmpty($cmdBatch.Source)) {
    return [PSCustomObject]@{
      Found      = $true
      Error      = ""
      FilePath   = $cmdBatch.Source
      PrefixArgs = @()
      ShimPath   = $cmdBatch.Source
      Kind       = "cmd-shim"
    }
  }

  $cmdAny = Get-Command "browxai" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $cmdAny -and -not [string]::IsNullOrEmpty($cmdAny.Source)) {
    $src = $cmdAny.Source
    $ext = [System.IO.Path]::GetExtension($src).ToLowerInvariant()
    if ($ext -eq ".ps1") {
      $siblingCmd = [System.IO.Path]::ChangeExtension($src, ".cmd")
      if (Test-Path -LiteralPath $siblingCmd) {
        return [PSCustomObject]@{
          Found      = $true
          Error      = ""
          FilePath   = $siblingCmd
          PrefixArgs = @()
          ShimPath   = $siblingCmd
          Kind       = "cmd-shim"
        }
      }
      $psHost = if ($PSVersionTable.PSVersion.Major -ge 6) { "pwsh.exe" } else { "powershell.exe" }
      return [PSCustomObject]@{
        Found      = $true
        Error      = ""
        FilePath   = $psHost
        PrefixArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $src)
        ShimPath   = $src
        Kind       = "ps1-shim"
      }
    }
    return [PSCustomObject]@{
      Found      = $true
      Error      = ""
      FilePath   = $src
      PrefixArgs = @()
      ShimPath   = $src
      Kind       = "path-command"
    }
  }

  # Source-checkout fallback: <repo>\dist\cli.js
  $scriptsDir = Split-Path -Path $PSScriptRoot -Parent
  $repoRoot = Split-Path -Path $scriptsDir -Parent
  $distCli = [System.IO.Path]::Combine($repoRoot, "dist", "cli.js")
  if (Test-Path -LiteralPath $distCli) {
    if ([string]::IsNullOrEmpty($NodeExe)) {
      return [PSCustomObject]@{
        Found      = $false
        Error      = "Found dist\cli.js, but node was not found on PATH."
        FilePath   = ""
        PrefixArgs = @()
        ShimPath   = $distCli
        Kind       = "repo-dist"
      }
    }
    return [PSCustomObject]@{
      Found      = $true
      Error      = ""
      FilePath   = $NodeExe
      PrefixArgs = @($distCli)
      ShimPath   = $distCli
      Kind       = "repo-dist"
    }
  }

  return [PSCustomObject]@{
    Found      = $false
    Error      = "browxai CLI not found on PATH and dist\cli.js not built in this checkout."
    FilePath   = ""
    PrefixArgs = @()
    ShimPath   = ""
    Kind       = "missing"
  }
}

function Invoke-Browxai {
  param(
    [Parameter(Mandatory = $true)][object]$Target,
    [string[]]$Arguments = @(),
    [hashtable]$EnvOverrides = @{},
    [int]$TimeoutSeconds = 120
  )
  $fullArgs = @()
  foreach ($p in @($Target.PrefixArgs)) {
    $fullArgs += $p
  }
  foreach ($a in @($Arguments)) {
    $fullArgs += $a
  }
  return (Invoke-CapturedProcess -FilePath $Target.FilePath -Arguments $fullArgs -EnvOverrides $EnvOverrides -TimeoutSeconds $TimeoutSeconds)
}

function Get-WindowsOsInfo {
  $osString = [System.Environment]::OSVersion.VersionString
  $productName = ""
  $displayVersion = ""
  $currentBuild = ""
  $ubr = ""

  # Read-only registry lookup for Windows build metadata (zero writes, zero admin).
  try {
    $regPath = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion"
    if (Test-Path -LiteralPath $regPath) {
      $props = Get-ItemProperty -LiteralPath $regPath -ErrorAction Stop
      $productName = [string](Get-ObjectProperty -InputObject $props -Name "ProductName" -Default "")
      $displayVersion = [string](Get-ObjectProperty -InputObject $props -Name "DisplayVersion" -Default "")
      $currentBuild = [string](Get-ObjectProperty -InputObject $props -Name "CurrentBuild" -Default "")
      $ubr = [string](Get-ObjectProperty -InputObject $props -Name "UBR" -Default "")
    }
  } catch {
    # Non-Windows or restricted read: keep VersionString only.
  }

  $buildLabel = $osString
  if (-not [string]::IsNullOrEmpty($currentBuild)) {
    $buildInt = 0
    if ([int]::TryParse($currentBuild, [ref]$buildInt) -and $buildInt -ge 22000 -and $productName -match '^Windows 10\b') {
      # Registry ProductName continues to report "Windows 10 ..." on Windows 11 builds (>= 22000).
      $productName = $productName -replace '^Windows 10\b', 'Windows 11'
    }
    $buildNum = $currentBuild
    if (-not [string]::IsNullOrEmpty($ubr)) {
      $buildNum = "$currentBuild.$ubr"
    }
    if (-not [string]::IsNullOrEmpty($displayVersion)) {
      $buildLabel = "$productName $displayVersion (Build $buildNum)"
    } else {
      $buildLabel = "$productName (Build $buildNum)"
    }
    $buildLabel = $buildLabel.Trim()
  }

  return [PSCustomObject]@{
    VersionString  = $osString
    BuildLabel     = $buildLabel
    ProductName    = $productName
    DisplayVersion = $displayVersion
    CurrentBuild   = $currentBuild
    UBR            = $ubr
  }
}

# Starts `browxai --stdio` as a child process and returns a client object. The child is
# an MCP server on stdio: one JSON-RPC message per line on stdin and on stdout. Windows
# serve is unavailable until a helper pin exists, so the browser smoke talks to the
# server this way and needs no daemon, no named pipe and no helper.
function Start-McpStdioClient {
  param(
    [Parameter(Mandatory = $true)][object]$Target,
    [hashtable]$EnvOverrides = @{}
  )

  $fullArgs = @()
  foreach ($p in @($Target.PrefixArgs)) {
    $fullArgs += $p
  }
  $fullArgs += "--stdio"

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  $launchFile = $Target.FilePath
  $ext = [System.IO.Path]::GetExtension($launchFile).ToLowerInvariant()
  if ($ext -eq ".cmd" -or $ext -eq ".bat") {
    Assert-SafeCmdBatchArgs -FilePath $launchFile -Arguments $fullArgs
    $comSpec = $env:ComSpec
    if ([string]::IsNullOrEmpty($comSpec)) {
      $comSpec = "cmd.exe"
    }
    $inner = (Format-WindowsArg -Value $launchFile) + " " + (Join-WindowsArgs -Arguments $fullArgs)
    $psi.FileName = $comSpec
    $psi.Arguments = '/d /s /c "' + $inner + '"'
  } else {
    $psi.FileName = $launchFile
    $psi.Arguments = Join-WindowsArgs -Arguments $fullArgs
  }

  foreach ($key in $EnvOverrides.Keys) {
    $val = $EnvOverrides[$key]
    if ($null -eq $val) {
      if ($psi.EnvironmentVariables.ContainsKey($key)) {
        $psi.EnvironmentVariables.Remove($key)
      }
    } else {
      $psi.EnvironmentVariables[$key] = [string]$val
    }
  }

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()

  # Write through our own UTF-8 writer without a byte order mark. The default stdin
  # writer follows the console code page, which can prepend a mark on some hosts.
  $writer = New-Object System.IO.StreamWriter($proc.StandardInput.BaseStream, (New-Object System.Text.UTF8Encoding($false)))
  $writer.NewLine = "`n"
  $writer.AutoFlush = $true

  return [PSCustomObject]@{
    Process     = $proc
    Writer      = $writer
    StderrTask  = $proc.StandardError.ReadToEndAsync()
    PendingRead = $null
    NextId      = 1
  }
}

function Send-McpMessage {
  param(
    [Parameter(Mandatory = $true)][object]$Client,
    [Parameter(Mandatory = $true)][hashtable]$Message
  )
  $Client.Writer.WriteLine(($Message | ConvertTo-Json -Depth 10 -Compress))
}

# Reads stdout lines until the response with the given id arrives. Lines that are not
# JSON, notifications and server requests are skipped. Returns a record with the parsed
# message, or with TimedOut or Closed set.
function Read-McpResponse {
  param(
    [Parameter(Mandatory = $true)][object]$Client,
    [Parameter(Mandatory = $true)][int]$Id,
    [int]$TimeoutSeconds = 120
  )
  $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
  while ($true) {
    $remainingMs = [int][Math]::Max(0, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    if ($null -eq $Client.PendingRead) {
      $Client.PendingRead = $Client.Process.StandardOutput.ReadLineAsync()
    }
    if (-not $Client.PendingRead.Wait($remainingMs)) {
      return [PSCustomObject]@{ TimedOut = $true; Closed = $false; Message = $null }
    }
    $line = $Client.PendingRead.Result
    $Client.PendingRead = $null
    if ($null -eq $line) {
      return [PSCustomObject]@{ TimedOut = $false; Closed = $true; Message = $null }
    }
    if ([string]::IsNullOrWhiteSpace($line)) {
      continue
    }
    $msg = $null
    try {
      $msg = $line | ConvertFrom-Json
    } catch {
      continue
    }
    if ($null -eq $msg -or $null -ne $msg.PSObject.Properties["method"]) {
      continue
    }
    $msgId = Get-ObjectProperty -InputObject $msg -Name "id"
    if ($null -ne $msgId -and ([string]$msgId) -eq ([string]$Id)) {
      return [PSCustomObject]@{ TimedOut = $false; Closed = $false; Message = $msg }
    }
  }
}

# Sends one JSON-RPC request and waits for its response.
function Invoke-McpRequest {
  param(
    [Parameter(Mandatory = $true)][object]$Client,
    [Parameter(Mandatory = $true)][string]$Method,
    [hashtable]$Params = @{},
    [int]$TimeoutSeconds = 120
  )
  $id = [int]$Client.NextId
  $Client.NextId = $id + 1
  Send-McpMessage -Client $Client -Message @{
    jsonrpc = "2.0"
    id      = $id
    method  = $Method
    params  = $Params
  }
  return (Read-McpResponse -Client $Client -Id $id -TimeoutSeconds $TimeoutSeconds)
}

# MCP initialize handshake. Returns an empty string on success, else a one-line reason.
function Initialize-McpStdioClient {
  param(
    [Parameter(Mandatory = $true)][object]$Client,
    [int]$TimeoutSeconds = 60
  )
  $res = Invoke-McpRequest -Client $Client -Method "initialize" -Params @{
    protocolVersion = "2025-06-18"
    capabilities    = @{}
    clientInfo      = @{ name = "browxai-windows-qa"; version = "0" }
  } -TimeoutSeconds $TimeoutSeconds
  if ($res.TimedOut) {
    return "initialize timed out after $TimeoutSeconds seconds."
  }
  if ($res.Closed) {
    return "the server closed stdout before answering initialize."
  }
  $err = Get-ObjectProperty -InputObject $res.Message -Name "error"
  if ($null -ne $err) {
    return ("initialize returned an error: " + [string](Get-ObjectProperty -InputObject $err -Name "message" -Default ""))
  }
  Send-McpMessage -Client $Client -Message @{
    jsonrpc = "2.0"
    method  = "notifications/initialized"
  }
  return ""
}

# Calls one tool over the stdio client. The result mirrors what `browxai call` prints, so
# the step code reads the same fields: Doc.isError, Doc.data (the first text item parsed
# as JSON when it holds an object or array), Doc.text (the first text item as is), and an
# exit code of 0 ok, 1 tool error or `data.ok` false, 3 no answer.
function Invoke-McpStdioTool {
  param(
    [Parameter(Mandatory = $true)][object]$Client,
    [Parameter(Mandatory = $true)][string]$ToolName,
    [Parameter(Mandatory = $true)][hashtable]$ToolArgs,
    [int]$TimeoutSeconds = 120
  )

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $res = Invoke-McpRequest -Client $Client -Method "tools/call" -Params @{
    name      = $ToolName
    arguments = $ToolArgs
  } -TimeoutSeconds $TimeoutSeconds
  $sw.Stop()

  $out = [ordered]@{
    ExitCode  = 3
    StdOut    = ""
    StdErr    = ""
    TimedOut  = $false
    ElapsedMs = [int]$sw.ElapsedMilliseconds
    Doc       = $null
    ParseErr  = ""
  }

  if ($res.TimedOut) {
    $out.TimedOut = $true
    $out.StdErr = "$ToolName timed out after $TimeoutSeconds seconds."
    return [PSCustomObject]$out
  }
  if ($res.Closed) {
    $out.StdErr = "the server closed stdout during $ToolName."
    return [PSCustomObject]$out
  }

  $rpcError = Get-ObjectProperty -InputObject $res.Message -Name "error"
  if ($null -ne $rpcError) {
    $out.ExitCode = 1
    $out.StdErr = [string](Get-ObjectProperty -InputObject $rpcError -Name "message" -Default "")
    return [PSCustomObject]$out
  }

  $result = Get-ObjectProperty -InputObject $res.Message -Name "result"
  $isError = [bool](Get-ObjectProperty -InputObject $result -Name "isError" -Default $false)
  $firstText = $null
  foreach ($item in @(Get-ObjectProperty -InputObject $result -Name "content" -Default @())) {
    if ([string](Get-ObjectProperty -InputObject $item -Name "type" -Default "") -eq "text") {
      $firstText = [string](Get-ObjectProperty -InputObject $item -Name "text" -Default "")
      break
    }
  }

  $data = $null
  if (-not [string]::IsNullOrEmpty($firstText)) {
    $trimmed = $firstText.TrimStart()
    if ($trimmed.StartsWith("{") -or $trimmed.StartsWith("[")) {
      try {
        $data = $firstText | ConvertFrom-Json
      } catch {
        $out.ParseErr = $_.Exception.Message
      }
    }
  }

  $dataOk = Get-ObjectProperty -InputObject $data -Name "ok"
  $out.ExitCode = if ($isError -or ($null -ne $dataOk -and -not [bool]$dataOk)) { 1 } else { 0 }
  $out.StdOut = if ($null -ne $firstText) { $firstText } else { "" }
  $out.Doc = [PSCustomObject]@{
    isError = $isError
    data    = $data
    text    = $(if ($null -ne $firstText) { $firstText } else { "" })
  }
  return [PSCustomObject]$out
}

function Stop-McpStdioClient {
  param([object]$Client)
  if ($null -eq $Client) {
    return
  }
  try {
    try { $Client.Writer.Close() } catch {}
    if (-not $Client.Process.WaitForExit(5000)) {
      Stop-ProcessTree -ProcessId $Client.Process.Id
      try { $Client.Process.Kill() } catch {}
      [void]$Client.Process.WaitForExit(3000)
    }
  } catch {
    # Best effort cleanup only.
  } finally {
    $Client.Process.Dispose()
  }
}

# Last 400 characters of the child's standard error, for failure details.
function Get-McpStdioStderrTail {
  param([object]$Client)
  if ($null -eq $Client) {
    return ""
  }
  $text = ""
  try {
    if ($Client.StderrTask.Wait(1000)) {
      $text = $Client.StderrTask.Result.Trim()
    }
  } catch {}
  if ($text.Length -gt 400) {
    $text = $text.Substring($text.Length - 400)
  }
  return $text
}

function Test-CrashLikeFailure {
  param([string]$Message)
  if ([string]::IsNullOrEmpty($Message)) {
    return $false
  }
  return ($Message -match '(?i)(crash|sandbox|target closed|browser has been closed|SIGTRAP|0xC0000005|STATUS_ACCESS_VIOLATION|page closed)')
}

function New-StepRecord {
  param(
    [int]$Index,
    [string]$Id,
    [string]$Name,
    [string]$Status,
    [int]$ElapsedMs,
    [string]$Detail,
    [string]$Hint = ""
  )
  return [PSCustomObject]@{
    index     = $Index
    id        = $Id
    name      = $Name
    status    = $Status
    elapsedMs = $ElapsedMs
    detail    = $Detail
    hint      = $Hint
  }
}

# -----------------------------------------------------------------------------
# Main Execution
# -----------------------------------------------------------------------------

$startedUtc = (Get-Date).ToUniversalTime()
$stamp = $startedUtc.ToString("yyyyMMdd-HHmmssZ")
$randHex = [System.Guid]::NewGuid().ToString("N").Substring(0, 8)
$tempRoot = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "browxai-win-qa-$PID-$randHex")
$smokeWorkspace = [System.IO.Path]::Combine($tempRoot, "workspace")

# Step 3 uses a name that is not a hardened daemon pipe name on purpose: the refusal is
# the expected outcome, and no pipe is ever created.
$servePipePath = "\\.\pipe\browxai-qa-$PID-$randHex"
$serveRefusalMessage = "browxai: refusing to listen on Windows named pipe without hardened private DACL listener."
$serveRefusalExitCode = 2

$redactionCtx = Build-RedactionContext
$steps = @()
$stdioClient = $null
$browserSessionOpen = $false
$smokeSessionId = "win-qa-smoke"
$browxaiTarget = $null
$doctorParsed = $null
$doctorChromeOk = $null
$doctorChromiumOk = $null
$envMeta = [ordered]@{
  timestampUtc = $startedUtc.ToString("o")
  osBuild      = ""
  psVersion    = $PSVersionTable.PSVersion.ToString()
  psEdition    = [string](Get-ObjectProperty -InputObject $PSVersionTable -Name "PSEdition" -Default "Desktop")
  nodeVersion  = ""
  browxaiVer   = ""
  shimPath     = ""
  shimKind     = ""
  headless     = (-not $Headed.IsPresent)
  channelArg   = $Channel
}

$isWindowsHost = ($env:OS -eq "Windows_NT") -or ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)

try {
  [void](New-Item -ItemType Directory -Path $smokeWorkspace -Force)

  # ---------------------------------------------------------------------------
  # Step 1: Environment, Node >= 22, and `browxai --version`
  # ---------------------------------------------------------------------------
  $sw1 = [System.Diagnostics.Stopwatch]::StartNew()
  $osInfo = Get-WindowsOsInfo
  $envMeta.osBuild = $osInfo.BuildLabel

  $step1Ok = $true
  $step1Issues = @()

  if (-not $isWindowsHost) {
    $step1Ok = $false
    $step1Issues += "Host OS is not Windows ($($osInfo.VersionString))."
  }

  $nodeCmd = Get-Command "node" -ErrorAction SilentlyContinue | Select-Object -First 1
  $nodeExe = ""
  if ($null -eq $nodeCmd -or [string]::IsNullOrEmpty($nodeCmd.Source)) {
    $step1Ok = $false
    $step1Issues += "node not found on PATH (Node >= 22 is required)."
  } else {
    $nodeExe = $nodeCmd.Source
    $nodeRes = Invoke-CapturedProcess -FilePath $nodeExe -Arguments @("--version") -TimeoutSeconds 15
    $nodeVerText = $nodeRes.StdOut.Trim()
    $envMeta.nodeVersion = $nodeVerText
    if ($nodeRes.ExitCode -eq 0 -and $nodeVerText -match '^v(\d+)\.') {
      $major = [int]$Matches[1]
      if ($major -lt 22) {
        $step1Ok = $false
        $step1Issues += "Node $nodeVerText is below required v22."
      }
    } else {
      $step1Ok = $false
      $step1Issues += "node --version failed (exit $($nodeRes.ExitCode)): $nodeVerText"
    }
  }

  $browxaiTarget = Resolve-BrowxaiTarget -ExplicitPath $BrowxaiPath -NodeExe $nodeExe
  $envMeta.shimPath = $browxaiTarget.ShimPath
  $envMeta.shimKind = $browxaiTarget.Kind

  if (-not $browxaiTarget.Found) {
    $step1Ok = $false
    $step1Issues += $browxaiTarget.Error
  } else {
    $verRes = Invoke-Browxai -Target $browxaiTarget -Arguments @("--version") -TimeoutSeconds 30
    $verText = $verRes.StdOut.Trim()
    $envMeta.browxaiVer = $verText
    if ($verRes.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($verText)) {
      $step1Ok = $false
      $errBit = $verRes.StdErr.Trim()
      $step1Issues += "browxai --version failed (exit $($verRes.ExitCode)): $errBit"
    }
  }

  $sw1.Stop()
  if ($step1Ok) {
    $steps += New-StepRecord -Index 1 -Id "env-and-version" -Name "Environment and CLI version" `
      -Status "PASS" -ElapsedMs ([int]$sw1.ElapsedMilliseconds) `
      -Detail ("OS=$($envMeta.osBuild); PS=$($envMeta.psVersion) ($($envMeta.psEdition)); Node=$($envMeta.nodeVersion); browxai=$($envMeta.browxaiVer); shim=$($envMeta.shimKind)")
  } else {
    $steps += New-StepRecord -Index 1 -Id "env-and-version" -Name "Environment and CLI version" `
      -Status "FAIL" -ElapsedMs ([int]$sw1.ElapsedMilliseconds) `
      -Detail ($step1Issues -join " ") `
      -Hint "Install Node 22+ and ensure 'browxai' is on PATH (or pass -BrowxaiPath to dist\cli.js)."
  }

  # ---------------------------------------------------------------------------
  # Step 2: `browxai doctor --json`
  # ---------------------------------------------------------------------------
  $sw2 = [System.Diagnostics.Stopwatch]::StartNew()
  if ($null -eq $browxaiTarget -or -not $browxaiTarget.Found) {
    $sw2.Stop()
    $steps += New-StepRecord -Index 2 -Id "doctor-json" -Name "browxai doctor --json" `
      -Status "SKIP" -ElapsedMs ([int]$sw2.ElapsedMilliseconds) `
      -Detail "Skipped because browxai CLI was not resolved in Step 1."
  } else {
    $doctorEnv = @{
      BROWX_WORKSPACE = $smokeWorkspace
    }
    $docRes = Invoke-Browxai -Target $browxaiTarget -Arguments @("doctor", "--json") -EnvOverrides $doctorEnv -TimeoutSeconds $CommandTimeoutSeconds
    $sw2.Stop()

    $parseFailed = $false
    $parseErrMsg = ""
    try {
      $doctorParsed = $docRes.StdOut | ConvertFrom-Json
    } catch {
      $parseFailed = $true
      $parseErrMsg = $_.Exception.Message
    }

    if ($parseFailed -or $null -eq $doctorParsed) {
      $steps += New-StepRecord -Index 2 -Id "doctor-json" -Name "browxai doctor --json" `
        -Status "FAIL" -ElapsedMs ([int]$sw2.ElapsedMilliseconds) `
        -Detail "JSON parse failed (exit $($docRes.ExitCode)): $parseErrMsg" `
        -Hint "Run 'browxai doctor --json' directly to inspect malformed output."
    } else {
      $checksArr = @(Get-ObjectProperty -InputObject $doctorParsed -Name "checks" -Default @())
      $docOk = [bool](Get-ObjectProperty -InputObject $doctorParsed -Name "ok" -Default $false)
      $failedNames = @()
      $warnNames = @()

      foreach ($chk in $checksArr) {
        $cName = [string](Get-ObjectProperty -InputObject $chk -Name "name" -Default "")
        $cOk = [bool](Get-ObjectProperty -InputObject $chk -Name "ok" -Default $false)
        $cWarn = [bool](Get-ObjectProperty -InputObject $chk -Name "warn" -Default $false)
        if ($cName -eq "chrome") { $doctorChromeOk = $cOk }
        if ($cName -eq "chromium") { $doctorChromiumOk = $cOk }
        if (-not $cOk) { $failedNames += $cName }
        if ($cWarn) { $warnNames += $cName }
      }

      if ($docOk -and $docRes.ExitCode -eq 0) {
        $warnNote = ""
        if (@($warnNames).Count -gt 0) {
          $warnNote = "; warnings: $($warnNames -join ', ')"
        }
        $steps += New-StepRecord -Index 2 -Id "doctor-json" -Name "browxai doctor --json" `
          -Status "PASS" -ElapsedMs ([int]$sw2.ElapsedMilliseconds) `
          -Detail ("Valid JSON; $(@($checksArr).Count) checks ok$warnNote")
      } else {
        $failList = if (@($failedNames).Count -gt 0) { $failedNames -join ", " } else { "exit $($docRes.ExitCode)" }
        $steps += New-StepRecord -Index 2 -Id "doctor-json" -Name "browxai doctor --json" `
          -Status "FAIL" -ElapsedMs ([int]$sw2.ElapsedMilliseconds) `
          -Detail ("Valid JSON, but doctor reported failure(s): $failList") `
          -Hint "Inspect the redacted doctor.checks array in the JSON report for exact fix steps."
      }
    }
  }

  # ---------------------------------------------------------------------------
  # Step 3: `browxai serve` refuses a Windows named pipe
  #
  # Windows serve is unavailable until a signed helper pin exists, and the name used here
  # is not a hardened daemon pipe name, so serve must exit before it listens on anything.
  # The refusal is the pass condition: exit code 2 and the refusal line on stderr.
  # ---------------------------------------------------------------------------
  $sw3 = [System.Diagnostics.Stopwatch]::StartNew()

  if (-not $isWindowsHost -or $null -eq $browxaiTarget -or -not $browxaiTarget.Found) {
    $sw3.Stop()
    $steps += New-StepRecord -Index 3 -Id "serve-pipe-refusal" -Name "serve refuses a Windows named pipe" `
      -Status "SKIP" -ElapsedMs ([int]$sw3.ElapsedMilliseconds) `
      -Detail "Skipped because Windows host or browxai CLI prerequisite failed."
  } else {
    $serveRes = Invoke-Browxai -Target $browxaiTarget -Arguments @("serve", "--socket", $servePipePath) `
      -EnvOverrides @{
        BROWX_WORKSPACE  = $smokeWorkspace
        BROWX_HEADLESS   = "1"
        BROWX_ATTACH_CDP = $null
      } -TimeoutSeconds 30
    $sw3.Stop()

    $serveErrText = $serveRes.StdErr.Trim()
    $serveErrLines = @($serveErrText -split "\r?\n" | ForEach-Object { $_.Trim() })
    $refusalPrinted = ($serveErrLines -contains $serveRefusalMessage)
    $serveHint = "The refusal is the shipped behavior (RFC 0028 section 5.2). Any other outcome means serve changed or this build predates the hardened pipe listener."

    if ($serveRes.TimedOut) {
      $steps += New-StepRecord -Index 3 -Id "serve-pipe-refusal" -Name "serve refuses a Windows named pipe" `
        -Status "FAIL" -ElapsedMs ([int]$sw3.ElapsedMilliseconds) `
        -Detail "serve did not exit within 30 seconds, so it may have started listening on $servePipePath. The process tree was stopped." `
        -Hint $serveHint
    } elseif ($serveRes.ExitCode -eq $serveRefusalExitCode -and $refusalPrinted) {
      $steps += New-StepRecord -Index 3 -Id "serve-pipe-refusal" -Name "serve refuses a Windows named pipe" `
        -Status "PASS" -ElapsedMs ([int]$sw3.ElapsedMilliseconds) `
        -Detail "serve --socket $servePipePath exited $serveRefusalExitCode with the hardened-listener refusal on stderr."
    } else {
      if ($serveErrText.Length -gt 400) {
        $serveErrText = $serveErrText.Substring(0, 400)
      }
      $steps += New-StepRecord -Index 3 -Id "serve-pipe-refusal" -Name "serve refuses a Windows named pipe" `
        -Status "FAIL" -ElapsedMs ([int]$sw3.ElapsedMilliseconds) `
        -Detail "Expected exit $serveRefusalExitCode and the refusal line on stderr. Got exit $($serveRes.ExitCode); refusal line present: $refusalPrinted; stderr: $serveErrText" `
        -Hint $serveHint
    }
  }

  # ---------------------------------------------------------------------------
  # Step 4: Real browser session smoke over stdio
  # (open, navigate, snapshot, verify_text, close)
  #
  # Runs `browxai --stdio` as a child and speaks MCP JSON-RPC to it. It needs no daemon,
  # so it does not depend on Step 3.
  # ---------------------------------------------------------------------------
  $sw4 = [System.Diagnostics.Stopwatch]::StartNew()
  if (-not $isWindowsHost -or $null -eq $browxaiTarget -or -not $browxaiTarget.Found) {
    $sw4.Stop()
    $steps += New-StepRecord -Index 4 -Id "browser-session-smoke" -Name "Real browser session smoke" `
      -Status "SKIP" -ElapsedMs ([int]$sw4.ElapsedMilliseconds) `
      -Detail "Skipped because Windows host or browxai CLI prerequisite failed."
  } else {
    $chosenChannel = $Channel
    $autoFallbackUsed = $false
    if ([string]::IsNullOrEmpty($chosenChannel) -and [string]::IsNullOrEmpty($env:BROWX_CHANNEL)) {
      if ($doctorChromeOk -eq $false -and $doctorChromiumOk -eq $true) {
        $chosenChannel = "chromium"
        $autoFallbackUsed = $true
      }
    }

    $step4Fail = ""
    $step4Hint = ""
    $openedChannelLabel = if (-not [string]::IsNullOrEmpty($chosenChannel)) { $chosenChannel } else { "default (installed Chrome)" }

    try {
      # Isolate the child environment: an empty workspace, headless unless -Headed, and no
      # attach, origin or engine settings from the caller's shell.
      $stdioEnv = @{
        BROWX_WORKSPACE       = $smokeWorkspace
        BROWX_HEADLESS        = $(if ($Headed.IsPresent) { "0" } else { "1" })
        BROWX_ATTACH_CDP      = $null
        BROWX_ALLOWED_ORIGINS = $null
        BROWX_BLOCKED_ORIGINS = $null
        BROWX_ENGINE          = "chromium"
      }
      $stdioClient = Start-McpStdioClient -Target $browxaiTarget -EnvOverrides $stdioEnv
      $handshakeFail = Initialize-McpStdioClient -Client $stdioClient -TimeoutSeconds 60

      if (-not [string]::IsNullOrEmpty($handshakeFail)) {
        $step4Fail = "MCP handshake over stdio failed: $handshakeFail"
        $stderrTail = Get-McpStdioStderrTail -Client $stdioClient
        if (-not [string]::IsNullOrEmpty($stderrTail)) {
          $step4Fail = "$step4Fail Server stderr: $stderrTail"
        }
        $step4Hint = "Run 'browxai --version' and 'browxai doctor' to confirm the server starts, then rerun."
      } else {
        $openArgs = @{
          session = $smokeSessionId
          mode    = "incognito"
        }
        if (-not [string]::IsNullOrEmpty($chosenChannel)) {
          $openArgs["channel"] = $chosenChannel
        }

        $openCall = Invoke-McpStdioTool -Client $stdioClient -ToolName "open_session" `
          -ToolArgs $openArgs -TimeoutSeconds $CommandTimeoutSeconds

        $openData = if ($null -ne $openCall.Doc) { Get-ObjectProperty -InputObject $openCall.Doc -Name "data" } else { $null }
        $openCode = [string](Get-ObjectProperty -InputObject $openData -Name "code" -Default "")

        # Mirror `browxai init` smoke behavior: if installed Chrome is absent and no explicit
        # channel was forced, retry once with bundled Chromium.
        if ($openCall.ExitCode -ne 0 -and $openCode -eq "chrome-not-installed" -and [string]::IsNullOrEmpty($Channel)) {
          $openArgs["channel"] = "chromium"
          $openedChannelLabel = "chromium (fallback)"
          $autoFallbackUsed = $true
          $openCall = Invoke-McpStdioTool -Client $stdioClient -ToolName "open_session" `
            -ToolArgs $openArgs -TimeoutSeconds $CommandTimeoutSeconds
          $openData = if ($null -ne $openCall.Doc) { Get-ObjectProperty -InputObject $openCall.Doc -Name "data" } else { $null }
        }

        $openOk = ($openCall.ExitCode -eq 0 -and $null -ne $openData -and [bool](Get-ObjectProperty -InputObject $openData -Name "ok" -Default $false))
        if (-not $openOk) {
          $errMsg = [string](Get-ObjectProperty -InputObject $openData -Name "error" -Default "")
          if ([string]::IsNullOrEmpty($errMsg)) { $errMsg = $openCall.StdErr.Trim() }
          $step4Fail = "open_session failed (exit $($openCall.ExitCode)): $errMsg"
          if (Test-CrashLikeFailure -Message $step4Fail) {
            $step4Hint = "Chromium launch or page crashed. Retry with BROWX_CHROMIUM_SANDBOX=off to test whether Windows Chromium OS sandboxing is blocking the launch (default is BROWX_CHROMIUM_SANDBOX=auto)."
          } elseif ($openCode -eq "chrome-not-installed") {
            $step4Hint = "Install Google Chrome or run 'npx playwright-core install chromium' and pass -Channel chromium."
          } else {
            $step4Hint = "Run 'browxai doctor' and check BROWX_CHROMIUM_SANDBOX (auto, on, or off) if Chromium fails to start."
          }
        } else {
          $browserSessionOpen = $true

          # Navigate to a self-contained data: URL (offline, zero Windows Firewall prompt).
          $dataUrl = "data:text/html;charset=utf-8,%3C!doctype%20html%3E%3Chtml%3E%3Chead%3E%3Ctitle%3Ebrowxai-windows-qa%3C%2Ftitle%3E%3C%2Fhead%3E%3Cbody%3E%3Ch1%20id%3D%22qa-heading%22%3Ebrowxai%20windows%20qa%20ok%3C%2Fh1%3E%3Cp%20data-testid%3D%22qa-marker%22%3Esmoke-verified%3C%2Fp%3E%3C%2Fbody%3E%3C%2Fhtml%3E"
          $navCall = Invoke-McpStdioTool -Client $stdioClient -ToolName "navigate" `
            -ToolArgs @{ session = $smokeSessionId; url = $dataUrl } `
            -TimeoutSeconds $CommandTimeoutSeconds

          $navData = if ($null -ne $navCall.Doc) { Get-ObjectProperty -InputObject $navCall.Doc -Name "data" } else { $null }
          $navOk = ($navCall.ExitCode -eq 0 -and $null -ne $navData -and [bool](Get-ObjectProperty -InputObject $navData -Name "ok" -Default $false))
          if (-not $navOk) {
            $errMsg = [string](Get-ObjectProperty -InputObject $navData -Name "error" -Default "")
            if ([string]::IsNullOrEmpty($errMsg)) { $errMsg = $navCall.StdErr.Trim() }
            $step4Fail = "navigate failed (exit $($navCall.ExitCode)): $errMsg"
          }

          if ([string]::IsNullOrEmpty($step4Fail)) {
            $snapCall = Invoke-McpStdioTool -Client $stdioClient -ToolName "snapshot" `
              -ToolArgs @{ session = $smokeSessionId } `
              -TimeoutSeconds $CommandTimeoutSeconds

            $snapText = if ($null -ne $snapCall.Doc) { [string](Get-ObjectProperty -InputObject $snapCall.Doc -Name "text" -Default "") } else { "" }
            $snapIsErr = if ($null -ne $snapCall.Doc) { [bool](Get-ObjectProperty -InputObject $snapCall.Doc -Name "isError" -Default $true) } else { $true }
            if ($snapCall.ExitCode -ne 0 -or $snapIsErr -or [string]::IsNullOrWhiteSpace($snapText) -or $snapText -notmatch 'browxai windows qa ok') {
              $step4Fail = "snapshot failed or missed expected heading text (exit $($snapCall.ExitCode))."
            }
          }

          if ([string]::IsNullOrEmpty($step4Fail)) {
            $verifyCall = Invoke-McpStdioTool -Client $stdioClient -ToolName "verify_text" `
              -ToolArgs @{
                session  = $smokeSessionId
                selector = "#qa-heading"
                text     = "browxai windows qa ok"
                exact    = $true
              } `
              -TimeoutSeconds $CommandTimeoutSeconds

            $verifyData = if ($null -ne $verifyCall.Doc) { Get-ObjectProperty -InputObject $verifyCall.Doc -Name "data" } else { $null }
            $verifyOk = ($verifyCall.ExitCode -eq 0 -and $null -ne $verifyData -and [bool](Get-ObjectProperty -InputObject $verifyData -Name "ok" -Default $false))
            if (-not $verifyOk) {
              $step4Fail = "verify_text failed on #qa-heading (exit $($verifyCall.ExitCode))."
            }
          }

          if (-not [string]::IsNullOrEmpty($step4Fail) -and (Test-CrashLikeFailure -Message $step4Fail)) {
            $step4Hint = "Page or browser crashed during smoke. Try rerunning with BROWX_CHROMIUM_SANDBOX=off to isolate Windows Chromium sandbox issues."
          }
        }
      }
    } catch {
      $step4Fail = "stdio client failed: $($_.Exception.Message)"
    } finally {
      if ($browserSessionOpen) {
        try {
          $closeCall = Invoke-McpStdioTool -Client $stdioClient -ToolName "close_session" `
            -ToolArgs @{ session = $smokeSessionId } `
            -TimeoutSeconds 30
          $closeData = if ($null -ne $closeCall.Doc) { Get-ObjectProperty -InputObject $closeCall.Doc -Name "data" } else { $null }
          $closeOk = ($closeCall.ExitCode -eq 0 -and $null -ne $closeData -and [bool](Get-ObjectProperty -InputObject $closeData -Name "ok" -Default $false))
          if ([string]::IsNullOrEmpty($step4Fail) -and -not $closeOk) {
            $step4Fail = "close_session failed (exit $($closeCall.ExitCode))."
          }
        } catch {
          if ([string]::IsNullOrEmpty($step4Fail)) {
            $step4Fail = "close_session failed: $($_.Exception.Message)"
          }
        }
        $browserSessionOpen = $false
      }
      Stop-McpStdioClient -Client $stdioClient
      $stdioClient = $null
    }

    $sw4.Stop()
    if ([string]::IsNullOrEmpty($step4Fail)) {
      $fallbackNote = if ($autoFallbackUsed) { " (auto-selected bundled chromium)" } else { "" }
      $steps += New-StepRecord -Index 4 -Id "browser-session-smoke" -Name "Real browser session smoke" `
        -Status "PASS" -ElapsedMs ([int]$sw4.ElapsedMilliseconds) `
        -Detail ("over stdio: open_session ($openedChannelLabel$fallbackNote), navigate (data: URL), snapshot, verify_text, close_session all ok")
    } else {
      if ([string]::IsNullOrEmpty($step4Hint)) {
        $step4Hint = "If Chromium crashed or exited unexpectedly on Windows, retry with BROWX_CHROMIUM_SANDBOX=off and compare results."
      }
      $steps += New-StepRecord -Index 4 -Id "browser-session-smoke" -Name "Real browser session smoke" `
        -Status "FAIL" -ElapsedMs ([int]$sw4.ElapsedMilliseconds) `
        -Detail $step4Fail -Hint $step4Hint
    }
  }

  # ---------------------------------------------------------------------------
  # Step 5: Clipboard write smoke (`clip.exe`, opt-in via -TestClipboard)
  # ---------------------------------------------------------------------------
  $sw5 = [System.Diagnostics.Stopwatch]::StartNew()
  $clipCmd = Get-Command "clip.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $TestClipboard.IsPresent) {
    $sw5.Stop()
    $clipPresence = if ($null -ne $clipCmd) { "clip.exe found" } else { "clip.exe not found on PATH" }
    $steps += New-StepRecord -Index 5 -Id "clipboard-write-smoke" -Name "Clipboard write smoke" `
      -Status "SKIP" -ElapsedMs ([int]$sw5.ElapsedMilliseconds) `
      -Detail ("$clipPresence; skipped live write so user clipboard is left untouched (pass -TestClipboard to run).")
  } elseif (-not $isWindowsHost -or $null -eq $clipCmd) {
    $sw5.Stop()
    $steps += New-StepRecord -Index 5 -Id "clipboard-write-smoke" -Name "Clipboard write smoke" `
      -Status "FAIL" -ElapsedMs ([int]$sw5.ElapsedMilliseconds) `
      -Detail "clip.exe not available on PATH." `
      -Hint "Windows browxai clipboard sync invokes System32\clip.exe via stdin."
  } else {
    # Never read prior clipboard content. Write a unique marker via clip.exe stdin
    # (matching src/page/clipboard.ts) and confirm only that our marker matches.
    $marker = "browxai-win-qa-clip-$PID-$randHex"
    $clipRes = Invoke-CapturedProcess -FilePath $clipCmd.Source -Arguments @() -StdinText $marker -TimeoutSeconds 15
    $matched = $false
    $readErr = ""
    if ($clipRes.ExitCode -eq 0) {
      try {
        $got = Get-Clipboard -Raw -ErrorAction Stop
        if ($null -ne $got -and $got.Trim() -eq $marker) {
          $matched = $true
        }
      } catch {
        $readErr = $_.Exception.Message
      }
    }
    $sw5.Stop()
    if ($clipRes.ExitCode -eq 0 -and $matched) {
      $steps += New-StepRecord -Index 5 -Id "clipboard-write-smoke" -Name "Clipboard write smoke" `
        -Status "PASS" -ElapsedMs ([int]$sw5.ElapsedMilliseconds) `
        -Detail "clip.exe stdin write exited 0 and unique marker round-tripped cleanly (prior clipboard never read)."
    } else {
      $reason = if ($clipRes.ExitCode -ne 0) {
        "clip.exe exited $($clipRes.ExitCode)."
      } elseif (-not [string]::IsNullOrEmpty($readErr)) {
        "clip.exe exited 0, but Get-Clipboard check failed: $readErr"
      } else {
        "clip.exe exited 0, but clipboard did not match the unique marker (raw clipboard text omitted)."
      }
      $steps += New-StepRecord -Index 5 -Id "clipboard-write-smoke" -Name "Clipboard write smoke" `
        -Status "FAIL" -ElapsedMs ([int]$sw5.ElapsedMilliseconds) `
        -Detail $reason `
        -Hint "Run inside an interactive desktop session where the Windows clipboard is accessible."
    }
  }

  # ---------------------------------------------------------------------------
  # Step 6: Optional isolated `browxai init` in a temp dir containing spaces
  # ---------------------------------------------------------------------------
  $sw6 = [System.Diagnostics.Stopwatch]::StartNew()
  if (-not $CheckInit.IsPresent) {
    $sw6.Stop()
    $steps += New-StepRecord -Index 6 -Id "init-spaces-check" -Name "Isolated browxai init (spaces)" `
      -Status "SKIP" -ElapsedMs ([int]$sw6.ElapsedMilliseconds) `
      -Detail "Optional check not requested (pass -CheckInit to verify .mcp.json path quoting in a spaced temp dir)."
  } elseif ($null -eq $browxaiTarget -or -not $browxaiTarget.Found) {
    $sw6.Stop()
    $steps += New-StepRecord -Index 6 -Id "init-spaces-check" -Name "Isolated browxai init (spaces)" `
      -Status "SKIP" -ElapsedMs ([int]$sw6.ElapsedMilliseconds) `
      -Detail "Skipped because browxai CLI was not resolved in Step 1."
  } else {
    $initDir = [System.IO.Path]::Combine($tempRoot, "qa workspace dir")
    [void](New-Item -ItemType Directory -Path $initDir -Force)
    $initRes = Invoke-Browxai -Target $browxaiTarget -Arguments @(
      "init", $initDir, "--no-write-user-config", "--no-smoke"
    ) -TimeoutSeconds 60

    $mcpJsonPath = [System.IO.Path]::Combine($initDir, ".mcp.json")
    $expectedWs = [System.IO.Path]::Combine($initDir, ".browxai")
    $initIssues = @()

    if ($initRes.ExitCode -ne 0) {
      $initIssues += "browxai init exited $($initRes.ExitCode): $($initRes.StdErr.Trim())"
    }
    if (-not (Test-Path -LiteralPath $expectedWs)) {
      $initIssues += ".browxai directory was not created."
    }
    if (-not (Test-Path -LiteralPath $mcpJsonPath)) {
      $initIssues += ".mcp.json was not written."
    } else {
      try {
        $mcpRaw = [System.IO.File]::ReadAllText($mcpJsonPath, [System.Text.Encoding]::UTF8)
        $mcpObj = $mcpRaw | ConvertFrom-Json
        $servers = Get-ObjectProperty -InputObject $mcpObj -Name "mcpServers"
        $primary = Get-ObjectProperty -InputObject $servers -Name "browxai"
        $attached = Get-ObjectProperty -InputObject $servers -Name "browxai-attached"
        $primaryEnv = Get-ObjectProperty -InputObject $primary -Name "env"
        $attachedEnv = Get-ObjectProperty -InputObject $attached -Name "env"
        $primaryWs = [string](Get-ObjectProperty -InputObject $primaryEnv -Name "BROWX_WORKSPACE" -Default "")
        $attachedWs = [string](Get-ObjectProperty -InputObject $attachedEnv -Name "BROWX_WORKSPACE" -Default "")
        $cmdName = [string](Get-ObjectProperty -InputObject $primary -Name "command" -Default "")

        if ([string]::IsNullOrWhiteSpace($cmdName)) {
          $initIssues += "mcpServers.browxai.command is empty."
        }
        if ($primaryWs -ne $expectedWs) {
          $initIssues += "mcpServers.browxai.env.BROWX_WORKSPACE did not preserve the spaced path."
        }
        if ($attachedWs -ne $expectedWs) {
          $initIssues += "mcpServers.browxai-attached.env.BROWX_WORKSPACE did not preserve the spaced path."
        }
      } catch {
        $initIssues += ".mcp.json parse error: $($_.Exception.Message)"
      }
    }

    if ($initRes.StdOut -notmatch "BROWX_WORKSPACE='[^']*qa workspace dir") {
      $initIssues += "stdout did not quote BROWX_WORKSPACE path containing spaces."
    }

    $sw6.Stop()
    if (@($initIssues).Count -eq 0) {
      $steps += New-StepRecord -Index 6 -Id "init-spaces-check" -Name "Isolated browxai init (spaces)" `
        -Status "PASS" -ElapsedMs ([int]$sw6.ElapsedMilliseconds) `
        -Detail "Created .browxai and .mcp.json in spaced temp dir; preserved spaced BROWX_WORKSPACE in JSON and quoted shell snippet; user client configs untouched."
    } else {
      $steps += New-StepRecord -Index 6 -Id "init-spaces-check" -Name "Isolated browxai init (spaces)" `
        -Status "FAIL" -ElapsedMs ([int]$sw6.ElapsedMilliseconds) `
        -Detail ($initIssues -join " ")
    }
  }
} finally {
  # Step 4 stops its own stdio server in its `finally`. This covers an exit before that ran.
  if ($null -ne $stdioClient) {
    Stop-McpStdioClient -Client $stdioClient
    $stdioClient = $null
  }

  # Remove temp directory with retries for brief Windows handle release delays.
  if (Test-Path -LiteralPath $tempRoot) {
    for ($attempt = 0; $attempt -lt 5; $attempt++) {
      try {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction Stop
        break
      } catch {
        Start-Sleep -Milliseconds 250
      }
    }
  }
}

# -----------------------------------------------------------------------------
# Build Redacted Reports (JSON + Markdown) and Print ASCII Summary Table
# -----------------------------------------------------------------------------

$passCount = @($steps | Where-Object { $_.status -eq "PASS" }).Count
$failCount = @($steps | Where-Object { $_.status -eq "FAIL" }).Count
$skipCount = @($steps | Where-Object { $_.status -eq "SKIP" }).Count
$overallStatus = if ($failCount -eq 0) { "PASS" } else { "FAIL" }

$reportDir = $OutDir
if ([string]::IsNullOrWhiteSpace($reportDir)) {
  $reportDir = (Get-Location).Path
} elseif (-not (Test-Path -LiteralPath $reportDir)) {
  [void](New-Item -ItemType Directory -Path $reportDir -Force)
}

$jsonReportPath = [System.IO.Path]::Combine($reportDir, "browxai-windows-qa-report-$stamp.json")
$mdReportPath = [System.IO.Path]::Combine($reportDir, "browxai-windows-qa-report-$stamp.md")

$rawReportObj = [ordered]@{
  schemaVersion = 1
  overall       = $overallStatus
  counts        = [ordered]@{
    pass = $passCount
    fail = $failCount
    skip = $skipCount
  }
  environment   = $envMeta
  steps         = $steps
  doctor        = $doctorParsed
}

$redactedReportObj = Redact-Object -InputObject $rawReportObj -Context $redactionCtx
$jsonOut = ($redactedReportObj | ConvertTo-Json -Depth 12)
$jsonOut = Redact-Text -Text $jsonOut -Context $redactionCtx
Write-Utf8NoBomFile -Path $jsonReportPath -Content ($jsonOut + "`n")

$mdLines = @()
$mdLines += "# browxai Windows QA Smoke Report"
$mdLines += ""
$mdLines += "- Timestamp (UTC): $($redactedReportObj.environment.timestampUtc)"
$mdLines += "- Overall: **$overallStatus** ($passCount passed, $failCount failed, $skipCount skipped)"
$mdLines += "- OS Build: $($redactedReportObj.environment.osBuild)"
$mdLines += "- PowerShell: $($redactedReportObj.environment.psVersion) ($($redactedReportObj.environment.psEdition))"
$mdLines += "- Node: $($redactedReportObj.environment.nodeVersion)"
$mdLines += "- browxai: $($redactedReportObj.environment.browxaiVer) ($($redactedReportObj.environment.shimKind))"
$mdLines += "- Shim Path (redacted): ``$($redactedReportObj.environment.shimPath)``"
$mdLines += "- Redaction: ``%USERPROFILE%``, ``%APPDATA%``, ``%LOCALAPPDATA%``, ``%USERNAME%``, and ``BROWX_*TOKEN*`` values scrubbed."
$mdLines += ""
$mdLines += "## Step Results"
$mdLines += ""
$mdLines += "| # | Step | Status | Elapsed (ms) | Detail |"
$mdLines += "| - | ---- | ------ | ------------ | ------ |"

foreach ($s in @($redactedReportObj.steps)) {
  $safeDetail = ([string]$s.detail) -replace '\|', '\|' -replace '\r?\n', ' '
  $mdLines += "| $($s.index) | $($s.name) | $($s.status) | $($s.elapsedMs) | $safeDetail |"
}

$hints = @($redactedReportObj.steps | Where-Object { -not [string]::IsNullOrWhiteSpace($_.hint) })
if ($hints.Count -gt 0) {
  $mdLines += ""
  $mdLines += "## Hints"
  $mdLines += ""
  foreach ($h in $hints) {
    $mdLines += "- Step $($h.index) ($($h.name)): $($h.hint)"
  }
}

$mdOut = ($mdLines -join "`n") + "`n"
$mdOut = Redact-Text -Text $mdOut -Context $redactionCtx
Write-Utf8NoBomFile -Path $mdReportPath -Content $mdOut

# Print clean ASCII summary table to stdout
$lineSep = "=" * 78
$rowSep = "-" * 78
Write-Output ""
Write-Output $lineSep
Write-Output "browxai Windows QA Smoke Summary"
Write-Output $lineSep
Write-Output ("{0,-40} {1,-8} {2,-10} {3}" -f "Step", "Status", "Elapsed", "Detail")
Write-Output $rowSep
foreach ($s in @($redactedReportObj.steps)) {
  $label = "$($s.index). $($s.name)"
  if ($label.Length -gt 39) {
    $label = $label.Substring(0, 39)
  }
  $elapsedStr = "$($s.elapsedMs) ms"
  $detailStr = ([string]$s.detail) -replace '\r?\n', ' '
  if ($detailStr.Length -gt 80) {
    $detailStr = $detailStr.Substring(0, 77) + "..."
  }
  Write-Output ("{0,-40} {1,-8} {2,-10} {3}" -f $label, $s.status, $elapsedStr, $detailStr)
}
Write-Output $rowSep
Write-Output "Overall: $overallStatus ($passCount passed, $failCount failed, $skipCount skipped)"
Write-Output "JSON report:     $(Redact-Text -Text $jsonReportPath -Context $redactionCtx)"
Write-Output "Markdown report: $(Redact-Text -Text $mdReportPath -Context $redactionCtx)"
Write-Output $lineSep

if ($failCount -gt 0) {
  exit 1
}
exit 0
