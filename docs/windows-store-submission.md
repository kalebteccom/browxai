# Windows Microsoft Store Submission Runbook

Operator runbook for building, verifying, and submitting the Browxai Windows
native app as a **Microsoft Store MSIX** package ([RFC 0028](rfcs/0028-windows-native-app.md),
decisions D5, D9, D10 and section 8).

## Security boundaries (non-negotiable)

- **Zero signing secrets in CI or git:** `.github/workflows/` and this repository
  hold zero certificates, zero `.pfx` or `.cer` files, zero thumbprints, zero
  Partner Center API tokens, and zero Store publisher credentials.
- **Placeholder identity in version control:** `packaging/windows/Package.appxmanifest.template`
  keeps `Name="Kalebtec.Browxai.Placeholder"`, `Publisher="CN=PlaceholderPublisher"`,
  and `Version="0.0.0.0"`. Never commit real Partner Center account credentials or
  private signing material.
- **Store signing vs. RFC 0027 helper signing:** We hold no Authenticode
  signing certificate for `Browxai.App.exe`. Microsoft re-signs the uploaded
  MSIX package (and `Browxai.App.exe`) during Store certification. By contrast,
  `browxai-desktop-helper.exe` is separately Authenticode-signed off-CI on an
  operator workstation per RFC 0027 (`scripts/windows/release-helper.ps1`) and
  pinned by SHA-256 before staging.
- **Zero WebView2 runtime, binaries, or API usage:** `Browxai.App` has zero
  WebView2 API/XAML usage, and its build output and MSIX payload contain zero
  WebView2 binaries (`WebView2Loader.dll`, `Microsoft.Web.WebView2.*.dll`) or
  manifest references (enforced by `scripts/windows/verify-msix-payload.mjs`).
  `Browxai.App.csproj` keeps a build-time-only NuGet suppression pin for
  `Microsoft.Web.WebView2` (`PrivateAssets="all"`,
  `ExcludeAssets="runtime;native;contentFiles;build;buildTransitive"`,
  `WebView2EnableCsWinRTProjection=false`, plus `StripTransitiveWebView2Outputs`)
  solely to prevent the unavoidable transitive WinMD metadata dependency of
  `Microsoft.WindowsAppSDK.WinUI` from leaking runtime/native assets into the
  packaged app.
- **Package-private AppData virtualization (no `unvirtualizedResources`):** The
  MSIX manifest does not request `rescap:unvirtualizedResources` and does not
  declare `desktop6:FileSystemWriteVirtualization`. Every process inside the MSIX
  package (`Browxai.App.exe`, `Resources\helpers\browxai-desktop-helper.exe`,
  bundled `Resources\node\node.exe`, and `Resources\bin\browxai.exe` via
  `AppExecutionAlias`) shares a consistent transparently-virtualized view of
  `%LOCALAPPDATA%` and `%APPDATA%` stored under the package `LocalCache`.
  Processes outside the package see the unpackaged AppData tree, so `browxai.exe`
  (`AppExecutionAlias`) is the supported CLI entry point for reaching a packaged
  daemon.

## Prerequisites (operator machine only)

1. A Windows 11 x64 operator workstation with:
   - `.NET 10` SDK matching `windows/global.json`
   - Windows 11 SDK 26100 (`MakeAppx.exe` and Windows App Certification Kit)
   - Rust toolchain matching `helpers/desktop/rust-toolchain.toml`
   - Node.js 22+ and `pnpm` 10.34.10 (matching `package.json` `packageManager`)
2. A Microsoft Partner Center account protected by phishing-resistant
   multi-factor authentication (no shared login), with the app name reserved once.
   Keep the Store-reserved `Identity Name`, `Publisher` (`CN=...`), and
   `PublisherDisplayName` fixed across all future releases so `StartupTask`,
   `%LOCALAPPDATA%\Browxai\`, and upgrades remain continuous.

## Versioning, startup default, and runtime dependencies

- **Store version rule:** `AppxManifest.xml` `Identity Version` must be 4-part
  numeric `X.Y.Z.0`, where every part is `0..65535` and the 4th part is strictly
  `0` for Microsoft Store submissions. `scripts/windows/build-msix-unsigned.ps1`
  derives `X.Y.Z` from `package.json`, stamps `X.Y.Z.0` into `AppxManifest.xml`,
  and passes matching `-p:Version`, `-p:AssemblyVersion`, `-p:FileVersion`, and
  `-p:InformationalVersion` properties to `dotnet build` for `Browxai.App.exe`.
- **`StartupTask` opt-in default:** `BrowxaiStartupTask` defaults to
  `Enabled="false"`. Browxai never enables auto-start silently on install; users
  opt in via the app UI or Windows Settings.
- **`.NET 10` and `WindowsAppSDK 1.8` runtime dependency status:**
  `windows/Browxai.App/Browxai.App.csproj` currently sets
  `<WindowsAppSDKSelfContained>false</WindowsAppSDKSelfContained>` and builds
  framework-dependent `.NET 10` (`net10.0-windows10.0.26100.0`).
  `packaging/windows/Package.appxmanifest.template` already declares the
  `<PackageDependency Name="Microsoft.WindowsAppRuntime.1.8" MinVersion="8000.616.304.0" ... />`
  entry for Windows App SDK 1.8. Before uploading to Partner Center, still
  resolve the `.NET 10` runtime dependency: either document/ship `.NET 10`
  runtime deployment, or switch to self-contained publishing alongside an
  updated `ALLOWED_ROOT_DLL_PATTERNS` allowlist in
  `scripts/windows/verify-msix-payload.mjs`. `build-msix-unsigned.ps1 -ReleaseMode`
  emits a warning if no `Microsoft.WindowsAppRuntime` `<PackageDependency>` is
  present in `AppxManifest.xml`.

## Step 1: Build from a verified release tag (primary path)

Never upload an unverified CI artifact. Microsoft signs whatever package the
operator uploads.

1. Check out the release tag locally on the operator machine:

   ```powershell
   git fetch origin --tags
   git checkout vX.Y.Z
   ```

2. Build the verified JavaScript bundle and CycloneDX SBOM:

   ```powershell
   pnpm install --frozen-lockfile --ignore-scripts
   pnpm build
   pnpm sbom
   ```

3. Run the Windows hardware TPM seal-store test suite before packaging (GitHub
   `windows-latest` runners have no hardware TPM):

   ```powershell
   Push-Location helpers\desktop
   cargo test --locked -p browxai-desktop-backend-windows --test windows_seal_store
   Pop-Location
   ```

4. Assemble the unsigned MSIX package into an output directory **outside** the
   repository tree, supplying `-ReleaseMode`, the Store-reserved identity values,
   and the required independently verified RFC 0027 Windows desktop helper binary
   and SHA-256 locally:

   ```powershell
   pwsh -NoProfile -File scripts\windows\build-msix-unsigned.ps1 `
     -OutDir C:\browxai-release\vX.Y.Z `
     -ReleaseMode `
     -PackageName "<STORE_RESERVED_IDENTITY_NAME>" `
     -Publisher "<STORE_RESERVED_PUBLISHER_CN>" `
     -PublisherDisplayName "<STORE_RESERVED_PUBLISHER_DISPLAY_NAME>" `
     -HelperPath C:\browxai-release\helpers\browxai-desktop-helper.exe `
     -HelperSha256 "<64_HEX_HELPER_SHA256>"
   ```

   You may supply `BROWXAI_WIN_DESKTOP_HELPER` and
   `BROWXAI_WIN_DESKTOP_HELPER_SHA256` instead of `-HelperPath` and
   `-HelperSha256`. The helper binary (`Resources\helpers\browxai-desktop-helper.exe`)
   is required; the script refuses to build if the helper is missing or its
   SHA-256 mismatches, and `-ReleaseMode` refuses any placeholder identity value.
   The verifier runs under the hash-checked pinned `node.exe` (never `node` from
   `PATH`), and `MakeAppx.exe` resolves strictly from Windows Kits 10 SDK (or an
   explicit absolute non-reparse `-MakeAppxPath`).

5. Confirm `scripts\windows\build-msix-unsigned.ps1` prints:
   - `verify-msix-payload: ok (<N> files audited)`
   - `build-msix-unsigned: wrote C:\browxai-release\vX.Y.Z\browxai-X.Y.Z-windows-x64-unsigned.msix (...)`

## Step 2: Pack from an attested staged directory (alternative path)

If staging happens on a separate trusted build machine (`-StageOnly`), re-verify
the existing staged tree against an independently generated
`payload-manifest.sha256` and pack it with `-PackFromStaged`:

```powershell
pwsh -NoProfile -File scripts\windows\build-msix-unsigned.ps1 `
  -OutDir C:\browxai-release\vX.Y.Z `
  -PackFromStaged `
  -ReleaseMode `
  -StagedDir C:\browxai-release\vX.Y.Z\staged-msix `
  -VerifyManifestPath C:\browxai-release\vX.Y.Z\payload-manifest.sha256
```

`-PackFromStaged` verifies the staged `Resources\node\node.exe` against the
pinned official Node.js archive, runs `scripts/windows/verify-msix-payload.mjs`
with that pinned `node.exe` (refusing any missing file, extra file, symlink or
reparse point, unallowlisted `.exe`/`.dll`/`.node` binary, WebView2 file,
signing/secret file, disallowed manifest extension or capability, placeholder
identity, or SHA-256 mismatch), and automatically invokes absolute-path SDK
`MakeAppx.exe pack` (omitting `/nv` when `-ReleaseMode` is set so full semantic
manifest validation runs). Do not bypass the script with a manual raw
`MakeAppx.exe` invocation.

## Step 3: Local pre-submission checks

1. Run the Windows App Certification Kit (WACK) locally against the **packed
   `.msix` file** (`C:\browxai-release\vX.Y.Z\browxai-X.Y.Z-windows-x64-unsigned.msix`),
   not the unpacked staging directory.
2. Optionally sideload with a disposable local test certificate kept **outside**
   the repository and verify the checklist in
   [`docs/ai-context/testing/windows-manual-checks.md`](ai-context/testing/windows-manual-checks.md).

## Step 4: Partner Center submission and `runFullTrust` justification

Upload `browxai-X.Y.Z-windows-x64-unsigned.msix` through the Partner Center web
portal with:

- **Privacy policy URL:** `https://browxai.com/privacy`
- **Languages:** `en-US` and `es-ES`
- **Declared capabilities (minimal set):** strictly `rescap:runFullTrust` only.
  Zero device or privacy capabilities (`broadFileSystemAccess`,
  `unvirtualizedResources`, `webcam`, `microphone`, `location`,
  `internetClientServer`, `privateNetworkClientServer`) are requested.
- **Written `runFullTrust` certification justification:**

  > Browxai is a local developer tool and system tray host for the Model Context
  > Protocol (MCP). It requires `runFullTrust` (medium integrity, standard user
  > `asInvoker`, never elevated) to spawn its bundled Node.js daemon
  > (`Resources\node\node.exe`), launch user-installed web browsers, invoke
  > user-installed developer tools such as `adb`, run the local UI Automation
  > desktop helper, and expose owner-only local named pipes for MCP clients on
  > the same machine. Browxai never elevates privileges, never writes to `HKLM`
  > or `Program Files`, and embeds no WebView2 runtime.

Expect Partner Center certification review to take hours to several days.

### Partner Center submission checklist

- **Store listing assets & screenshots:**
  - App logo / tile images (`StoreLogo` 50x50, `Square44x44Logo`, `Square150x150Logo`, plus Store listing 300x300 box art / hero as required)
  - Desktop screenshots (at least one `1366x768` or higher PNG, `en-US` and `es-ES`)
  - Accurate short/full description and per-release changelog (`Release notes`)
- **Data collection & privacy questionnaire:**
  - Complete the Partner Center Data Collection / Privacy declarations honestly matching `https://browxai.com/privacy`
  - Confirm local-only MCP architecture (no cloud telemetry, no hidden uploads, no third-party ad SDKs)
- **IARC age rating:**
  - Complete the IARC age rating questionnaire for the developer tool category (expect all-ages / Everyone rating)
- **Category, support URL, and contact email:**
  - Category: `Developer tools`
  - Support URL: `https://browxai.com` (or GitHub Issues link)
  - Contact email: Kalebtec support/security contact matching Partner Center publisher profile
- **Notes for Certification:**
  - Local developer tool & MCP tray host; runs strictly as standard user (`asInvoker`, never elevated)
  - Explains `rescap:runFullTrust` requirement (bundled Node.js daemon, browsers, `adb`, UI Automation helper, owner-only local named pipes)
  - Notes zero WebView2 runtime/binaries and `StartupTask Enabled="false"` opt-in default
  - Provides concise non-elevated smoke steps to launch the tray app and verify status / CLI alias (`browxai.exe --version`)

## Step 5: Record digest and run post-certification QA

1. Attach `browxai-X.Y.Z-windows-x64-unsigned.msix.sha256` and the Microsoft
   Store listing URL to the GitHub Release for `vX.Y.Z`. Note that this digest
   identifies the exact package uploaded; Microsoft re-signs the package for
   Store delivery, so the Store-installed binary is not byte-identical.
2. Once certification passes, install Browxai directly from the Microsoft Store
   on a clean Windows 11 machine and run the post-Store items in
   [`docs/ai-context/testing/windows-manual-checks.md`](ai-context/testing/windows-manual-checks.md):
   - Zero SmartScreen warning on install and launch.
   - `browxai doctor --verbose` reports `windows-app` with `signature Store`.
   - Settings, `StartupTask`, and the CNG KSP seal key survive a Store-delivered
     update from version `N` to `N+1`.

## Updates and `winget`

- **Store-managed updates:** The Microsoft Store delivers all Windows app
  updates. Browxai ships no in-app updater and no `.appinstaller` file on
  Windows.
- **`winget` discovery:** Once listed in the Microsoft Store, users can install
  Browxai via `winget install --source msstore`. Optional community manifest
  templates with placeholder values live under `packaging/windows/winget/`.
