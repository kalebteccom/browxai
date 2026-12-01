//! Pure Windows identity formatting, HWND parsing, UIA control-type mapping,
//! and integrity-level comparison. Compiles and runs unit tests on every OS.

/// Mandatory integrity level RIDs from Win32 `winnt.h`.
pub const INTEGRITY_UNTRUSTED_RID: u32 = 0x0000;
pub const INTEGRITY_LOW_RID: u32 = 0x1000;
pub const INTEGRITY_MEDIUM_RID: u32 = 0x2000;
pub const INTEGRITY_MEDIUM_PLUS_RID: u32 = 0x2100;
pub const INTEGRITY_HIGH_RID: u32 = 0x3000;
pub const INTEGRITY_SYSTEM_RID: u32 = 0x4000;

/// Returns true when the target process runs at a higher integrity level than
/// the helper (UIPI boundary; RFC 0016 section 6.2).
pub fn integrity_is_elevated(helper_rid: u32, target_rid: u32) -> bool {
    target_rid > helper_rid
}

/// Format an AppUserModelID as `aumid:<id>` (RFC 0016 section 2.1).
pub fn format_aumid(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("AppUserModelID is empty.".to_string());
    }
    Ok(format!("aumid:{trimmed}"))
}

/// Normalize a Win32 full executable image path into `path:<drive-letter-path>`.
/// Strips extended-length `\\?\` or `\??\` prefixes and requires a drive letter.
pub fn format_image_path(raw: &str) -> Result<String, String> {
    let mut s = raw.trim();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        s = stripped;
    } else if let Some(stripped) = s.strip_prefix(r"\??\") {
        s = stripped;
    }
    let bytes = s.as_bytes();
    if bytes.len() < 3
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return Err(format!(
            "Windows image path must be a drive-letter path, got '{raw}'."
        ));
    }
    let normalized = s.replace('/', "\\");
    Ok(format!("path:{normalized}"))
}

/// Extract a human-readable display name from a Windows executable path.
pub fn display_name_from_path(raw: &str) -> String {
    let leaf = raw.rsplit(['\\', '/']).next().unwrap_or(raw);
    leaf.strip_suffix(".exe")
        .or_else(|| leaf.strip_suffix(".EXE"))
        .unwrap_or(leaf)
        .to_string()
}

/// Format an HWND as a decimal string (RFC 0016: 64-bit safe, never JSON number).
pub fn format_hwnd(hwnd: usize) -> String {
    hwnd.to_string()
}

/// Parse a decimal string HWND back into an integer handle.
pub fn parse_hwnd(window_id: &str) -> Result<usize, String> {
    let trimmed = window_id.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "Windows windowId must be a decimal HWND string, got '{window_id}'."
        ));
    }
    let val = trimmed
        .parse::<usize>()
        .map_err(|_| format!("Windows windowId '{window_id}' is out of range."))?;
    if val == 0 {
        return Err("Windows windowId must not be 0.".to_string());
    }
    Ok(val)
}

/// Format an `RTL_OSVERSIONINFOW` triple as `<major>.<minor>.<build>`.
pub fn format_windows_version(major: u32, minor: u32, build: u32) -> String {
    format!("{major}.{minor}.{build}")
}

/// Map a UI Automation `UIA_*ControlTypeId` (50000..50040) to the raw Windows
/// role name expected by `src/engine/desktop-roles.ts` (RFC 0016 section 3.1).
pub fn control_type_name(control_type_id: i32) -> &'static str {
    match control_type_id {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        50039 => "SemanticZoom",
        50040 => "AppBar",
        _ => "Custom",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_drive_letter_and_extended_paths() {
        assert_eq!(
            format_image_path(r"\\?\C:\Program Files\App\app.exe").unwrap(),
            r"path:C:\Program Files\App\app.exe"
        );
        assert_eq!(
            format_image_path(r"C:/Tools/demo.exe").unwrap(),
            r"path:C:\Tools\demo.exe"
        );
        assert!(format_image_path(r"\\server\share\app.exe").is_err());
        assert!(format_image_path("relative.exe").is_err());
    }

    #[test]
    fn formats_aumid_and_display_name() {
        assert_eq!(
            format_aumid("Microsoft.WindowsCalculator_8wekyb3d8bbwe!App").unwrap(),
            "aumid:Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"
        );
        assert!(format_aumid("   ").is_err());
        assert_eq!(
            display_name_from_path(r"C:\Windows\System32\notepad.exe"),
            "notepad"
        );
    }

    #[test]
    fn parses_decimal_hwnds_only() {
        assert_eq!(format_hwnd(123456), "123456");
        assert_eq!(parse_hwnd("123456").unwrap(), 123456);
        assert!(parse_hwnd("0x1e240").is_err());
        assert!(parse_hwnd("0").is_err());
        assert!(parse_hwnd("-1").is_err());
        assert!(parse_hwnd("").is_err());
    }

    #[test]
    fn detects_elevated_integrity_levels() {
        assert!(!integrity_is_elevated(
            INTEGRITY_MEDIUM_RID,
            INTEGRITY_MEDIUM_RID
        ));
        assert!(!integrity_is_elevated(
            INTEGRITY_MEDIUM_RID,
            INTEGRITY_LOW_RID
        ));
        assert!(integrity_is_elevated(
            INTEGRITY_MEDIUM_RID,
            INTEGRITY_HIGH_RID
        ));
        assert!(integrity_is_elevated(
            INTEGRITY_MEDIUM_RID,
            INTEGRITY_SYSTEM_RID
        ));
    }

    #[test]
    fn maps_uia_control_type_ids_to_role_names() {
        assert_eq!(control_type_name(50000), "Button");
        assert_eq!(control_type_name(50004), "Edit");
        assert_eq!(control_type_name(50020), "Text");
        assert_eq!(control_type_name(50032), "Window");
        assert_eq!(control_type_name(99999), "Custom");
    }
}
