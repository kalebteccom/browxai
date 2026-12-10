#nullable enable

using System;

namespace Browxai.Platform.Windows;

/// <summary>
/// Strict <c>NOTIFYICON_VERSION_4</c> callback message validator (RFC 0028 W2d security item 7).
/// Under <c>NOTIFYICON_VERSION_4</c>, <c>LOWORD(lParam)</c> carries the notification event and
/// <c>HIWORD(lParam)</c> carries the registered icon ID (<c>uID</c>). Any message whose
/// <c>HIWORD(lParam)</c> does not match the registered icon ID or whose event code is unrecognized
/// is ignored fail-closed.
///
/// Security boundary: payload validation reduces forged or stray tray messages without
/// authenticating the Win32 message sender; a same-integrity process using <c>PostMessage</c>
/// can still open the tray flyout or context menu (worst case is a UI pop-up, never silent
/// approval or action execution).
/// </summary>
public static class TrayCallbackValidator
{
    public const uint WmLButtonUp = 0x0202;
    public const uint WmRButtonUp = 0x0205;
    public const uint WmContextMenu = 0x007B;
    public const uint NinSelect = 0x0400;
    public const uint NinKeySelect = 0x0401;

    /// <summary>Pack a <c>NOTIFYICON_VERSION_4</c> <c>lParam</c> value for testing.</summary>
    public static nint PackVersion4LParam(ushort iconId, ushort notifyEvent) =>
        unchecked((nint)(((uint)iconId << 16) | notifyEvent));

    /// <summary>
    /// Validate a <c>NOTIFYICON_VERSION_4</c> callback payload against <paramref name="expectedIconId"/>.
    /// Returns true ONLY when <c>HIWORD(lParam) == expectedIconId</c> AND <c>LOWORD(lParam)</c>
    /// is a recognized tray click/menu event.
    /// </summary>
    public static bool TryExtractNotifyIconEvent(
        nuint wParam,
        nint lParam,
        ushort expectedIconId,
        out uint notifyEvent)
    {
        _ = wParam; // Under NOTIFYICON_VERSION_4, wParam holds screen anchor coordinates (GET_X_LPARAM / GET_Y_LPARAM).
        var raw = unchecked((ulong)lParam);
        var eventCode = (uint)(raw & 0xFFFF);
        var iconId = (ushort)((raw >> 16) & 0xFFFF);

        if (iconId != expectedIconId)
        {
            notifyEvent = 0;
            return false;
        }

        if (eventCode is WmLButtonUp or NinSelect or NinKeySelect or WmRButtonUp or WmContextMenu)
        {
            notifyEvent = eventCode;
            return true;
        }

        notifyEvent = 0;
        return false;
    }

    public static bool IsLeftClickEvent(uint notifyEvent) =>
        notifyEvent is WmLButtonUp or NinSelect or NinKeySelect;

    public static bool IsContextMenuEvent(uint notifyEvent) =>
        notifyEvent is WmRButtonUp or WmContextMenu;
}
