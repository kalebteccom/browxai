//! Thin CLI launcher shim for the Windows MSIX package (`Resources\bin\browxai.exe`,
//! RFC 0028 section 7.1).
//!
//! Exposed on `PATH` through MSIX `AppExecutionAlias` (`browxai.exe`). Resolves
//! its own package root (`Resources\node\node.exe`, `Resources\app\dist\cli.js`,
//! and `Resources\helpers\browxai-desktop-helper.exe`) without following symlinks,
//! reads the verified active daemon pipe from
//! `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` when `BROWX_SOCKET` is unset,
//! strips dangerous `NODE_*` environment variables, and forwards
//! stdin/stdout/stderr and exit codes directly to bundled `node.exe`.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

#[cfg(target_os = "windows")]
const NODE_EXE_NAME: &str = "node.exe";
#[cfg(not(target_os = "windows"))]
const NODE_EXE_NAME: &str = "node";

const HELPER_EXE_NAME: &str = "browxai-desktop-helper.exe";

/// Canonical POSIX relative path of the required desktop helper binary inside
/// the MSIX package root, matching `HostCoordinator.cs`, `build-msix-unsigned.ps1`,
/// `verify-msix-payload.mjs`, and `resolveInstalledWindowsPipeHelper`.
#[allow(dead_code)]
const PACKAGED_HELPER_REL_PATH: &str = "Resources/helpers/browxai-desktop-helper.exe";

const STRIPPED_NODE_ENV_EXACT: &[&str] = &[
    "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS",
    "NODE_TLS_REJECT_UNAUTHORIZED",
    "NODE_PATH",
    "NODE_REPL_EXTERNAL_MODULE",
    "OPENSSL_CONF",
    "OPENSSL_MODULES",
    "NODE_COMPILE_CACHE",
    "NODE_REDIRECT_WARNINGS",
    "NODE_V8_COVERAGE",
    "NODE_ICU_DATA",
    "NODE_PRESERVE_SYMLINKS",
    "NODE_PRESERVE_SYMLINKS_MAIN",
];

const STRIPPED_NODE_DEBUG_DEFAULT_KEYS: &[&str] = &["NODE_DEBUG", "NODE_DEBUG_NATIVE"];

/// Resolved bundled Node, CLI, and helper paths inside the MSIX `Resources\` tree.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PackageLayout {
    #[allow(dead_code)]
    resources_dir: PathBuf,
    node_exe: PathBuf,
    cli_js: PathBuf,
    #[allow(dead_code)]
    helper_exe: PathBuf,
}

fn is_dangerous_node_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    STRIPPED_NODE_ENV_EXACT.contains(&upper.as_str()) || upper.starts_with("NODE_DEBUG")
}

fn ensure_regular_non_symlink(path: &Path, label: &str) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| format!("bundled {label} is missing or unreadable."))?;
    if meta.file_type().is_symlink() {
        return Err(format!("bundled {label} must not be a symlink."));
    }
    if !meta.is_file() {
        return Err(format!("bundled {label} is not a regular file."));
    }
    Ok(())
}

fn ensure_dir_non_symlink(path: &Path, label: &str) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| format!("bundled {label} directory is missing or unreadable."))?;
    if meta.file_type().is_symlink() {
        return Err(format!("bundled {label} directory must not be a symlink."));
    }
    if !meta.is_dir() {
        return Err(format!("bundled {label} is not a directory."));
    }
    Ok(())
}

/// Resolve `Resources\node\<node>`, `Resources\app\dist\cli.js`, and
/// `Resources\helpers\browxai-desktop-helper.exe` relative to
/// `<package_root>\Resources\bin\browxai.exe`, rejecting symlinks along the chain.
fn resolve_package_layout(
    exe_path: &Path,
    node_binary_name: &str,
) -> Result<PackageLayout, String> {
    let bin_dir = exe_path
        .parent()
        .ok_or_else(|| "cannot resolve CLI shim bin directory.".to_string())?;
    let resources_dir = bin_dir
        .parent()
        .ok_or_else(|| "cannot resolve CLI shim Resources directory.".to_string())?;

    ensure_dir_non_symlink(resources_dir, "Resources")?;
    ensure_dir_non_symlink(bin_dir, "Resources/bin")?;

    let node_dir = resources_dir.join("node");
    let app_dir = resources_dir.join("app");
    let dist_dir = app_dir.join("dist");
    let helpers_dir = resources_dir.join("helpers");
    ensure_dir_non_symlink(&node_dir, "Resources/node")?;
    ensure_dir_non_symlink(&app_dir, "Resources/app")?;
    ensure_dir_non_symlink(&dist_dir, "Resources/app/dist")?;
    ensure_dir_non_symlink(&helpers_dir, "Resources/helpers")?;

    let node_exe = node_dir.join(node_binary_name);
    let cli_js = dist_dir.join("cli.js");
    let helper_exe = helpers_dir.join(HELPER_EXE_NAME);
    ensure_regular_non_symlink(&node_exe, "Node runtime")?;
    ensure_regular_non_symlink(&cli_js, "CLI entrypoint")?;
    ensure_regular_non_symlink(&helper_exe, "desktop helper")?;

    Ok(PackageLayout {
        resources_dir: resources_dir.to_path_buf(),
        node_exe,
        cli_js,
        helper_exe,
    })
}

/// Decide the `BROWX_SOCKET` value for the spawned `node.exe` process:
/// - Keeps any non-empty caller `BROWX_SOCKET`.
/// - Otherwise uses the verified daemon pipe from `discover_pipe` when available.
fn resolve_socket_override<F>(existing_socket: Option<&str>, discover_pipe: F) -> Option<String>
where
    F: FnOnce() -> Option<String>,
{
    if let Some(raw) = existing_socket {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return None;
        }
    }
    discover_pipe().filter(|p| !p.trim().is_empty())
}

#[cfg(target_os = "windows")]
fn discover_verified_windows_daemon_pipe() -> Option<String> {
    let local_app_data = env::var("LOCALAPPDATA").ok()?;
    let endpoint_path =
        browxai_desktop_backend_windows::endpoint::default_endpoint_path(&local_app_data).ok()?;
    let sid = browxai_desktop_backend_windows::pipe::server::current_user_sid().ok()?;
    let rec = browxai_desktop_backend_windows::endpoint::win32_fs::read_endpoint_file_verified(
        &endpoint_path,
        &sid,
    )
    .ok()?;
    Some(rec.pipe)
}

#[cfg(not(target_os = "windows"))]
fn discover_verified_windows_daemon_pipe() -> Option<String> {
    None
}

fn build_child_command_with_inherited_keys<I>(
    layout: &PackageLayout,
    forwarded_args: &[OsString],
    socket_override: Option<&str>,
    inherited_keys: I,
) -> Command
where
    I: IntoIterator<Item = OsString>,
{
    let mut cmd = Command::new(&layout.node_exe);
    cmd.arg(&layout.cli_js);
    cmd.args(forwarded_args);

    for name in STRIPPED_NODE_ENV_EXACT {
        cmd.env_remove(name);
    }
    for name in STRIPPED_NODE_DEBUG_DEFAULT_KEYS {
        cmd.env_remove(name);
    }
    for key in inherited_keys {
        if is_dangerous_node_env_key(&key.to_string_lossy()) {
            cmd.env_remove(&key);
        }
    }

    if let Some(pipe) = socket_override {
        cmd.env("BROWX_SOCKET", pipe);
    }
    cmd.stdin(Stdio::inherit());
    cmd.stdout(Stdio::inherit());
    cmd.stderr(Stdio::inherit());
    cmd
}

fn build_child_command(
    layout: &PackageLayout,
    forwarded_args: &[OsString],
    socket_override: Option<&str>,
) -> Command {
    build_child_command_with_inherited_keys(
        layout,
        forwarded_args,
        socket_override,
        env::vars_os().map(|(k, _)| k),
    )
}

fn exit_code_from_status(code: Option<i32>) -> ExitCode {
    match code {
        Some(0) => ExitCode::SUCCESS,
        Some(c) if (1..=255).contains(&c) => ExitCode::from(c as u8),
        _ => ExitCode::FAILURE,
    }
}

fn main() -> ExitCode {
    let current_exe = match env::current_exe() {
        Ok(p) => p,
        Err(_) => {
            eprintln!("browxai: could not determine executable path.");
            return ExitCode::from(127);
        }
    };
    let layout = match resolve_package_layout(&current_exe, NODE_EXE_NAME) {
        Ok(l) => l,
        Err(msg) => {
            eprintln!("browxai: {msg}");
            return ExitCode::from(127);
        }
    };

    let existing_socket = env::var("BROWX_SOCKET").ok();
    let socket_override = resolve_socket_override(
        existing_socket.as_deref(),
        discover_verified_windows_daemon_pipe,
    );
    let forwarded_args: Vec<OsString> = env::args_os().skip(1).collect();
    let mut cmd = build_child_command(&layout, &forwarded_args, socket_override.as_deref());

    match cmd.status() {
        Ok(status) => exit_code_from_status(status.code()),
        Err(_) => {
            eprintln!("browxai: failed to start bundled Node runtime.");
            ExitCode::from(127)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = env::temp_dir().join(format!(
            "browxai-shim-{prefix}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn create_valid_tree(root: &Path, node_name: &str) -> PathBuf {
        let resources = root.join("Resources");
        fs::create_dir_all(resources.join("bin")).expect("bin");
        fs::create_dir_all(resources.join("node")).expect("node");
        fs::create_dir_all(resources.join("app").join("dist")).expect("dist");
        fs::create_dir_all(resources.join("helpers")).expect("helpers");
        let exe = resources.join("bin").join("browxai.exe");
        fs::write(&exe, b"shim").expect("exe");
        fs::write(resources.join("node").join(node_name), b"node").expect("node");
        fs::write(resources.join("app").join("dist").join("cli.js"), b"cli").expect("cli");
        fs::write(resources.join("helpers").join(HELPER_EXE_NAME), b"helper").expect("helper");
        exe
    }

    #[test]
    fn resolves_valid_package_layout_including_required_helper() {
        assert_eq!(
            PACKAGED_HELPER_REL_PATH,
            "Resources/helpers/browxai-desktop-helper.exe"
        );
        let root = unique_temp_dir("valid");
        let exe = create_valid_tree(&root, "node.exe");
        let layout = resolve_package_layout(&exe, "node.exe").expect("layout should resolve");
        assert_eq!(layout.resources_dir, root.join("Resources"));
        assert_eq!(
            layout.node_exe,
            root.join("Resources").join("node").join("node.exe")
        );
        assert_eq!(
            layout.cli_js,
            root.join("Resources")
                .join("app")
                .join("dist")
                .join("cli.js")
        );
        assert_eq!(
            layout.helper_exe,
            root.join("Resources")
                .join("helpers")
                .join("browxai-desktop-helper.exe")
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_missing_node_cli_or_helper() {
        let root = unique_temp_dir("missing-node");
        let exe = create_valid_tree(&root, "node.exe");
        fs::remove_file(root.join("Resources").join("node").join("node.exe")).expect("remove node");
        let err = resolve_package_layout(&exe, "node.exe").expect_err("must fail without node");
        assert!(err.contains("Node runtime"), "got: {err}");
        let _ = fs::remove_dir_all(&root);

        let root_helper = unique_temp_dir("missing-helper");
        let exe_helper = create_valid_tree(&root_helper, "node.exe");
        fs::remove_file(
            root_helper
                .join("Resources")
                .join("helpers")
                .join(HELPER_EXE_NAME),
        )
        .expect("remove helper");
        let err_helper = resolve_package_layout(&exe_helper, "node.exe")
            .expect_err("must fail without desktop helper");
        assert!(err_helper.contains("desktop helper"), "got: {err_helper}");
        let _ = fs::remove_dir_all(&root_helper);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_node_cli_or_helper() {
        use std::os::unix::fs::symlink;

        let root = unique_temp_dir("symlink");
        let exe = create_valid_tree(&root, "node.exe");
        let real_target = root.join("outside.js");
        fs::write(&real_target, b"evil").expect("outside");
        let cli = root
            .join("Resources")
            .join("app")
            .join("dist")
            .join("cli.js");
        fs::remove_file(&cli).expect("remove cli");
        symlink(&real_target, &cli).expect("symlink");
        let err = resolve_package_layout(&exe, "node.exe").expect_err("must reject symlink");
        assert!(err.contains("symlink"), "got: {err}");
        let _ = fs::remove_dir_all(&root);

        let root_h = unique_temp_dir("symlink-helper");
        let exe_h = create_valid_tree(&root_h, "node.exe");
        let evil_helper = root_h.join("outside-helper.exe");
        fs::write(&evil_helper, b"evil").expect("outside helper");
        let helper = root_h
            .join("Resources")
            .join("helpers")
            .join(HELPER_EXE_NAME);
        fs::remove_file(&helper).expect("remove helper");
        symlink(&evil_helper, &helper).expect("symlink helper");
        let err_h =
            resolve_package_layout(&exe_h, "node.exe").expect_err("must reject symlinked helper");
        assert!(err_h.contains("symlink"), "got: {err_h}");
        let _ = fs::remove_dir_all(&root_h);
    }

    #[test]
    fn preserves_explicit_browx_socket_without_discovering() {
        let mut called = false;
        let resolved = resolve_socket_override(Some(r"\\.\pipe\custom-pipe"), || {
            called = true;
            Some(r"\\.\pipe\discovered".to_string())
        });
        assert!(!called);
        assert_eq!(resolved, None);
    }

    #[test]
    fn discovers_daemon_pipe_when_browx_socket_unset_or_blank() {
        let resolved = resolve_socket_override(Some("   "), || {
            Some(
                r"\\.\pipe\browxai-daemon-0123456789abcdef-0123456789abcdef0123456789abcdef"
                    .to_string(),
            )
        });
        assert_eq!(
            resolved.as_deref(),
            Some(r"\\.\pipe\browxai-daemon-0123456789abcdef-0123456789abcdef0123456789abcdef")
        );

        let absent = resolve_socket_override(None, || None);
        assert_eq!(absent, None);
    }

    #[test]
    fn classifies_dangerous_node_env_vars_case_insensitively() {
        for key in [
            "NODE_OPTIONS",
            "node_options",
            "NODE_EXTRA_CA_CERTS",
            "Node_Extra_Ca_Certs",
            "NODE_TLS_REJECT_UNAUTHORIZED",
            "node_tls_reject_unauthorized",
            "NODE_PATH",
            "Node_Path",
            "NODE_REPL_EXTERNAL_MODULE",
            "node_repl_external_module",
            "OPENSSL_CONF",
            "openssl_conf",
            "OPENSSL_MODULES",
            "OpenSsl_Modules",
            "NODE_COMPILE_CACHE",
            "node_compile_cache",
            "NODE_REDIRECT_WARNINGS",
            "node_redirect_warnings",
            "NODE_V8_COVERAGE",
            "node_v8_coverage",
            "NODE_ICU_DATA",
            "node_icu_data",
            "NODE_PRESERVE_SYMLINKS",
            "node_preserve_symlinks",
            "NODE_PRESERVE_SYMLINKS_MAIN",
            "node_preserve_symlinks_main",
            "NODE_DEBUG",
            "NODE_DEBUG_NATIVE",
            "node_debug",
            "Node_Debug_Custom",
        ] {
            assert!(is_dangerous_node_env_key(key), "should strip {key}");
        }
        for safe in [
            "PATH",
            "SYSTEMROOT",
            "LOCALAPPDATA",
            "NODE_ENV",
            "BROWX_SOCKET",
        ] {
            assert!(!is_dangerous_node_env_key(safe), "must not strip {safe}");
        }
    }

    #[test]
    fn build_child_command_forwards_args_and_strips_all_dangerous_node_env_vars() {
        let root = unique_temp_dir("cmd");
        let exe = create_valid_tree(&root, "node.exe");
        let layout = resolve_package_layout(&exe, "node.exe").expect("layout");
        let args = vec![OsString::from("doctor"), OsString::from("--verbose")];
        let inherited_keys = vec![
            OsString::from("PATH"),
            OsString::from("node_options"),
            OsString::from("NODE_EXTRA_CA_CERTS"),
            OsString::from("NODE_TLS_REJECT_UNAUTHORIZED"),
            OsString::from("NODE_PATH"),
            OsString::from("NODE_REPL_EXTERNAL_MODULE"),
            OsString::from("openssl_conf"),
            OsString::from("OPENSSL_MODULES"),
            OsString::from("NODE_COMPILE_CACHE"),
            OsString::from("NODE_REDIRECT_WARNINGS"),
            OsString::from("NODE_V8_COVERAGE"),
            OsString::from("NODE_ICU_DATA"),
            OsString::from("NODE_PRESERVE_SYMLINKS"),
            OsString::from("NODE_PRESERVE_SYMLINKS_MAIN"),
            OsString::from("NODE_DEBUG"),
            OsString::from("NODE_DEBUG_NATIVE"),
            OsString::from("node_debug_custom"),
        ];
        let cmd = build_child_command_with_inherited_keys(
            &layout,
            &args,
            Some(r"\\.\pipe\browxai-daemon-test"),
            inherited_keys,
        );
        assert_eq!(cmd.get_program(), layout.node_exe.as_os_str());
        let collected_args: Vec<&std::ffi::OsStr> = cmd.get_args().collect();
        assert_eq!(
            collected_args,
            vec![
                layout.cli_js.as_os_str(),
                std::ffi::OsStr::new("doctor"),
                std::ffi::OsStr::new("--verbose"),
            ]
        );
        let envs: Vec<(&std::ffi::OsStr, Option<&std::ffi::OsStr>)> = cmd.get_envs().collect();
        for stripped in [
            "NODE_OPTIONS",
            "node_options",
            "NODE_EXTRA_CA_CERTS",
            "NODE_TLS_REJECT_UNAUTHORIZED",
            "NODE_PATH",
            "NODE_REPL_EXTERNAL_MODULE",
            "OPENSSL_CONF",
            "openssl_conf",
            "OPENSSL_MODULES",
            "NODE_COMPILE_CACHE",
            "NODE_REDIRECT_WARNINGS",
            "NODE_V8_COVERAGE",
            "NODE_ICU_DATA",
            "NODE_PRESERVE_SYMLINKS",
            "NODE_PRESERVE_SYMLINKS_MAIN",
            "NODE_DEBUG",
            "NODE_DEBUG_NATIVE",
            "node_debug_custom",
        ] {
            let is_stripped = envs.iter().any(|(k, v)| {
                v.is_none()
                    && if cfg!(windows) {
                        k.to_string_lossy().eq_ignore_ascii_case(stripped)
                    } else {
                        *k == std::ffi::OsStr::new(stripped)
                    }
            });
            assert!(
                is_stripped,
                "expected {stripped} to be stripped from child env"
            );
        }
        assert!(!envs.contains(&(std::ffi::OsStr::new("PATH"), None)));
        assert!(envs.contains(&(
            std::ffi::OsStr::new("BROWX_SOCKET"),
            Some(std::ffi::OsStr::new(r"\\.\pipe\browxai-daemon-test")),
        )));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn maps_exit_codes_cleanly() {
        assert_eq!(exit_code_from_status(Some(0)), ExitCode::SUCCESS);
        assert_eq!(exit_code_from_status(Some(2)), ExitCode::from(2));
        assert_eq!(exit_code_from_status(None), ExitCode::FAILURE);
    }
}
