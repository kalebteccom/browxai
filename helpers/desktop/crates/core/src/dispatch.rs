//! Line-oriented JSON-RPC 2.0 dispatcher over any `DesktopBackend`.

use serde::de::DeserializeOwned;
use serde_json::Value;

use browxai_desktop_protocol::{
    encode_frame, ActParams, FindParams, HelloParams, HitTestParams, HumanIdleResult,
    IdentityParams, KeysParams, PidParams, PointerParams, QuitParams, RpcRequest, RpcResponse,
    ScrollParams, SetValueParams, TextParams, TreeParams, WindowIdParams, RPC_ERR_INTERNAL,
    RPC_ERR_INVALID_PARAMS, RPC_ERR_INVALID_REQUEST, RPC_ERR_METHOD_NOT_FOUND, RPC_ERR_PARSE,
};

use crate::{budget, DesktopBackend, HelperError};

const MAX_KEY_MODIFIERS: usize = 16;

fn invalid_params(id: u64, message: impl Into<String>) -> RpcResponse {
    RpcResponse::rpc_error(id, RPC_ERR_INVALID_PARAMS, message, None)
}

fn validate_identity(id: u64, identity: &str, allow_empty: bool) -> Result<(), RpcResponse> {
    if !allow_empty && identity.is_empty() {
        return Err(invalid_params(
            id,
            "invalid params: identity must not be empty",
        ));
    }
    if identity.chars().any(char::is_control) {
        return Err(invalid_params(
            id,
            "invalid params: identity must not contain control characters",
        ));
    }
    Ok(())
}

fn validate_nonzero_pid(id: u64, pid: u32) -> Result<(), RpcResponse> {
    if pid == 0 {
        return Err(invalid_params(
            id,
            "invalid params: pid must be greater than 0",
        ));
    }
    Ok(())
}

fn validate_index_path(id: u64, index_path: &[u32]) -> Result<(), RpcResponse> {
    let max_depth = budget::HARD_MAX_DEPTH as usize;
    if index_path.len() > max_depth {
        return Err(invalid_params(
            id,
            format!("invalid params: indexPath length exceeds maximum depth ({max_depth})"),
        ));
    }
    Ok(())
}

fn fallback_internal_error_frame(id: u64) -> String {
    format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{id},\"error\":{{\"code\":{RPC_ERR_INTERNAL},\"message\":\"failed to encode response frame\"}}}}\n"
    )
}

fn encode_response(id: u64, resp: &RpcResponse) -> String {
    encode_frame(resp).unwrap_or_else(|_| fallback_internal_error_frame(id))
}

fn parse_params<T: DeserializeOwned>(id: u64, params: Value) -> Result<T, RpcResponse> {
    serde_json::from_value(params)
        .map_err(|err| invalid_params(id, format!("invalid params: {err}")))
}

fn to_response<T: serde::Serialize>(id: u64, res: Result<T, HelperError>) -> RpcResponse {
    match res {
        Ok(value) => RpcResponse::ok(id, value).unwrap_or_else(|err| {
            RpcResponse::rpc_error(
                id,
                RPC_ERR_INTERNAL,
                format!("failed to serialize result: {err}"),
                None,
            )
        }),
        Err(err) => RpcResponse::refusal(id, &err.code, err.message, err.extra),
    }
}

/// Dispatch one JSON-RPC request line against `backend`.
/// Returns `(encoded_response_line, should_close)`.
pub fn dispatch_line<B: DesktopBackend>(backend: &B, line: &str) -> (String, bool) {
    let req: RpcRequest = match serde_json::from_str(line) {
        Ok(req) => req,
        Err(err) => {
            let resp =
                RpcResponse::rpc_error(0, RPC_ERR_PARSE, format!("parse error: {err}"), None);
            return (encode_response(0, &resp), false);
        }
    };

    if req.jsonrpc != "2.0" {
        let resp = RpcResponse::rpc_error(
            req.id,
            RPC_ERR_INVALID_REQUEST,
            "jsonrpc must be \"2.0\"",
            None,
        );
        return (encode_response(req.id, &resp), false);
    }

    let id = req.id;
    let mut should_close = false;
    let response = match req.method.as_str() {
        "hello" => match parse_params::<HelloParams>(id, req.params) {
            Ok(p) => to_response(id, backend.hello(p.protocol)),
            Err(r) => r,
        },
        "requestPermissions" => to_response(id, backend.request_permissions()),
        "apps" => to_response(id, backend.apps()),
        "launch" => match parse_params::<IdentityParams>(id, req.params) {
            Ok(p) => match validate_identity(id, &p.identity, false) {
                Ok(()) => to_response(id, backend.launch(&p.identity)),
                Err(r) => r,
            },
            Err(r) => r,
        },
        "quit" => match parse_params::<QuitParams>(id, req.params) {
            Ok(p) => {
                let valid = validate_identity(id, &p.identity, true).and_then(|()| match p.pid {
                    Some(pid) => validate_nonzero_pid(id, pid),
                    None => Ok(()),
                });
                match valid {
                    Ok(()) => {
                        to_response(id, backend.quit(&p.identity, p.pid).map(|()| Value::Null))
                    }
                    Err(r) => r,
                }
            }
            Err(r) => r,
        },
        "windows" => match parse_params::<PidParams>(id, req.params) {
            Ok(p) => match validate_nonzero_pid(id, p.pid) {
                Ok(()) => to_response(id, backend.windows(p.pid)),
                Err(r) => r,
            },
            Err(r) => r,
        },
        "focusWindow" => match parse_params::<WindowIdParams>(id, req.params) {
            Ok(p) => to_response(id, backend.focus_window(&p.window_id).map(|()| Value::Null)),
            Err(r) => r,
        },
        "tree" => match parse_params::<TreeParams>(id, req.params) {
            Ok(p) => match validate_nonzero_pid(id, p.pid) {
                Ok(()) => to_response(id, backend.tree(p.pid, &p.window_id, &p.budget)),
                Err(r) => r,
            },
            Err(r) => r,
        },
        "find" => match parse_params::<FindParams>(id, req.params) {
            Ok(p) => match validate_nonzero_pid(id, p.query.pid) {
                Ok(()) => to_response(id, backend.find(&p.query)),
                Err(r) => r,
            },
            Err(r) => r,
        },
        "act" => match parse_params::<ActParams>(id, req.params) {
            Ok(p) => match validate_index_path(id, &p.path.index_path) {
                Ok(()) => to_response(id, backend.act(&p.path, p.action).map(|()| Value::Null)),
                Err(r) => r,
            },
            Err(r) => r,
        },
        "setValue" => match parse_params::<SetValueParams>(id, req.params) {
            Ok(p) => match validate_index_path(id, &p.path.index_path) {
                Ok(()) => to_response(
                    id,
                    backend.set_value(&p.path, &p.text).map(|()| Value::Null),
                ),
                Err(r) => r,
            },
            Err(r) => r,
        },
        "pointer" => match parse_params::<PointerParams>(id, req.params) {
            Ok(p) => to_response(
                id,
                backend.pointer(&p.target, &p.event).map(|()| Value::Null),
            ),
            Err(r) => r,
        },
        "keys" => match parse_params::<KeysParams>(id, req.params) {
            Ok(p) => {
                if p.chord.modifiers.len() > MAX_KEY_MODIFIERS {
                    invalid_params(
                        id,
                        format!(
                            "invalid params: chord modifiers length exceeds {MAX_KEY_MODIFIERS}"
                        ),
                    )
                } else {
                    to_response(id, backend.keys(&p.target, &p.chord).map(|()| Value::Null))
                }
            }
            Err(r) => r,
        },
        "text" => match parse_params::<TextParams>(id, req.params) {
            Ok(p) => to_response(id, backend.text(&p.target, &p.text)),
            Err(r) => r,
        },
        "scroll" => match parse_params::<ScrollParams>(id, req.params) {
            Ok(p) => to_response(
                id,
                backend
                    .scroll(&p.target, p.at, p.dx, p.dy)
                    .map(|()| Value::Null),
            ),
            Err(r) => r,
        },
        "frontmost" => to_response(id, backend.frontmost()),
        "hitTest" => match parse_params::<HitTestParams>(id, req.params) {
            Ok(p) => to_response(id, backend.hit_test(p.point)),
            Err(r) => r,
        },
        "captureWindow" => match parse_params::<WindowIdParams>(id, req.params) {
            Ok(p) => to_response(id, backend.capture_window(&p.window_id)),
            Err(r) => r,
        },
        "humanIdleMs" => to_response(id, backend.human_idle_ms().map(|ms| HumanIdleResult { ms })),
        "close" => {
            should_close = true;
            to_response(id, backend.close().map(|()| Value::Null))
        }
        other => RpcResponse::rpc_error(
            id,
            RPC_ERR_METHOD_NOT_FOUND,
            format!("unknown method: {other}"),
            None,
        ),
    };

    (encode_response(id, &response), should_close)
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::Cell;

    use browxai_desktop_protocol::{
        DesktopApp, DesktopCaptureResult, DesktopElementAction, DesktopElementPath,
        DesktopForeground, DesktopHello, DesktopHit, DesktopInputTarget, DesktopKeyChord,
        DesktopMatch, DesktopPermissions, DesktopPlatform, DesktopPointerEvent, DesktopPointerKind,
        DesktopQuery, DesktopTree, DesktopTreeBudget, DesktopWindow, NativePoint, TextResult,
        DESKTOP_FOCUS_MOVED, DESKTOP_PROTOCOL_VERSION, RPC_ERR_METHOD_NOT_FOUND, RPC_ERR_REFUSED,
    };

    use super::*;
    use crate::HelperResult;

    /// Holds a button from a `Down` to an `Up` or a close.
    #[derive(Default)]
    pub(crate) struct DummyBackend {
        pub(crate) holds_button: Cell<bool>,
        pub(crate) closes: Cell<usize>,
    }

    impl DesktopBackend for DummyBackend {
        fn hello(&self, client_protocol: u32) -> HelperResult<DesktopHello> {
            if client_protocol != DESKTOP_PROTOCOL_VERSION {
                return Err(HelperError::protocol_mismatch(
                    client_protocol,
                    DESKTOP_PROTOCOL_VERSION,
                ));
            }
            Ok(DesktopHello {
                protocol: DESKTOP_PROTOCOL_VERSION,
                helper_version: "0.1.0".into(),
                platform: DesktopPlatform::Linux,
                os_version: "test".into(),
                permissions: DesktopPermissions::NOT_APPLICABLE,
                stopped: false,
            })
        }
        fn apps(&self) -> HelperResult<Vec<DesktopApp>> {
            Ok(Vec::new())
        }
        fn launch(&self, _: &str) -> HelperResult<DesktopApp> {
            Err(HelperError::not_built("no launch"))
        }
        fn quit(&self, _: &str, _: Option<u32>) -> HelperResult<()> {
            Err(HelperError::not_built("no quit"))
        }
        fn windows(&self, _: u32) -> HelperResult<Vec<DesktopWindow>> {
            Ok(Vec::new())
        }
        fn focus_window(&self, _: &str) -> HelperResult<()> {
            Err(HelperError::not_built("no focus"))
        }
        fn tree(&self, _: u32, _: &str, _: &DesktopTreeBudget) -> HelperResult<DesktopTree> {
            Err(HelperError::not_built("no tree"))
        }
        fn find(&self, _: &DesktopQuery) -> HelperResult<Vec<DesktopMatch>> {
            Ok(Vec::new())
        }
        fn act(&self, _: &DesktopElementPath, _: DesktopElementAction) -> HelperResult<()> {
            Ok(())
        }
        fn set_value(&self, _: &DesktopElementPath, _: &str) -> HelperResult<()> {
            Ok(())
        }
        fn pointer(&self, _: &DesktopInputTarget, event: &DesktopPointerEvent) -> HelperResult<()> {
            match event.kind {
                DesktopPointerKind::Down => self.holds_button.set(true),
                DesktopPointerKind::Up => self.holds_button.set(false),
                _ => {}
            }
            Ok(())
        }
        fn keys(&self, _: &DesktopInputTarget, _: &DesktopKeyChord) -> HelperResult<()> {
            Ok(())
        }
        fn text(&self, _: &DesktopInputTarget, _: &str) -> HelperResult<TextResult> {
            Err(HelperError::focus_moved(32))
        }
        fn scroll(
            &self,
            _: &DesktopInputTarget,
            _: NativePoint,
            _: f64,
            _: f64,
        ) -> HelperResult<()> {
            Ok(())
        }
        fn frontmost(&self) -> HelperResult<DesktopForeground> {
            Ok(DesktopForeground {
                pid: 1,
                identity: None,
                focused_window_id: None,
            })
        }
        fn hit_test(&self, _: NativePoint) -> HelperResult<DesktopHit> {
            Ok(DesktopHit {
                pid: 1,
                window_id: None,
                role: None,
            })
        }
        fn capture_window(&self, _: &str) -> HelperResult<DesktopCaptureResult> {
            Err(HelperError::not_built("no capture"))
        }
        fn human_idle_ms(&self) -> HelperResult<u64> {
            Ok(5000)
        }
        fn close(&self) -> HelperResult<()> {
            self.holds_button.set(false);
            self.closes.set(self.closes.get() + 1);
            Ok(())
        }
    }

    #[test]
    fn dispatches_hello_and_close() {
        let (out, close) = dispatch_line(
            &DummyBackend::default(),
            r#"{"jsonrpc":"2.0","id":1,"method":"hello","params":{"protocol":1}}"#,
        );
        assert!(!close);
        let resp: RpcResponse = serde_json::from_str(&out).unwrap();
        assert!(matches!(resp, RpcResponse::Ok { id: 1, .. }));

        let (out, close) = dispatch_line(
            &DummyBackend::default(),
            r#"{"jsonrpc":"2.0","id":2,"method":"close","params":{}}"#,
        );
        assert!(close);
        let resp: RpcResponse = serde_json::from_str(&out).unwrap();
        assert!(matches!(
            resp,
            RpcResponse::Ok {
                id: 2,
                result: Value::Null,
                ..
            }
        ));
    }

    #[test]
    fn encodes_refusal_with_extra_sent_field() {
        let (out, close) = dispatch_line(
            &DummyBackend::default(),
            r#"{"jsonrpc":"2.0","id":9,"method":"text","params":{"target":{"pid":1,"windowId":"2"},"text":"hello"}}"#,
        );
        assert!(!close);
        let resp: RpcResponse = serde_json::from_str(&out).unwrap();
        let RpcResponse::Err { error, .. } = resp else {
            panic!("expected refusal");
        };
        assert_eq!(error.code, RPC_ERR_REFUSED);
        let data = error.data.unwrap();
        assert_eq!(data["code"], DESKTOP_FOCUS_MOVED);
        assert_eq!(data["sent"], 32);
    }

    #[test]
    fn with_sent_adds_the_count_once() {
        let sent = |e: &HelperError| e.extra.as_ref().unwrap()["sent"].clone();
        let partial = HelperError::secure_field().with_sent(32);
        assert_eq!(sent(&partial), 32);
        assert!(partial
            .message
            .ends_with("32 code units were typed before that."));
        let none = HelperError::secure_field().with_sent(0);
        assert_eq!(sent(&none), 0);
        assert_eq!(none.message, HelperError::secure_field().message);
        let moved = HelperError::focus_moved(7).with_sent(9);
        assert_eq!(sent(&moved), 7);
        assert_eq!(moved.message, HelperError::focus_moved(7).message);
    }

    #[test]
    fn rejects_unknown_method() {
        let (out, _) = dispatch_line(
            &DummyBackend::default(),
            r#"{"jsonrpc":"2.0","id":3,"method":"nope","params":{}}"#,
        );
        let resp: RpcResponse = serde_json::from_str(&out).unwrap();
        let RpcResponse::Err { error, .. } = resp else {
            panic!("expected error");
        };
        assert_eq!(error.code, RPC_ERR_METHOD_NOT_FOUND);
    }

    #[test]
    fn rejects_invalid_params_across_methods() {
        let deep_path = vec![0u32; budget::HARD_MAX_DEPTH as usize + 1];
        let too_many_mods = vec!["shift"; MAX_KEY_MODIFIERS + 1];
        let cases = [
            r#"{"jsonrpc":"2.0","id":10,"method":"quit","params":{"identity":"app","pid":0}}"#
                .to_string(),
            r#"{"jsonrpc":"2.0","id":11,"method":"quit","params":{"identity":"bad\u0000id"}}"#
                .to_string(),
            r#"{"jsonrpc":"2.0","id":12,"method":"windows","params":{"pid":0}}"#.to_string(),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tree",
                "params": {
                    "pid": 0,
                    "windowId": "1",
                    "budget": {
                        "maxNodes": 10,
                        "maxDepth": 2,
                        "maxMs": 100,
                        "includeHidden": false,
                        "scope": "window",
                    }
                }
            })
            .to_string(),
            r#"{"jsonrpc":"2.0","id":14,"method":"find","params":{"query":{"pid":0}}}"#.to_string(),
            r#"{"jsonrpc":"2.0","id":15,"method":"launch","params":{"identity":""}}"#.to_string(),
            r#"{"jsonrpc":"2.0","id":16,"method":"launch","params":{"identity":"app\nname"}}"#
                .to_string(),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": 17,
                "method": "act",
                "params": {
                    "path": { "pid": 1, "windowId": "1", "indexPath": deep_path },
                    "action": "press",
                }
            })
            .to_string(),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": 18,
                "method": "setValue",
                "params": {
                    "path": { "pid": 1, "windowId": "1", "indexPath": deep_path },
                    "text": "hi",
                }
            })
            .to_string(),
            serde_json::json!({
                "jsonrpc": "2.0",
                "id": 19,
                "method": "keys",
                "params": {
                    "target": { "pid": 1, "windowId": "1" },
                    "chord": { "key": "a", "modifiers": too_many_mods },
                }
            })
            .to_string(),
        ];

        for line in cases {
            let (out, close) = dispatch_line(&DummyBackend::default(), &line);
            assert!(!close);
            let resp: RpcResponse = serde_json::from_str(&out).expect("valid json-rpc response");
            let RpcResponse::Err { error, .. } = resp else {
                panic!("expected invalid params error for {line}");
            };
            assert_eq!(error.code, RPC_ERR_INVALID_PARAMS, "for {line}");
        }
    }

    #[test]
    fn fallback_frame_is_valid_json_rpc_preserving_id() {
        let frame = fallback_internal_error_frame(42);
        assert!(frame.ends_with('\n'));
        assert_ne!(frame, "\n");
        let resp: RpcResponse = serde_json::from_str(&frame).expect("valid json-rpc fallback");
        let RpcResponse::Err { id, error, .. } = resp else {
            panic!("expected error response");
        };
        assert_eq!(id, 42);
        assert_eq!(error.code, RPC_ERR_INTERNAL);
    }
}
