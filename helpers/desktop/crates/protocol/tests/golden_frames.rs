use std::path::PathBuf;

use browxai_desktop_protocol::{
    DesktopApp, DesktopCaptureResult, DesktopElementPath, DesktopHello, DesktopPlatform,
    DesktopTree, PermissionState, RpcResponse, DESKTOP_FOCUS_MOVED, DESKTOP_HUMAN_ACTIVE,
    DESKTOP_POINT_NOT_IN_TARGET, DESKTOP_TARGET_NOT_FRONTMOST, RPC_ERR_REFUSED,
};

fn golden(name: &str) -> String {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("golden");
    path.push(name);
    std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()))
}

#[test]
fn decodes_hello_golden() {
    let resp: RpcResponse = serde_json::from_str(&golden("hello-response.json")).unwrap();
    let RpcResponse::Ok { id, result, .. } = resp else {
        panic!("expected ok response");
    };
    assert_eq!(id, 1);
    let hello: DesktopHello = serde_json::from_value(result).unwrap();
    assert_eq!(hello.protocol, 1);
    assert_eq!(hello.platform, DesktopPlatform::Linux);
    assert_eq!(
        hello.permissions.accessibility,
        PermissionState::NotApplicable
    );
    assert!(!hello.stopped);
}

#[test]
fn decodes_apps_golden() {
    let resp: RpcResponse = serde_json::from_str(&golden("apps-response.json")).unwrap();
    let RpcResponse::Ok { result, .. } = resp else {
        panic!("expected ok response");
    };
    let apps: Vec<DesktopApp> = serde_json::from_value(result).unwrap();
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].identity, "exe:/usr/bin/python3");
    assert!(apps[0].frontmost);
}

#[test]
fn decodes_launch_golden_with_started() {
    let resp: RpcResponse = serde_json::from_str(&golden("launch-response.json")).unwrap();
    let RpcResponse::Ok { result, .. } = resp else {
        panic!("expected ok response");
    };
    let app: DesktopApp = serde_json::from_value(result).unwrap();
    assert_eq!(app.started, Some(true));
}

#[test]
fn app_without_started_decodes_and_encodes_without_it() {
    let json = r#"{"identity":"exe:/usr/bin/a","pid":1,"name":"a","frontmost":false}"#;
    let app: DesktopApp = serde_json::from_str(json).unwrap();
    assert_eq!(app.started, None);
    assert!(!serde_json::to_string(&app).unwrap().contains("started"));
}

#[test]
fn decodes_tree_golden() {
    let resp: RpcResponse = serde_json::from_str(&golden("tree-response.json")).unwrap();
    let RpcResponse::Ok { result, .. } = resp else {
        panic!("expected ok response");
    };
    let tree: DesktopTree = serde_json::from_value(result).unwrap();
    assert_eq!(tree.nodes, 3);
    assert_eq!(tree.root.children.len(), 2);
    assert!(tree.root.children[1].secure);
    assert_eq!(tree.root.children[1].value.as_deref(), Some("<secure>"));
}

#[test]
fn decodes_capture_golden() {
    let resp: RpcResponse = serde_json::from_str(&golden("capture-response.json")).unwrap();
    let RpcResponse::Ok { result, .. } = resp else {
        panic!("expected ok response");
    };
    let cap: DesktopCaptureResult = serde_json::from_value(result).unwrap();
    assert_eq!(cap.width, 1);
    assert_eq!(cap.height, 1);
    assert!(!cap.png_base64.is_empty());
}

#[test]
fn decodes_refusal_goldens() {
    let cases = [
        ("refusal-focus-moved.json", DESKTOP_FOCUS_MOVED, Some(32u64)),
        (
            "refusal-not-frontmost.json",
            DESKTOP_TARGET_NOT_FRONTMOST,
            None,
        ),
        (
            "refusal-point-not-in-target.json",
            DESKTOP_POINT_NOT_IN_TARGET,
            None,
        ),
        ("refusal-human-active.json", DESKTOP_HUMAN_ACTIVE, None),
    ];
    for (file, expected_code, expected_sent) in cases {
        let resp: RpcResponse = serde_json::from_str(&golden(file)).unwrap();
        let RpcResponse::Err { error, .. } = resp else {
            panic!("{file}: expected error response");
        };
        assert_eq!(error.code, RPC_ERR_REFUSED);
        let data = error.data.expect("error.data present");
        assert_eq!(
            data.get("code").and_then(|v| v.as_str()),
            Some(expected_code)
        );
        if let Some(sent) = expected_sent {
            assert_eq!(data.get("sent").and_then(|v| v.as_u64()), Some(sent));
        }
    }
}

#[test]
fn element_path_carries_role_and_label_when_sent() {
    let json = r#"{"pid":1,"windowId":"7","indexPath":[0,2],"role":"button","label":"Save"}"#;
    let path: DesktopElementPath = serde_json::from_str(json).unwrap();
    assert_eq!(path.role.as_deref(), Some("button"));
    assert_eq!(path.label.as_deref(), Some("Save"));
    assert_eq!(serde_json::to_string(&path).unwrap(), json);

    let bare = r#"{"pid":1,"windowId":"7","indexPath":[]}"#;
    let path: DesktopElementPath = serde_json::from_str(bare).unwrap();
    assert!(path.role.is_none() && path.label.is_none());
}
