//! Thin CLI launcher shim for the Windows MSIX package (`Resources\bin\browxai.exe`,
//! RFC 0028 section 7.1).
//!
//! Exposed on `PATH` through MSIX `AppExecutionAlias` (`browxai.exe`). Resolves
//! its own package root (`Resources\node\node.exe` and `Resources\app\dist\cli.js`)
//! without following symlinks, reads the verified active daemon pipe from
//! `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` when `BROWX_SOCKET` is unset,
//! strips `NODE_OPTIONS`, and forwards stdin/stdout/stderr and exit codes directly
//! to bundled `node.exe`.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

#[cfg(target_os = "windows")]
const NODE_EXE_NAME: &str = "node.exe";
#[cfg(not(target_os = "windows"))]
const NODE_EXE_NAME: &str = "node";

/// Resolved bundled Node and CLI paths inside the MSIX `Resources\` tree.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PackageLayout {
    resources_dir: PathBuf,
    node_exe: PathBuf,
    cli_js: PathBuf,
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

/// Resolve `Resources\node\<node>` and `Resources\app\dist\cli.js` relative to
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
    ensure_dir_non_symlink(&node_dir, "Resources/node")?;
    ensure_dir_non_symlink(&app_dir, "Resources/app")?;
    ensure_dir_non_symlink(&dist_dir, "Resources/app/dist")?;

    let node_exe = node_dir.join(node_binary_name);
    let cli_js = dist_dir.join("cli.js");
    ensure_regular_non_symlink(&node_exe, "Node runtime")?;
    ensure_regular_non_symlink(&cli_js, "CLI entrypoint")?;

    Ok(PackageLayout {
        resources_dir: resources_dir.to_path_buf(),
        node_exe,
        cli_js,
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

fn build_child_command(
    layout: &PackageLayout,
    forwarded_args: &[OsString],
    socket_override: Option<&str>,
) -> Command {
    let mut cmd = Command::new(&layout.node_exe);
    cmd.arg(&layout.cli_js);
    cmd.args(forwarded_args);
    cmd.env_remove("NODE_OPTIONS");
    if let Some(pipe) = socket_override {
        cmd.env("BROWX_SOCKET", pipe);
    }
    cmd.stdin(Stdio::inherit());
    cmd.stdout(Stdio::inherit());
    cmd.stderr(Stdio::inherit());
    cmd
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
        let exe = resources.join("bin").join("browxai.exe");
        fs::write(&exe, b"shim").expect("exe");
        fs::write(resources.join("node").join(node_name), b"node").expect("node");
        fs::write(resources.join("app").join("dist").join("cli.js"), b"cli").expect("cli");
        exe
    }

    #[test]
    fn resolves_valid_package_layout() {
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
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn refuses_missing_node_or_cli() {
        let root = unique_temp_dir("missing");
        let exe = create_valid_tree(&root, "node.exe");
        fs::remove_file(root.join("Resources").join("node").join("node.exe")).expect("remove node");
        let err = resolve_package_layout(&exe, "node.exe").expect_err("must fail without node");
        assert!(err.contains("Node runtime"), "got: {err}");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinked_node_or_cli() {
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
    fn build_child_command_forwards_args_and_strips_node_options() {
        let root = unique_temp_dir("cmd");
        let exe = create_valid_tree(&root, "node.exe");
        let layout = resolve_package_layout(&exe, "node.exe").expect("layout");
        let args = vec![OsString::from("doctor"), OsString::from("--verbose")];
        let cmd = build_child_command(&layout, &args, Some(r"\\.\pipe\browxai-daemon-test"));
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
        assert!(envs.contains(&(std::ffi::OsStr::new("NODE_OPTIONS"), None)));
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
