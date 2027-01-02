//! `browxai-desktop-helper`: native desktop helper binary picking the OS backend
//! at compile time (RFC 0016 D19).
//!
//! On Unix, listens on a private Unix domain socket (`--socket <path>`, mode
//! 0600), verifies the peer's UID matches the helper's effective UID, serves
//! one connection until disconnect or `close`, and removes the socket on exit.

use std::env;
#[cfg(unix)]
use std::io::BufReader;
use std::process::ExitCode;

#[cfg(unix)]
use browxai_desktop_core::{serve_connection, DesktopBackend};

fn usage() -> &'static str {
    "Usage: browxai-desktop-helper [--socket <path> | pipe-connect --pipe <path> [--expected-pid <pid>] [--expected-start-time <u64>] | pipe-listen --pipe <path> --daemon-pid <pid> [--endpoint-file <path>] [--started-at <iso>] [--daemon-accept-timeout-ms <ms>] | pipe-read-endpoint [--path <path>] | seal-read | seal-write | seal-rotate | seal-status | seal-reset-family | --version | --help]\n"
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    // `args` skips argv[0], so `args.first()` is `std::env::args().nth(1)`.
    if matches!(args.first().map(String::as_str), Some("--help" | "-h")) {
        print!("{}", usage());
        return ExitCode::SUCCESS;
    }
    if matches!(args.first().map(String::as_str), Some("--version" | "-v")) {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    if let Some(sub) = args.first().map(String::as_str) {
        if matches!(sub, "pipe-connect" | "pipe-listen" | "pipe-read-endpoint") {
            return run_pipe_subcommand(sub, &args[1..]);
        }
        if matches!(
            sub,
            "seal-read" | "seal-write" | "seal-rotate" | "seal-status" | "seal-reset-family"
        ) {
            return run_seal_subcommand(sub, &args[1..]);
        }
    }

    let socket_path = match parse_flag_value(&args, "--socket") {
        Ok(Some(p)) => p,
        Err(msg) => {
            eprintln!("browxai-desktop-helper: {msg}");
            return ExitCode::from(2);
        }
        Ok(None) => {
            #[cfg(target_os = "windows")]
            {
                let derived = (|| -> Result<String, String> {
                    let sid = browxai_desktop_backend_windows::pipe::server::current_user_sid()?;
                    let nonce =
                        browxai_desktop_backend_windows::pipe::server::generate_nonce_hex()?;
                    browxai_desktop_backend_windows::pipe::pipe_name_for_role(
                        browxai_desktop_backend_windows::pipe::PipeRole::Desktop,
                        &sid,
                        &nonce,
                    )
                })();
                match derived {
                    Ok(p) => p,
                    Err(msg) => {
                        eprintln!("browxai-desktop-helper: {msg}");
                        return ExitCode::from(2);
                    }
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                eprint!(
                    "browxai-desktop-helper: --socket <path> is required.\n{}",
                    usage()
                );
                return ExitCode::from(2);
            }
        }
    };

    match run_with_backend(&socket_path) {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("browxai-desktop-helper: {msg}");
            ExitCode::FAILURE
        }
    }
}

fn parse_flag_value(args: &[String], flag: &str) -> Result<Option<String>, String> {
    let prefix = format!("{flag}=");
    let mut found: Option<String> = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let value = if arg == flag {
            let Some(val) = iter.next() else {
                return Err(format!("flag {flag} requires a value."));
            };
            Some(val.clone())
        } else {
            arg.strip_prefix(&prefix).map(str::to_string)
        };
        if let Some(val) = value {
            if val.is_empty() {
                return Err(format!("flag {flag} requires a non-empty value."));
            }
            if found.is_some() {
                return Err(format!("flag {flag} must not be specified more than once."));
            }
            found = Some(val);
        }
    }
    Ok(found)
}

#[cfg(target_os = "windows")]
fn run_pipe_subcommand(sub: &str, args: &[String]) -> ExitCode {
    use std::path::PathBuf;

    let res = match sub {
        "pipe-connect" => {
            let pipe = match parse_flag_value(args, "--pipe") {
                Ok(Some(pipe)) => pipe,
                Ok(None) => {
                    eprintln!("browxai-desktop-helper: pipe-connect requires --pipe <path>.");
                    return ExitCode::from(2);
                }
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            let expected_pid = match parse_flag_value(args, "--expected-pid") {
                Ok(Some(raw)) => match raw.parse::<u32>() {
                    Ok(pid) if pid > 0 => Some(pid),
                    _ => {
                        eprintln!(
                            "browxai-desktop-helper: --expected-pid must be a positive integer."
                        );
                        return ExitCode::from(2);
                    }
                },
                Ok(None) => None,
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            let expected_start_time = match parse_flag_value(args, "--expected-start-time") {
                Ok(Some(raw)) => match raw.parse::<u64>() {
                    Ok(t) if t > 0 => Some(t),
                    _ => {
                        eprintln!(
                            "browxai-desktop-helper: --expected-start-time must be a positive integer."
                        );
                        return ExitCode::from(2);
                    }
                },
                Ok(None) => None,
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            browxai_desktop_backend_windows::pipe::client::relay_verified_pipe_stdio(
                &pipe,
                expected_pid,
                expected_start_time,
            )
        }
        "pipe-listen" => {
            let pipe = match parse_flag_value(args, "--pipe") {
                Ok(Some(pipe)) => pipe,
                Ok(None) => {
                    eprintln!("browxai-desktop-helper: pipe-listen requires --pipe <path>.");
                    return ExitCode::from(2);
                }
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            let pid_raw = match parse_flag_value(args, "--daemon-pid") {
                Ok(Some(pid_raw)) => pid_raw,
                Ok(None) => {
                    eprintln!("browxai-desktop-helper: pipe-listen requires --daemon-pid <pid>.");
                    return ExitCode::from(2);
                }
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            let daemon_pid = match pid_raw.parse::<u32>() {
                Ok(pid) if pid > 0 => pid,
                _ => {
                    eprintln!("browxai-desktop-helper: --daemon-pid must be a positive integer.");
                    return ExitCode::from(2);
                }
            };
            let endpoint_path = match parse_flag_value(args, "--endpoint-file") {
                Ok(p) => p.map(PathBuf::from),
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            let started_at = match parse_flag_value(args, "--started-at") {
                Ok(v) => v.unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string()),
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            let accept_timeout_ms = match parse_flag_value(args, "--daemon-accept-timeout-ms") {
                Ok(Some(raw)) => match raw.parse::<u32>() {
                    Ok(ms) if (50..=60_000).contains(&ms) => ms,
                    _ => {
                        eprintln!(
                            "browxai-desktop-helper: --daemon-accept-timeout-ms must be between 50 and 60000."
                        );
                        return ExitCode::from(2);
                    }
                },
                Ok(None) => {
                    browxai_desktop_backend_windows::pipe_listener::win32_listener::DEFAULT_DAEMON_ACCEPT_TIMEOUT_MS
                }
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            browxai_desktop_backend_windows::pipe_listener::win32_listener::serve_hardened_daemon_pipe_with_timeout(
                &pipe,
                daemon_pid,
                endpoint_path.as_deref(),
                &started_at,
                accept_timeout_ms,
            )
        }
        "pipe-read-endpoint" => {
            let path_arg = match parse_flag_value(args, "--path") {
                Ok(p) => p,
                Err(msg) => {
                    eprintln!("browxai-desktop-helper: {msg}");
                    return ExitCode::from(2);
                }
            };
            (|| -> Result<(), String> {
                let sid = browxai_desktop_backend_windows::pipe::server::current_user_sid()?;
                let path = match path_arg {
                    Some(p) => PathBuf::from(p),
                    None => {
                        let local_app_data = env::var("LOCALAPPDATA").unwrap_or_default();
                        browxai_desktop_backend_windows::endpoint::default_endpoint_path(
                            &local_app_data,
                        )?
                    }
                };
                let rec =
                    browxai_desktop_backend_windows::endpoint::win32_fs::read_endpoint_file_verified(
                        &path, &sid,
                    )?;
                let json =
                    browxai_desktop_backend_windows::endpoint::serialize_pipe_endpoint_json(&rec)?;
                println!("{json}");
                Ok(())
            })()
        }
        _ => Err(format!("unknown subcommand '{sub}'.")),
    };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("browxai-desktop-helper: {msg}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn run_pipe_subcommand(sub: &str, _args: &[String]) -> ExitCode {
    eprintln!("browxai-desktop-helper: subcommand '{sub}' is only supported on Windows.");
    ExitCode::from(2)
}

#[cfg(target_os = "windows")]
fn run_seal_subcommand(sub: &str, args: &[String]) -> ExitCode {
    use browxai_desktop_backend_windows::seal_cli::{
        read_bounded_stdin, validate_no_extra_cli_args, win32_cli, SealSubcommand,
    };

    let Some(cmd) = SealSubcommand::parse(sub) else {
        eprintln!("browxai-desktop-helper: unknown seal subcommand.");
        return ExitCode::from(2);
    };
    if let Err(msg) = validate_no_extra_cli_args(args) {
        eprintln!("browxai-desktop-helper: {msg}");
        return ExitCode::from(2);
    }
    let mut stdin = std::io::stdin().lock();
    let stdin_bytes = match read_bounded_stdin(&mut stdin) {
        Ok(b) => b,
        Err(msg) => {
            eprintln!("browxai-desktop-helper: {msg}");
            return ExitCode::from(2);
        }
    };
    let ctx = match win32_cli::SealCliContext::production() {
        Ok(c) => c,
        Err(msg) => {
            eprintln!("browxai-desktop-helper: {msg}");
            let out = win32_cli::failure_output(
                cmd,
                &browxai_desktop_backend_windows::seal_store::SealStoreError::LockedOrUnreadable,
            );
            println!("{}", out.stdout_json);
            return ExitCode::FAILURE;
        }
    };
    match win32_cli::dispatch_seal_command(cmd, &stdin_bytes, &ctx) {
        Ok(out) => {
            println!("{}", out.stdout_json);
            if out.exit_success {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Err(msg) => {
            eprintln!("browxai-desktop-helper: {msg}");
            ExitCode::from(2)
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn run_seal_subcommand(sub: &str, _args: &[String]) -> ExitCode {
    eprintln!("browxai-desktop-helper: subcommand '{sub}' is only supported on Windows.");
    ExitCode::from(2)
}

#[cfg(target_os = "linux")]
fn run_with_backend(socket_path: &str) -> Result<(), String> {
    let backend = browxai_desktop_backend_linux::LinuxBackend::new();
    serve_unix_socket(socket_path, &backend)
}

#[cfg(target_os = "windows")]
fn run_with_backend(socket_path: &str) -> Result<(), String> {
    browxai_desktop_backend_windows::win32::enable_per_monitor_dpi()?;
    let backend = browxai_desktop_backend_windows::WindowsBackend::new();
    browxai_desktop_backend_windows::pipe::server::serve_named_pipe(socket_path, &backend)
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn run_with_backend(_socket_path: &str) -> Result<(), String> {
    Err("this Rust helper targets Linux and Windows; macOS uses the Swift helper inside Browxai.app.".to_string())
}

#[cfg(unix)]
#[allow(dead_code)]
fn validate_socket_parent_dir(
    socket_path: &std::path::Path,
    euid: libc::uid_t,
) -> Result<(), String> {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    let parent = match socket_path.parent() {
        Some(p) if p.as_os_str().is_empty() => Path::new("."),
        Some(p) => p,
        None => {
            return Err(format!(
                "socket path {} has no parent directory",
                socket_path.display()
            ));
        }
    };
    let parent_meta = fs::metadata(parent).map_err(|e| {
        format!(
            "failed to inspect socket parent directory {}: {e}",
            parent.display()
        )
    })?;
    if !parent_meta.is_dir() {
        return Err(format!(
            "socket parent path {} is not a directory",
            parent.display()
        ));
    }
    let parent_uid = parent_meta.uid();
    if parent_uid != euid && parent_uid != 0 {
        return Err(format!(
            "refusing socket in parent directory {} owned by unexpected uid {parent_uid}",
            parent.display()
        ));
    }
    let mode = parent_meta.mode();
    if (mode & 0o002) != 0 && (mode & 0o1000) == 0 {
        return Err(format!(
            "refusing socket in world-writable non-sticky directory {}",
            parent.display()
        ));
    }
    Ok(())
}

#[cfg(unix)]
#[allow(dead_code)]
fn validate_existing_socket_meta(
    socket_path: &std::path::Path,
    meta: &std::fs::Metadata,
    euid: libc::uid_t,
) -> Result<(), String> {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};

    let file_type = meta.file_type();
    if file_type.is_symlink() {
        return Err(format!(
            "refusing to use symlink at socket path {}",
            socket_path.display()
        ));
    }
    if !file_type.is_socket() {
        return Err(format!(
            "refusing to replace non-socket at socket path {}",
            socket_path.display()
        ));
    }
    if meta.uid() != euid {
        return Err(format!(
            "refusing to probe or remove socket {} owned by unexpected uid {}",
            socket_path.display(),
            meta.uid()
        ));
    }
    Ok(())
}

#[cfg(unix)]
#[allow(dead_code)]
fn serve_unix_socket<B: DesktopBackend>(socket_path: &str, backend: &B) -> Result<(), String> {
    use std::fs;
    use std::os::unix::fs::MetadataExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::Path;

    let path = Path::new(socket_path);
    // SAFETY: `geteuid` has no preconditions.
    let euid = unsafe { libc::geteuid() };
    validate_socket_parent_dir(path, euid)?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            validate_existing_socket_meta(path, &meta, euid)?;
            if UnixStream::connect(path).is_ok() {
                return Err(format!(
                    "socket {} is already in use by a live listener",
                    path.display()
                ));
            }
            fs::remove_file(path)
                .map_err(|e| format!("failed to remove stale socket {}: {e}", path.display()))?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "failed to inspect socket path {}: {e}",
                path.display()
            ));
        }
    }

    let listener = {
        let _umask = UmaskGuard::restrict_private();
        UnixListener::bind(path)
            .map_err(|e| format!("failed to bind socket {}: {e}", path.display()))?
    };
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("failed to stat bound socket {}: {e}", path.display()))?;
    let _cleanup = SocketGuard {
        path: path.to_path_buf(),
        dev: meta.dev(),
        ino: meta.ino(),
    };
    // Signal readiness to the parent process without printing window content.
    eprintln!("browxai-desktop-helper: listening");

    let stream = loop {
        let (stream, _) = listener
            .accept()
            .map_err(|e| format!("failed to accept peer connection: {e}"))?;
        if verify_peer_uid(&stream).is_ok() {
            break stream;
        }
        // Close rejected peer without logging sensitive details and keep accepting.
        drop(stream);
    };

    let mut writer = stream
        .try_clone()
        .map_err(|e| format!("failed to clone stream: {e}"))?;
    let mut reader = BufReader::new(stream);
    serve_connection(backend, &mut reader, &mut writer)
}

#[cfg(unix)]
#[allow(dead_code)]
struct UmaskGuard(libc::mode_t);

#[cfg(unix)]
#[allow(dead_code)]
impl UmaskGuard {
    fn restrict_private() -> Self {
        // SAFETY: `umask` is safe to call and returns the previous mask.
        // Mask `0o177` ensures bound Unix sockets are created with mode `0o600`.
        let prev = unsafe { libc::umask(0o177) };
        Self(prev)
    }
}

#[cfg(unix)]
impl Drop for UmaskGuard {
    fn drop(&mut self) {
        // SAFETY: restores the process umask saved by `restrict_private`.
        unsafe {
            libc::umask(self.0);
        }
    }
}

#[cfg(unix)]
#[allow(dead_code)]
struct SocketGuard {
    path: std::path::PathBuf,
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
impl Drop for SocketGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::MetadataExt;

        if let Ok(meta) = std::fs::symlink_metadata(&self.path) {
            if meta.dev() == self.dev && meta.ino() == self.ino {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

#[cfg(target_os = "linux")]
fn verify_peer_uid(stream: &std::os::unix::net::UnixStream) -> Result<(), String> {
    use std::os::unix::io::AsRawFd;

    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `getsockopt` writes into `cred` up to `len` bytes for `SO_PEERCRED`.
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 || len as usize != std::mem::size_of::<libc::ucred>() {
        return Err("SO_PEERCRED failed; refusing peer connection.".to_string());
    }
    // SAFETY: `geteuid` has no preconditions.
    let expected = unsafe { libc::geteuid() };
    if cred.uid != expected {
        return Err("peer UID mismatch; refusing connection.".to_string());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
#[allow(dead_code)]
fn verify_peer_uid(stream: &std::os::unix::net::UnixStream) -> Result<(), String> {
    use std::os::unix::io::AsRawFd;

    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    // SAFETY: `getpeereid` writes uid/gid for a connected Unix stream socket.
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
    if rc != 0 {
        return Err("getpeereid failed; refusing peer connection.".to_string());
    }
    // SAFETY: `geteuid` has no preconditions.
    let expected = unsafe { libc::geteuid() };
    if uid != expected {
        return Err("peer UID mismatch; refusing connection.".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|v| (*v).to_string()).collect()
    }

    #[test]
    fn parse_flag_value_accepts_valid_and_absent() {
        assert_eq!(
            parse_flag_value(&s(&["--socket", "/tmp/a.sock"]), "--socket"),
            Ok(Some("/tmp/a.sock".to_string()))
        );
        assert_eq!(
            parse_flag_value(&s(&["--socket=/tmp/b.sock"]), "--socket"),
            Ok(Some("/tmp/b.sock".to_string()))
        );
        assert_eq!(
            parse_flag_value(&s(&["--other", "x"]), "--socket"),
            Ok(None)
        );
    }

    #[test]
    fn parse_flag_value_rejects_missing_empty_and_duplicate() {
        assert!(parse_flag_value(&s(&["--socket"]), "--socket").is_err());
        assert!(parse_flag_value(&s(&["--socket="]), "--socket").is_err());
        assert!(parse_flag_value(&s(&["--socket", ""]), "--socket").is_err());
        assert!(parse_flag_value(&s(&["--socket", "a", "--socket", "b"]), "--socket").is_err());
        assert!(parse_flag_value(&s(&["--socket=a", "--socket", "b"]), "--socket").is_err());
        assert!(parse_flag_value(&s(&["--socket", "a", "--socket=b"]), "--socket").is_err());
    }

    #[cfg(unix)]
    mod unix_tests {
        use super::*;

        #[test]
        fn socket_parent_dir_and_existing_meta_guards_enforce_ownership_and_mode() {
            use std::fs;
            use std::os::unix::fs::PermissionsExt;

            // SAFETY: `geteuid` has no preconditions.
            let euid = unsafe { libc::geteuid() };
            let dir = std::env::temp_dir().join(format!(
                "browxai-sock-guard-test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir(&dir).expect("create temp dir");
            let sock = dir.join("helper.sock");

            fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).expect("chmod 0700");
            assert!(validate_socket_parent_dir(&sock, euid).is_ok());

            fs::set_permissions(&dir, fs::Permissions::from_mode(0o777)).expect("chmod 0777");
            let err = validate_socket_parent_dir(&sock, euid)
                .expect_err("world-writable non-sticky dir must be refused");
            assert!(err.contains("world-writable"), "got: {err}");

            fs::set_permissions(&dir, fs::Permissions::from_mode(0o1777)).expect("chmod 1777");
            assert!(validate_socket_parent_dir(&sock, euid).is_ok());

            if euid != 0 {
                let wrong_uid = euid.saturating_add(1);
                let err = validate_socket_parent_dir(&sock, wrong_uid)
                    .expect_err("unexpected parent owner must be refused");
                assert!(err.contains("unexpected uid"), "got: {err}");
            }

            let regular = dir.join("regular");
            fs::write(&regular, b"x").expect("write regular file");
            let reg_meta = fs::symlink_metadata(&regular).expect("stat regular");
            let err = validate_existing_socket_meta(&regular, &reg_meta, euid)
                .expect_err("non-socket must be refused");
            assert!(err.contains("non-socket"), "got: {err}");

            let link = dir.join("link.sock");
            std::os::unix::fs::symlink(&regular, &link).expect("symlink");
            let link_meta = fs::symlink_metadata(&link).expect("stat symlink");
            let err = validate_existing_socket_meta(&link, &link_meta, euid)
                .expect_err("symlink must be refused");
            assert!(err.contains("symlink"), "got: {err}");

            let _ = fs::remove_dir_all(&dir);
        }
    }
}
