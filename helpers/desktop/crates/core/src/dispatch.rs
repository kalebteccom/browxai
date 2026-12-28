//! Line-oriented JSON-RPC 2.0 dispatcher over any `DesktopBackend`.

use serde::de::DeserializeOwned;
use serde_json::Value;

use browxai_desktop_protocol::{
    encode_frame, ActParams, FindParams, HelloParams, HitTestParams, HumanIdleResult,
    IdentityParams, KeysParams, PidParams, PointerParams, QuitParams, RpcRequest, RpcResponse,
    ScrollParams, SetValueParams, TextParams, TreeParams, WindowIdParams, RPC_ERR_INTERNAL,
    RPC_ERR_INVALID_PARAMS, RPC_ERR_INVALID_REQUEST, RPC_ERR_METHOD_NOT_FOUND, RPC_ERR_PARSE,
};

use crate::{DesktopBackend, HelperError};

fn parse_params<T: DeserializeOwned>(id: u64, params: Value) -> Result<T, RpcResponse> {
    serde_json::from_value(params).map_err(|err| {
        RpcResponse::rpc_error(
            id,
            RPC_ERR_INVALID_PARAMS,
            format!("invalid params: {err}"),
            None,
        )
    })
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
            return (
                encode_frame(&resp).unwrap_or_else(|_| "\n".to_string()),
                false,
            );
        }
    };

    if req.jsonrpc != "2.0" {
        let resp = RpcResponse::rpc_error(
            req.id,
            RPC_ERR_INVALID_REQUEST,
            "jsonrpc must be \"2.0\"",
            None,
        );
        return (
            encode_frame(&resp).unwrap_or_else(|_| "\n".to_string()),
            false,
        );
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
            Ok(p) => to_response(id, backend.launch(&p.identity)),
            Err(r) => r,
        },
        "quit" => match parse_params::<QuitParams>(id, req.params) {
            Ok(p) => to_response(id, backend.quit(&p.identity, p.pid).map(|()| Value::Null)),
            Err(r) => r,
        },
        "windows" => match parse_params::<PidParams>(id, req.params) {
            Ok(p) => to_response(id, backend.windows(p.pid)),
            Err(r) => r,
        },
        "focusWindow" => match parse_params::<WindowIdParams>(id, req.params) {
            Ok(p) => to_response(id, backend.focus_window(&p.window_id).map(|()| Value::Null)),
            Err(r) => r,
        },
        "tree" => match parse_params::<TreeParams>(id, req.params) {
            Ok(p) => to_response(id, backend.tree(p.pid, &p.window_id, &p.budget)),
            Err(r) => r,
        },
        "find" => match parse_params::<FindParams>(id, req.params) {
            Ok(p) => to_response(id, backend.find(&p.query)),
            Err(r) => r,
        },
        "act" => match parse_params::<ActParams>(id, req.params) {
            Ok(p) => to_response(id, backend.act(&p.path, p.action).map(|()| Value::Null)),
            Err(r) => r,
        },
        "setValue" => match parse_params::<SetValueParams>(id, req.params) {
            Ok(p) => to_response(
                id,
                backend.set_value(&p.path, &p.text).map(|()| Value::Null),
            ),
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
            Ok(p) => to_response(id, backend.keys(&p.target, &p.chord).map(|()| Value::Null)),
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

    (
        encode_frame(&response).unwrap_or_else(|_| "\n".to_string()),
        should_close,
    )
}

#[cfg(test)]
mod tests {
    use browxai_desktop_protocol::{
        DesktopApp, DesktopCaptureResult, DesktopElementAction, DesktopElementPath,
        DesktopForeground, DesktopHello, DesktopHit, DesktopInputTarget, DesktopKeyChord,
        DesktopMatch, DesktopPermissions, DesktopPlatform, DesktopPointerEvent, DesktopQuery,
        DesktopTree, DesktopTreeBudget, DesktopWindow, NativePoint, TextResult,
        DESKTOP_FOCUS_MOVED, DESKTOP_PROTOCOL_VERSION, RPC_ERR_METHOD_NOT_FOUND, RPC_ERR_REFUSED,
    };

    use super::*;
    use crate::HelperResult;

    struct DummyBackend;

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
        fn pointer(&self, _: &DesktopInputTarget, _: &DesktopPointerEvent) -> HelperResult<()> {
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
    }

    #[test]
    fn dispatches_hello_and_close() {
        let (out, close) = dispatch_line(
            &DummyBackend,
            r#"{"jsonrpc":"2.0","id":1,"method":"hello","params":{"protocol":1}}"#,
        );
        assert!(!close);
        let resp: RpcResponse = serde_json::from_str(&out).unwrap();
        assert!(matches!(resp, RpcResponse::Ok { id: 1, .. }));

        let (out, close) = dispatch_line(
            &DummyBackend,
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
            &DummyBackend,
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
    fn rejects_unknown_method() {
        let (out, _) = dispatch_line(
            &DummyBackend,
            r#"{"jsonrpc":"2.0","id":3,"method":"nope","params":{}}"#,
        );
        let resp: RpcResponse = serde_json::from_str(&out).unwrap();
        let RpcResponse::Err { error, .. } = resp else {
            panic!("expected error");
        };
        assert_eq!(error.code, RPC_ERR_METHOD_NOT_FOUND);
    }
}
