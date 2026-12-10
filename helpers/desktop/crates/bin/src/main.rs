//! `browxai-desktop-helper`: native desktop helper binary picking the OS backend
//! at compile time (RFC 0016 D19).
//!
//! On Unix, listens on a private Unix domain socket (`--socket <path>`, mode
//! 0600), verifies the peer's UID matches the helper's effective UID, serves
//! one connection until disconnect or `close`, and removes the socket on exit.

use std::env;
#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
use std::process::ExitCode;

#[cfg(unix)]
use browxai_desktop_core::{dispatch_line, DesktopBackend};
#[cfg(unix)]
use browxai_desktop_protocol::MAX_FRAME_BYTES;

fn usage() -> &'static str {
    "Usage: browxai-desktop-helper [--socket <path> | pipe-connect --pipe <path> [--expected-pid <pid>] [--expected-start-time <u64>] | pipe-listen --pipe <path> --daemon-pid <pid> [--endpoint-file <path>] [--started-at <iso>] [--daemon-accept-timeout-ms <ms>] | pipe-read-endpoint [--path <path>] | seal-read | seal-write | seal-rotate | seal-status | seal-reset-family | --version | --help]\n"
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        print!("{}", usage());
        return ExitCode::SUCCESS;
    }
    if args.iter().any(|a| a == "--version" || a == "-v") {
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
        Some(p) => p,
        None => {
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

fn parse_flag_value(args: &[String], flag: &str) -> Option<String> {
    let prefix = format!("{flag}=");
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == flag {
            return iter.next().cloned();
        }
        if let Some(rest) = arg.strip_prefix(&prefix) {
            return Some(rest.to_string());
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn run_pipe_subcommand(sub: &str, args: &[String]) -> ExitCode {
    use std::path::PathBuf;

    let res = match sub {
        "pipe-connect" => {
            let Some(pipe) = parse_flag_value(args, "--pipe") else {
                eprintln!("browxai-desktop-helper: pipe-connect requires --pipe <path>.");
                return ExitCode::from(2);
            };
            let expected_pid = match parse_flag_value(args, "--expected-pid") {
                Some(raw) => {
                    match raw.parse::<u32>() {
                        Ok(pid) if pid > 0 => Some(pid),
                        _ => {
                            eprintln!("browxai-desktop-helper: --expected-pid must be a positive integer.");
                            return ExitCode::from(2);
                        }
                    }
                }
                None => None,
            };
            let expected_start_time = match parse_flag_value(args, "--expected-start-time") {
                Some(raw) => match raw.parse::<u64>() {
                    Ok(t) if t > 0 => Some(t),
                    _ => {
                        eprintln!(
                            "browxai-desktop-helper: --expected-start-time must be a positive integer."
                        );
                        return ExitCode::from(2);
                    }
                },
                None => None,
            };
            browxai_desktop_backend_windows::pipe::client::relay_verified_pipe_stdio(
                &pipe,
                expected_pid,
                expected_start_time,
            )
        }
        "pipe-listen" => {
            let Some(pipe) = parse_flag_value(args, "--pipe") else {
                eprintln!("browxai-desktop-helper: pipe-listen requires --pipe <path>.");
                return ExitCode::from(2);
            };
            let Some(pid_raw) = parse_flag_value(args, "--daemon-pid") else {
                eprintln!("browxai-desktop-helper: pipe-listen requires --daemon-pid <pid>.");
                return ExitCode::from(2);
            };
            let Ok(daemon_pid) = pid_raw.parse::<u32>() else {
                eprintln!("browxai-desktop-helper: --daemon-pid must be a positive integer.");
                return ExitCode::from(2);
            };
            let endpoint_path = parse_flag_value(args, "--endpoint-file").map(PathBuf::from);
            let started_at = parse_flag_value(args, "--started-at")
                .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string());
            let accept_timeout_ms = match parse_flag_value(args, "--daemon-accept-timeout-ms") {
                Some(raw) => match raw.parse::<u32>() {
                    Ok(ms) if (50..=60_000).contains(&ms) => ms,
                    _ => {
                        eprintln!(
                            "browxai-desktop-helper: --daemon-accept-timeout-ms must be between 50 and 60000."
                        );
                        return ExitCode::from(2);
                    }
                },
                None => {
                    browxai_desktop_backend_windows::pipe_listener::win32_listener::DEFAULT_DAEMON_ACCEPT_TIMEOUT_MS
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
        "pipe-read-endpoint" => (|| -> Result<(), String> {
            let sid = browxai_desktop_backend_windows::pipe::server::current_user_sid()?;
            let path = match parse_flag_value(args, "--path") {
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
        })(),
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
    let backend = browxai_desktop_backend_windows::WindowsBackend::new();
    browxai_desktop_backend_windows::pipe::server::serve_named_pipe(socket_path, &backend)
}

#[cfg(not(any(target_os = "linux", target_os = "windows")))]
fn run_with_backend(_socket_path: &str) -> Result<(), String> {
    Err("this Rust helper targets Linux and Windows; macOS uses the Swift helper inside Browxai.app.".to_string())
}

#[cfg(unix)]
#[allow(dead_code)]
fn serve_unix_socket<B: DesktopBackend>(socket_path: &str, backend: &B) -> Result<(), String> {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::UnixListener;
    use std::path::Path;

    let path = Path::new(socket_path);
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    let listener = UnixListener::bind(path)
        .map_err(|e| format!("failed to bind socket {}: {e}", path.display()))?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("failed to set 0600 permissions on {}: {e}", path.display()))?;

    let _cleanup = SocketGuard(path.to_path_buf());
    // Signal readiness to the parent process without printing window content.
    eprintln!("browxai-desktop-helper: listening");

    let (stream, _) = listener
        .accept()
        .map_err(|e| format!("failed to accept peer connection: {e}"))?;
    verify_peer_uid(&stream)?;

    let mut writer = stream
        .try_clone()
        .map_err(|e| format!("failed to clone stream: {e}"))?;
    let mut reader = BufReader::new(stream);
    serve_stream(backend, &mut reader, &mut writer)
}

#[cfg(unix)]
struct SocketGuard(std::path::PathBuf);

#[cfg(unix)]
impl Drop for SocketGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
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
    if rc != 0 {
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

#[cfg(unix)]
#[allow(dead_code)]
fn serve_stream<B: DesktopBackend, R: BufRead, W: Write>(
    backend: &B,
    reader: &mut R,
    writer: &mut W,
) -> Result<(), String> {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = read_bounded_line(reader, &mut buf, MAX_FRAME_BYTES)?;
        if n == 0 {
            return Ok(());
        }
        let line = std::str::from_utf8(&buf)
            .map_err(|_| "peer sent non-UTF-8 frame".to_string())?
            .trim();
        if line.is_empty() {
            continue;
        }
        let (response, should_close) = dispatch_line(backend, line);
        writer
            .write_all(response.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|e| format!("failed to write response: {e}"))?;
        if should_close {
            return Ok(());
        }
    }
}

/// Read up to `limit` bytes stopping at `\n`, preventing unbounded allocation
/// from a peer that never sends a newline.
#[cfg(unix)]
#[allow(dead_code)]
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    out: &mut Vec<u8>,
    limit: usize,
) -> Result<usize, String> {
    let mut total = 0usize;
    loop {
        let available = reader
            .fill_buf()
            .map_err(|e| format!("failed to read request: {e}"))?;
        if available.is_empty() {
            return Ok(total);
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if total + take > limit {
                return Err(format!("request frame exceeded {limit} bytes"));
            }
            out.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(total + take);
        }
        let len = available.len();
        if total + len > limit {
            return Err(format!("request frame exceeded {limit} bytes"));
        }
        out.extend_from_slice(available);
        reader.consume(len);
        total += len;
    }
}
