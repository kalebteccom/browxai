# Windows dev host baseline smoke (2026-12-09)

Baseline verification of `browxai` `origin/main` at commit `a8bdac18` (`a8bdac188ef201886bb589dc1621235bbce720d0`) on the Windows dev host. The source tree was transferred with zero credentials via a temporary `git bundle`, unpacked cleanly into `C:\Projects\Kalebtec\browxai`, and both bundle files were deleted immediately after checkout. No secrets, signing certificates, or authenticated browser profiles were copied to the Windows dev host.

## Environment and toolchain

| Component                       | Measured version on the Windows dev host                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| OS                              | `Microsoft Windows 11 Home 10.0.26200`                                                            |
| Node / npm / pnpm               | `Node 26.15.0` (`v26.15.0`), `npm 11.21.3`, `pnpm 9.0.0` (matches `packageManager: "pnpm@9.0.0"`) |
| Rust (host default)             | `Rust 1.100.1` (`rustc 1.100.1 (20ddd0171 2026-11-25)`, `cargo 1.100.1`)                          |
| Rust (`helpers/desktop` pinned) | `rustc 1.100.0 (0ef1bc386 2026-11-09)` auto-installed from `helpers/desktop/rust-toolchain.toml`  |
| .NET SDK                        | `.NET 10.0.405` (side-by-side SDKs installed: `9.0.321`, `10.0.405`, `11.0.101`)                  |
| MSBuild                         | `MSBuild 18.13.1` (`18.13.1.56102`, Visual Studio 18 Build Tools)                                 |
| Windows SDK                     | `Windows SDK 10.0.26100.0`                                                                        |
| Git                             | `git version 2.56.1.windows.2`                                                                    |

## Scorecard at `a8bdac18`

| Lane                      | Command                                                                    | Result          | Exact counts / notes                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Rust workspace check      | `cargo check --workspace --all-targets`                                    | PASS (exit 0)   | 0 compiler warnings across all 5 crates (`2m 23s` cold)                                                                   |
| Rust helper binary        | `cargo build --locked --bin browxai-desktop-helper`                        | PASS (exit 0)   | 0 warnings; produced `browxai-desktop-helper.exe`                                                                         |
| Rust workspace tests      | `cargo test --workspace --no-fail-fast`                                    | FAIL (exit 101) | 65 passed, 2 failed, 0 ignored (67 total); all Windows/shared crates green, 2 Linux Wayland tests failed on Windows paths |
| Node dependency install   | `pnpm install --frozen-lockfile`                                           | PASS (exit 0)   | 909 packages installed in `23.4s`; 1 non-fatal pre-build bin shim warning                                                 |
| TypeScript compile        | `pnpm exec tsc -p tsconfig.build.json`                                     | PASS (exit 0)   | 0 diagnostics                                                                                                             |
| Full Node build script    | `pnpm run build`                                                           | FAIL (exit 1)   | Blocked on POSIX `chmod +x dist/cli.js`; every step before and after `chmod` passes on Windows                            |
| Doctor Windows spec       | `pnpm exec vitest run src/cli/doctor-desktop-windows.test.ts`              | PASS (exit 0)   | 3 passed, 0 failed (3 total)                                                                                              |
| Windows pipe connect spec | `pnpm exec vitest run src/engine/adapters/desktop/connect-windows.test.ts` | PASS (exit 0)   | 8 passed, 0 failed (8 total)                                                                                              |
| Settings registry / paths | `pnpm exec vitest run src/settings/`                                       | FAIL (exit 1)   | 33 passed, 1 failed (34 total); POSIX-only path validator rejects Windows drive-letter paths                              |
| Windows desktop keystone  | `pnpm test:keystone test/keystone/windows-app.keystone.test.ts`            | SKIP (exit 0)   | 0 passed, 4 skipped, 0 failed (4 total); gated on `BROWX_KEYSTONE_DESKTOP_HELPER` and interactive desktop session         |

## Detailed findings

### 1. Rust desktop helper (`helpers/desktop`)

Per-crate results from `cargo test --workspace --no-fail-fast` (with `rustc 1.100.0` from `rust-toolchain.toml`):

| Crate                                   | Target                   | Passed | Failed | Ignored | Notes                                                                                                        |
| --------------------------------------- | ------------------------ | -----: | -----: | ------: | ------------------------------------------------------------------------------------------------------------ |
| `browxai-desktop-backend-windows`       | `--lib`                  |     25 |      0 |       0 | Pipe SDDL/SID matching, UIA tree walk, password masking, virtual-desktop input, BGRA-to-PNG capture all pass |
| `browxai-desktop-core`                  | `--lib`                  |     12 |      0 |       0 | Dispatch, budget pruning, foreground fence, text chunking all pass                                           |
| `browxai-desktop-protocol`              | `tests/golden_frames.rs` |      5 |      0 |       0 | All protocol golden frames decode cleanly (0 unit tests in `--lib`)                                          |
| `browxai-desktop-helper` (`crates/bin`) | `--bin`                  |      0 |      0 |       0 | Compiles and links `browxai-desktop-helper.exe` with 0 warnings                                              |
| `browxai-desktop-backend-linux`         | `--lib`                  |     23 |      2 |       0 | Two Linux Wayland screenshot URI tests fail under Windows path semantics                                     |

Exact failures in `browxai-desktop-backend-linux`:

1. `wayland::tests::derives_portal_request_path_and_validates_file_uris` (`crates/backend-linux/src/wayland.rs:1303`):
   - Panicked with `HelperError { code: "linux-app-capture-failed", message: "Screenshot portal returned unsafe file path: \"/tmp/my shot.png\"." }`.
   - Root cause: the validator checks `std::path::Path::is_absolute()`, which returns `false` on Windows for a POSIX path like `/tmp/my shot.png` (missing drive prefix).
2. `wayland::tests::screenshot_validates_portal_png_file_and_rejects_denial` (`crates/backend-linux/src/wayland.rs:1465`):
   - Panicked with `HelperError { code: "linux-app-capture-failed", message: "Screenshot portal returned unsupported URI scheme: \"file://<TEMP>\\browxai-wayland-shot-<pid>.png\"." }`.
   - Root cause: the test constructs a `file://` URI from `std::env::temp_dir()`, which starts with a Windows drive letter (`C:\...`) instead of `/`, so the resulting string does not match the Linux `file:///` prefix check.

Because Cargo stops at the first failing crate by default, running plain `cargo test --workspace` on Windows aborts inside `browxai-desktop-backend-linux` before executing `browxai-desktop-backend-windows`, `browxai-desktop-core`, or `browxai-desktop-protocol`.

### 2. Node install and TypeScript build

- **Package manager:** `browxai` uses `pnpm@9.0.0` with `pnpm-lock.yaml` (not `npm` / `package-lock.json`). `pnpm install --frozen-lockfile` installed all 909 packages cleanly in `23.4s`.
- **Pre-build bin shim warning:** `pnpm install` logged a non-fatal warning on Windows: `Failed to create bin at C:\Projects\Kalebtec\browxai\packages\capability-testbed\node_modules\.bin\browxai. ENOENT: no such file or directory, stat 'C:\Projects\Kalebtec\browxai\dist\cli.js.EXE'`. On a fresh checkout before `build`, `dist/cli.js` does not exist yet and `pnpm` attempts to create the Windows `.cmd`/`.ps1` shim for the workspace bin entry.
- **`pnpm run build` failure (`package.json`):** `tsc -p tsconfig.build.json` and the `node -e` `findings.json` copy both succeed (exit 0). Execution then fails on `chmod +x dist/cli.js` because `chmod` does not exist in `cmd.exe`.
- **Post-`chmod` build verification:** Running the remaining steps directly on Windows confirmed all four downstream commands pass:
  - `node -e "import('node:fs').then(fs => fs.copyFileSync('src/doctor/findings.json', 'dist/doctor/findings.json'))"` -> exit 0
  - `pnpm --filter "./packages/plugins/*" build` (`example`, `excalidraw`, `tldraw`, `figma`) -> exit 0
  - `pnpm build:player` (`dist\player\browxai-replay-player.html`, `331 KB`) -> exit 0
  - `pnpm build:upgrading` -> exit 0

### 3. Windows Vitest suites and `src/settings/`

- `src/cli/doctor-desktop-windows.test.ts`: **3 passed / 3 total** (`356ms`).
- `src/engine/adapters/desktop/connect-windows.test.ts`: **8 passed / 8 total** (`578ms`).
- `test/keystone/windows-app.keystone.test.ts`: **0 passed, 4 skipped / 4 total** (`953ms`). Skipped cleanly by `hostGate` because `BROWX_KEYSTONE_DESKTOP_HELPER` is unset. Per [`windows-desktop-keystone.md`](../testing/windows-desktop-keystone.md), running the live UIA keystone requires an unlocked interactive desktop session (via `/it` scheduled task when driven over SSH) with `browxai-desktop-helper.exe` listening on `\\.\pipe\browxai-desktop-<user>`.
- `src/settings/settings-registry.test.ts`: **33 passed, 1 failed / 34 total** (`633ms`).
  - Failed test: `settings registry loader and validator > normalizes dot-dot paths, blocks macOS Firmlink/Volume aliases, and blocks symlinks into Application Support` (`src/settings/settings-registry.test.ts:477`).
  - Assertion mismatch: expected `{ ok: false, code: "path-app-support" }`, received `{ ok: false, code: "path-not-absolute" }`.
  - Root cause in `src/settings/settings-validators.ts`:
    1. `checkPath()` and `normalizeSettingDirPath()` enforce leading `/` and split on `/` only (`!v.startsWith("/")` returns `path-not-absolute`). Every Windows drive-letter path (`C:\...`) fails validation for `absolute-path`, `workspace-path`, and `profile-dir-path`.
    2. `runtimeHomeSegmentLists()` ignores `os.homedir()` on Windows because `C:\Users\<user>` does not start with `/`.
    3. `resolveOnDiskDirPath()` strips path segments with `parent.endsWith("/")`, which assumes POSIX separators instead of `path.sep` (`\` on Windows).
    4. Broad-path and app-data guards currently check POSIX roots (`/`, `/Users/<u>`, `/home/<u>`, `/root`) and macOS `Library/Application Support/Browxai` only; Windows roots (`C:\`), `%USERPROFILE%`, `%APPDATA%\Browxai`, `%LOCALAPPDATA%\Browxai`, system directories (`C:\Windows`, `C:\Program Files`), UNC/device paths (`\\?\`, `\\.\`, `\\server\share`), alternate data streams, and NTFS junctions are not modeled yet.

## Actionable follow-ups

### For RFC 0027 (Windows CI and signed `win32-x64` desktop helper)

1. **Make `package.json` `"build"` cross-platform:** Replace `&& chmod +x dist/cli.js` with a Node step (or fold `if (process.platform !== 'win32') fs.chmodSync('dist/cli.js', 0o755)` into the existing `node -e` step that copies `src/doctor/findings.json`). That immediately unblocks `pnpm run build` on `windows-latest` CI runners and Windows developer machines.
2. **Scope Windows Rust CI test targets or gate Linux Wayland path tests:** In Windows CI workflows, run `cargo test --locked -p browxai-desktop-protocol -p browxai-desktop-core -p browxai-desktop-backend-windows -p browxai-desktop-helper` (and/or guard the two POSIX-path unit tests in `helpers/desktop/crates/backend-linux/src/wayland.rs` with `#[cfg(unix)]` so `cargo test --workspace` stays green on Windows).
3. **Keep `rust-toolchain.toml` aligned with CI cache keys:** `helpers/desktop/rust-toolchain.toml` pins `1.100.0`; Windows CI should read that pin so rustup does not download a second toolchain on every job.
4. **Live interactive keystone pass:** Once the Windows dev host has an unlocked interactive console session available, execute the [`windows-desktop-keystone.md`](../testing/windows-desktop-keystone.md) scheduled-task runbook against the compiled `browxai-desktop-helper.exe` to promote the 4 skipped keystone checks to dated hardware evidence.

### For RFC 0028 (Signed Windows native app and system tray)

1. **Add Windows NTFS path validation to `src/settings/settings-validators.ts`:** Accept normalized Windows drive-letter paths (`C:\...`) on `win32`, reject UNC/device/ADS/drive-relative paths (`\\?\`, `\\.\`, `\\host\share`, `C:relative`, `foo:stream`), normalize `\` separators and `.`/`..`, and block overly broad or self-config targets (`C:\`, `%USERPROFILE%`, `%APPDATA%\Browxai`, `%LOCALAPPDATA%\Browxai`, `%ProgramData%\Browxai`, `C:\Windows`, `C:\Program Files`, `C:\Program Files (x86)`).
2. **Handle NTFS junctions and symlinks in `resolveOnDiskDirPath()`:** Use platform-aware `path.dirname` / `path.basename` / `path.sep` handling so symlink and junction targets resolving into `%APPDATA%\Browxai` or `%LOCALAPPDATA%\Browxai` fail closed without breaking when Developer Mode is off (use directory junctions in Windows tests where unprivileged `symlinkSync` would otherwise raise `EPERM`).
3. **Avoid pre-build `dist/cli.js.EXE` bin shim warnings in workspace installs:** Check `packages/capability-testbed` workspace dependency wiring so fresh `pnpm install --frozen-lockfile` runs cleanly on Windows without assuming `dist/cli.js` already exists.
