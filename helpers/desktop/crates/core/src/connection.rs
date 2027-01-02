//! Serves the requests of one client connection, whatever transport carries it.

use std::io::{BufRead, ErrorKind, Write};

use browxai_desktop_protocol::MAX_REQUEST_BYTES;

use crate::{dispatch_line, DesktopBackend};

const MAX_RETAINED_BUF_BYTES: usize = 64 * 1024;

/// Closes the backend when the connection ends, on every way out.
struct CloseOnDrop<'a, B: DesktopBackend>(&'a B);

impl<B: DesktopBackend> Drop for CloseOnDrop<'_, B> {
    fn drop(&mut self) {
        let _ = self.0.close();
    }
}

/// Answer requests until the client disconnects, asks to `close`, or breaks the
/// protocol. The backend is closed by the time this returns.
pub fn serve_connection<B: DesktopBackend, R: BufRead, W: Write>(
    backend: &B,
    reader: &mut R,
    writer: &mut W,
) -> Result<(), String> {
    let _close = CloseOnDrop(backend);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        if buf.capacity() > MAX_RETAINED_BUF_BYTES {
            buf.shrink_to(MAX_RETAINED_BUF_BYTES);
        }
        let n = read_bounded_line(reader, &mut buf, MAX_REQUEST_BYTES)?;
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
fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    out: &mut Vec<u8>,
    limit: usize,
) -> Result<usize, String> {
    let mut total = 0usize;
    loop {
        let available = match reader.fill_buf() {
            Ok(buf) => buf,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("failed to read request: {e}")),
        };
        if available.is_empty() {
            return Ok(total);
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if take > limit - total {
                return Err(format!("request frame exceeded {limit} bytes"));
            }
            out.extend_from_slice(&available[..take]);
            reader.consume(take);
            return Ok(total + take);
        }
        let len = available.len();
        if len > limit - total {
            return Err(format!("request frame exceeded {limit} bytes"));
        }
        out.extend_from_slice(available);
        reader.consume(len);
        total += len;
    }
}

#[cfg(test)]
mod tests {
    use std::io::{self, BufReader, Cursor, Read};

    use super::*;
    use crate::dispatch::tests::DummyBackend;

    const PRESS: &str = concat!(
        r#"{"jsonrpc":"2.0","id":1,"method":"pointer","params":{"#,
        r#""target":{"pid":1,"windowId":"2"},"#,
        r#""event":{"kind":"down","at":{"x":1,"y":1},"button":"left"}}}"#,
        "\n"
    );
    const CLOSE: &str = concat!(r#"{"jsonrpc":"2.0","id":2,"method":"close"}"#, "\n");

    struct FailingReader;

    impl Read for FailingReader {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("reset"))
        }
    }

    /// Keeps whether the button was down at each answer.
    struct Client<'a> {
        backend: &'a DummyBackend,
        gone: bool,
        down_at_answer: Vec<bool>,
    }

    impl Write for Client<'_> {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            if self.gone {
                return Err(io::Error::other("closed"));
            }
            self.down_at_answer.push(self.backend.holds_button.get());
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// Press a button, then send `rest`. Gives the outcome and the button at each answer.
    fn press_then(
        backend: &DummyBackend,
        rest: impl Read,
        gone: bool,
    ) -> (Result<(), String>, Vec<bool>) {
        let mut reader = BufReader::new(Cursor::new(PRESS).chain(rest));
        let mut client = Client {
            backend,
            gone,
            down_at_answer: Vec::new(),
        };
        let outcome = serve_connection(backend, &mut reader, &mut client);
        (outcome, client.down_at_answer)
    }

    /// A connection that ends with `rest`, and with `error` if that is one.
    #[track_caller]
    fn assert_releases(rest: impl Read, gone: bool, error: Option<&str>) {
        let backend = DummyBackend::default();
        let (outcome, down_at_answer) = press_then(&backend, rest, gone);
        match error {
            None => assert_eq!(outcome, Ok(())),
            Some(part) => {
                let err = outcome.expect_err("must fail");
                assert!(err.contains(part), "got: {err}");
            }
        }
        assert_eq!(down_at_answer, vec![true; usize::from(!gone)]);
        assert!(!backend.holds_button.get());
        assert_eq!(backend.closes.get(), 1);
    }

    #[test]
    fn every_end_of_a_connection_releases_the_held_button() {
        let too_long = u64::try_from(MAX_REQUEST_BYTES).unwrap() + 1;
        assert_releases(io::empty(), false, None);
        assert_releases(FailingReader, false, Some("failed to read"));
        assert_releases(io::repeat(b'a').take(too_long), false, Some("exceeded"));
        assert_releases(Cursor::new(b"\xff\n"), false, Some("non-UTF-8"));
        assert_releases(io::empty(), true, Some("failed to write"));
    }

    #[test]
    fn a_close_request_releases_the_held_button_before_its_answer() {
        let backend = DummyBackend::default();
        let (outcome, down_at_answer) = press_then(&backend, Cursor::new(CLOSE), false);
        assert_eq!(outcome, Ok(()));
        assert_eq!(down_at_answer, [true, false]);
        assert_eq!(backend.closes.get(), 2);
    }

    struct InterruptOnceReader {
        interrupted: bool,
        inner: Cursor<Vec<u8>>,
    }

    impl Read for InterruptOnceReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if !self.interrupted {
                self.interrupted = true;
                return Err(io::Error::new(ErrorKind::Interrupted, "retry"));
            }
            self.inner.read(buf)
        }
    }

    #[test]
    fn read_bounded_line_handles_within_exact_over_and_eof() {
        let read = |input: &[u8], limit| {
            let mut out = Vec::new();
            read_bounded_line(&mut BufReader::new(input), &mut out, limit).map(|n| (n, out))
        };
        assert_eq!(read(b"abc\n", 8), Ok((4, b"abc\n".to_vec())));
        assert_eq!(read(b"abcd\n", 5), Ok((5, b"abcd\n".to_vec())));
        assert_eq!(read(b"abc", 5), Ok((3, b"abc".to_vec())));
        for over in [b"abcdef\n".as_slice(), b"abcdef"] {
            let err = read(over, 5).expect_err("must reject");
            assert!(err.contains("exceeded 5 bytes"), "got: {err}");
        }
    }

    #[test]
    fn read_bounded_line_retries_interrupted() {
        let mut out = Vec::new();
        let mut interrupted = BufReader::new(InterruptOnceReader {
            interrupted: false,
            inner: Cursor::new(b"hi\n".to_vec()),
        });
        assert_eq!(read_bounded_line(&mut interrupted, &mut out, 16), Ok(3));
        assert_eq!(out, b"hi\n");
    }
}
