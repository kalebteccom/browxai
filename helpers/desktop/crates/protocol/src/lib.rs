//! Newline-delimited JSON-RPC 2.0 frames and method table for the browxai
//! desktop helper protocol (RFC 0016 section 1.3).

pub mod codes;
pub mod types;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub use codes::*;
pub use types::*;

/// Protocol version spoken by both the daemon and the native helper.
pub const DESKTOP_PROTOCOL_VERSION: u32 = 1;

/// Maximum wire frame size in bytes (64 MiB). Matches `MAX_FRAME_BYTES` in TS.
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// Maximum inbound JSON-RPC request frame size in bytes (4 MiB).
pub const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;

/// Complete list of RPC methods supported by the protocol.
pub const DESKTOP_METHODS: &[&str] = &[
    "hello",
    "requestPermissions",
    "apps",
    "launch",
    "quit",
    "windows",
    "focusWindow",
    "tree",
    "find",
    "act",
    "setValue",
    "pointer",
    "keys",
    "text",
    "scroll",
    "frontmost",
    "hitTest",
    "captureWindow",
    "humanIdleMs",
    "close",
];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcRequest {
    pub jsonrpc: String,
    pub id: u64,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcErrorObject {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RpcResponse {
    Ok {
        jsonrpc: String,
        id: u64,
        result: Value,
    },
    Err {
        jsonrpc: String,
        id: u64,
        error: RpcErrorObject,
    },
}

impl RpcResponse {
    pub fn ok<T: Serialize>(id: u64, result: T) -> Result<Self, serde_json::Error> {
        Ok(Self::Ok {
            jsonrpc: "2.0".to_string(),
            id,
            result: serde_json::to_value(result)?,
        })
    }

    pub fn rpc_error(id: u64, code: i32, message: impl Into<String>, data: Option<Value>) -> Self {
        Self::Err {
            jsonrpc: "2.0".to_string(),
            id,
            error: RpcErrorObject {
                code,
                message: message.into(),
                data,
            },
        }
    }

    pub fn refusal(
        id: u64,
        refusal_code: &str,
        detail: impl Into<String>,
        extra: Option<Map<String, Value>>,
    ) -> Self {
        let mut map = extra.unwrap_or_default();
        map.insert("code".to_string(), Value::String(refusal_code.to_string()));
        let detail_str = detail.into();
        let prefix = format!("{refusal_code}: ");
        let message = if detail_str.starts_with(&prefix) {
            detail_str
        } else {
            format!("{prefix}{detail_str}")
        };
        Self::rpc_error(id, RPC_ERR_REFUSED, message, Some(Value::Object(map)))
    }
}

/// Request param structs for typed decoding on the helper side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelloParams {
    pub protocol: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdentityParams {
    pub identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuitParams {
    pub identity: String,
    /// Quit only this process. Absent: every instance of the identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PidParams {
    pub pid: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowIdParams {
    pub window_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeParams {
    pub pid: u32,
    pub window_id: String,
    pub budget: DesktopTreeBudget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindParams {
    pub query: DesktopQuery,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActParams {
    pub path: DesktopElementPath,
    pub action: DesktopElementAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetValueParams {
    pub path: DesktopElementPath,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointerParams {
    pub target: DesktopInputTarget,
    pub event: DesktopPointerEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeysParams {
    pub target: DesktopInputTarget,
    pub chord: DesktopKeyChord,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextParams {
    pub target: DesktopInputTarget,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScrollParams {
    pub target: DesktopInputTarget,
    pub at: NativePoint,
    pub dx: f64,
    pub dy: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HitTestParams {
    pub point: NativePoint,
}

/// Encode a single JSON-RPC frame terminated by `\n`.
pub fn encode_frame<T: Serialize>(frame: &T) -> Result<String, serde_json::Error> {
    let mut s = serde_json::to_string(frame)?;
    s.push('\n');
    if s.len() > MAX_FRAME_BYTES {
        return Err(serde_json::Error::io(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("encoded frame exceeded {MAX_FRAME_BYTES} bytes"),
        )));
    }
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_limit_is_bounded_by_frame_limit() {
        const _: () = assert!(MAX_REQUEST_BYTES <= MAX_FRAME_BYTES);
        assert_eq!(MAX_REQUEST_BYTES, 4 * 1024 * 1024);
    }

    #[test]
    fn encode_frame_appends_newline_and_rejects_oversized_frame() {
        let small = encode_frame(&"ok").expect("small frame encodes");
        assert_eq!(small, "\"ok\"\n");

        let oversized = "a".repeat(MAX_FRAME_BYTES);
        let err = encode_frame(&oversized).expect_err("oversized frame must fail");
        assert!(err.to_string().contains("exceeded"), "got: {err}");
    }
}
