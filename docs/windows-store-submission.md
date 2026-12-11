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
- **Microsoft signs on submission:** We hold no Authenticode signing certificate
  for `Browxai.App.exe`. Microsoft re-signs the uploaded MSIX package during Store
  certification.
- **Zero WebView2:** `Browxai.App` and its MSIX payload contain zero WebView2
  dependencies, assemblies, or manifest references.

## Prerequisites (operator machine only)

1. A Windows 11 x64 operator workstation with:
   - `.NET 10` SDK matching `windows/global.json`
   - Windows 11 SDK 26100 (`MakeAppx.exe` and Windows App Certification Kit)
   - Rust toolchain matching `helpers/desktop/rust-toolchain.toml`
   - Node.js 22+ and `pnpm` 9
2. A Microsoft Partner Center account protected by phishing-resistant
   multi-factor authentication (no shared login), with the app name reserved once.
   Keep the Store-reserved `Identity Name`, `Publisher` (`CN=...`), and
   `PublisherDisplayName` fixed across all future releases so `StartupTask`,
   `%LOCALAPPDATA%\Browxai\`, and upgrades remain continuous.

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
   repository tree, supplying the Store-reserved identity values locally:

   ```powershell
   pwsh -NoProfile -File scripts\windows\build-msix-unsigned.ps1 `
     -OutDir C:\browxai-release\vX.Y.Z `
     -PackageName "<STORE_RESERVED_IDENTITY_NAME>" `
     -Publisher "<STORE_RESERVED_PUBLISHER_CN>" `
     -PublisherDisplayName "<STORE_RESERVED_PUBLISHER_DISPLAY_NAME>"
   ```

   If bundling the independently verified RFC 0027 Windows desktop helper inside
   `Resources\helpers\browxai-desktop-helper.exe`, also pass `-HelperPath` and
   `-HelperSha256` (or set `BROWXAI_WIN_DESKTOP_HELPER` and
   `BROWXAI_WIN_DESKTOP_HELPER_SHA256`). The script fails closed on any SHA-256
   mismatch.

5. Confirm `scripts\windows\build-msix-unsigned.ps1` prints:
   - `verify-msix-payload: ok (<N> files audited)`
   - `build-msix-unsigned: wrote C:\browxai-release\vX.Y.Z\browxai-X.Y.Z-windows-x64-unsigned.msix (...)`

## Step 2: Optional attested payload-manifest verification (alternative path)

If staging happens on a separate trusted build machine, verify the staged tree
against an independently generated `payload-manifest.sha256` before packing or
uploading:

```powershell
node scripts/windows/verify-msix-payload.mjs `
  --stage C:\browxai-release\vX.Y.Z\staged-msix `
  --verify-manifest C:\browxai-release\vX.Y.Z\payload-manifest.sha256
```

The verifier fails closed on any missing file, extra file, symlink/reparse
point, WebView2 binary, signing/secret file, manifest capability widening, or
SHA-256 mismatch.

## Step 3: Local pre-submission checks

1. Run the Windows App Certification Kit (WACK) locally against the staged
   package.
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
