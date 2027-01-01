#nullable enable

using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Browxai.Core;
using Browxai.Platform.Windows;

namespace Browxai.App.Tray;

public readonly record struct TrayAnchorMetrics(
    ScreenRect TrayIconRect,
    ScreenRect MonitorWorkArea,
    double DpiScale);

/// <summary>
/// Native Win32 <c>Shell_NotifyIconW</c> tray icon host with DPI-scaled status icons,
/// sanitized tooltip, <c>Shell_NotifyIconGetRect</c> anchor measurement, native Win32
/// right-click fallback popup menu (<c>CreatePopupMenu</c>/<c>TrackPopupMenuEx</c>),
/// and Explorer taskbar-restart recovery (RFC 0028 sections 6.1, 6.2; S14).
/// </summary>
public sealed class TrayIconHost : IDisposable
{
    private const uint WmApp = 0x8000;
    private const uint WmTrayCallback = WmApp + 0x42;
    private const uint WmNull = 0x0000;
    private const uint WmDpiChanged = 0x02E0;
    private const ushort TrayIconUid = 1;

    private const uint NimAdd = 0x00000000;
    private const uint NimModify = 0x00000001;
    private const uint NimDelete = 0x00000002;
    private const uint NimSetVersion = 0x00000004;

    private const uint NifMessage = 0x00000001;
    private const uint NifIcon = 0x00000002;
    private const uint NifTip = 0x00000004;
    private const uint NifShowTip = 0x00000080;
    private const uint NotifyIconVersion4 = 4;

    private const uint MfString = 0x00000000;
    private const uint MfGrayed = 0x00000001;
    private const uint MfSeparator = 0x00000800;

    private const uint TpmLeftAlign = 0x0000;
    private const uint TpmBottomAlign = 0x0020;
    private const uint TpmRightButton = 0x0002;
    private const uint TpmReturnCmd = 0x0100;
    private const uint TpmNonotify = 0x0080;

    private const uint MonitorDefaultToNearest = 0x00000002;
    private const int MdtEffectiveDpi = 0;
    private const int SmCxSmIcon = 49;
    private const uint WsPopup = 0x80000000;

    private readonly string _windowClassName;
    private readonly WndProcDelegate _wndProcDelegate;
    private readonly uint _wmTaskbarCreated;
    private readonly Func<IReadOnlyList<NativeContextMenuItem>> _contextMenuProvider;

    private IntPtr _hwnd;
    private IntPtr _currentIcon;
    private TrayIconStatus _currentStatus = TrayIconStatus.Neutral;
    private string _currentTooltip = "Browxai";
    private uint _currentIconDpi = 96;
    private bool _iconAdded;
    private bool _disposed;

    public event Action? LeftClicked;
    public event Action<TrayActionKind>? ContextMenuActionSelected;

    public TrayIconHost(Func<IReadOnlyList<NativeContextMenuItem>> contextMenuProvider)
    {
        ArgumentNullException.ThrowIfNull(contextMenuProvider);
        _contextMenuProvider = contextMenuProvider;
        _windowClassName = $"BrowxaiTrayHost_{Guid.NewGuid():N}";
        _wndProcDelegate = WindowProc;
        _wmTaskbarCreated = RegisterWindowMessageW("TaskbarCreated");

        CreateMessageWindow();
        AddOrRefreshTrayIcon(add: true);
    }

    public void UpdateStatus(TrayIconStatus status, string tooltip)
    {
        if (_disposed || _hwnd == IntPtr.Zero)
        {
            return;
        }

        var safeTip = TrayFlyoutModel.SanitizeSafeStatusDetail(tooltip, 126);
        if (string.IsNullOrEmpty(safeTip))
        {
            safeTip = "Browxai";
        }

        var dpi = QueryTrayDpi();
        var iconChanged = status != _currentStatus || dpi != _currentIconDpi || _currentIcon == IntPtr.Zero;
        _currentStatus = status;
        _currentTooltip = safeTip;
        _currentIconDpi = dpi;

        if (iconChanged)
        {
            ReplaceCurrentIcon(status, dpi);
        }

        AddOrRefreshTrayIcon(add: !_iconAdded);
    }

    /// <summary>
    /// Measure the tray icon rectangle, active monitor work area, and effective DPI scale
    /// for <see cref="TrayFlyoutModel.ComputeFlyoutBounds"/>.
    /// </summary>
    public TrayAnchorMetrics MeasureAnchorMetrics()
    {
        ScreenRect iconRect;
        // Identify solely by (hWnd, uID) without NIF_GUID so MSIX Store package-path updates
        // never collide with a stale GUID registration in Explorer.
        var identifier = new NOTIFYICONIDENTIFIER
        {
            cbSize = (uint)Marshal.SizeOf<NOTIFYICONIDENTIFIER>(),
            hWnd = _hwnd,
            uID = TrayIconUid,
        };

        if (_hwnd != IntPtr.Zero && Shell_NotifyIconGetRect(ref identifier, out var rect) == 0 && rect.Right > rect.Left && rect.Bottom > rect.Top)
        {
            iconRect = new ScreenRect(rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top);
        }
        else if (GetCursorPos(out var cursor))
        {
            iconRect = new ScreenRect(cursor.X - 12, cursor.Y - 12, 24, 24);
        }
        else
        {
            iconRect = new ScreenRect(1840, 1040, 24, 24);
        }

        var pt = new POINT { X = iconRect.CenterX, Y = iconRect.CenterY };
        var monitor = MonitorFromPoint(pt, MonitorDefaultToNearest);
        var workArea = new ScreenRect(0, 0, 1920, 1040);
        var dpiScale = 1.0;

        if (monitor != IntPtr.Zero)
        {
            var mi = new MONITORINFO { cbSize = (uint)Marshal.SizeOf<MONITORINFO>() };
            if (GetMonitorInfoW(monitor, ref mi))
            {
                workArea = new ScreenRect(
                    mi.rcWork.Left,
                    mi.rcWork.Top,
                    mi.rcWork.Right - mi.rcWork.Left,
                    mi.rcWork.Bottom - mi.rcWork.Top);
            }

            if (GetDpiForMonitor(monitor, MdtEffectiveDpi, out var dpiX, out _) == 0 && dpiX >= 96)
            {
                dpiScale = dpiX / 96.0;
            }
        }

        return new TrayAnchorMetrics(iconRect, workArea, dpiScale);
    }

    private void CreateMessageWindow()
    {
        var hInstance = GetModuleHandleW(null);
        var wc = new WNDCLASSEXW
        {
            cbSize = (uint)Marshal.SizeOf<WNDCLASSEXW>(),
            lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProcDelegate),
            hInstance = hInstance,
            lpszClassName = _windowClassName,
        };

        if (RegisterClassExW(ref wc) == 0)
        {
            throw new InvalidOperationException($"RegisterClassExW failed (err={Marshal.GetLastWin32Error()}).");
        }

        // Hidden top-level popup window (not HWND_MESSAGE) so Explorer TaskbarCreated broadcasts arrive.
        _hwnd = CreateWindowExW(
            dwExStyle: 0,
            lpClassName: _windowClassName,
            lpWindowName: "BrowxaiTrayHostWindow",
            dwStyle: WsPopup,
            x: 0,
            y: 0,
            nWidth: 0,
            nHeight: 0,
            hWndParent: IntPtr.Zero,
            hMenu: IntPtr.Zero,
            hInstance: hInstance,
            lpParam: IntPtr.Zero);

        if (_hwnd == IntPtr.Zero)
        {
            throw new InvalidOperationException($"CreateWindowExW failed (err={Marshal.GetLastWin32Error()}).");
        }

        _currentIconDpi = QueryTrayDpi();
        ReplaceCurrentIcon(_currentStatus, _currentIconDpi);
    }

    private void AddOrRefreshTrayIcon(bool add)
    {
        if (_hwnd == IntPtr.Zero)
        {
            return;
        }

        // Omit NIF_GUID and identify consistently by (hWnd, uID) across add/modify/delete/GetRect
        // so MSIX Store updates do not cause tray icon disappearance.
        var nid = new NOTIFYICONDATAW
        {
            cbSize = (uint)Marshal.SizeOf<NOTIFYICONDATAW>(),
            hWnd = _hwnd,
            uID = TrayIconUid,
            uFlags = NifMessage | NifIcon | NifTip | NifShowTip,
            uCallbackMessage = WmTrayCallback,
            hIcon = _currentIcon,
            szTip = _currentTooltip,
            uTimeoutOrVersion = NotifyIconVersion4,
        };

        if (add)
        {
            if (Shell_NotifyIconW(NimAdd, ref nid))
            {
                _iconAdded = true;
                _ = Shell_NotifyIconW(NimSetVersion, ref nid);
            }
        }
        else if (!Shell_NotifyIconW(NimModify, ref nid))
        {
            // Recover gracefully if Explorer dropped the icon.
            if (Shell_NotifyIconW(NimAdd, ref nid))
            {
                _iconAdded = true;
                _ = Shell_NotifyIconW(NimSetVersion, ref nid);
            }
        }
    }

    private void ShowNativeContextMenu()
    {
        if (_disposed || _hwnd == IntPtr.Zero)
        {
            return;
        }

        var items = _contextMenuProvider();
        if (items.Count == 0)
        {
            return;
        }

        var hMenu = CreatePopupMenu();
        if (hMenu == IntPtr.Zero)
        {
            return;
        }

        try
        {
            var idToAction = new Dictionary<uint, TrayActionKind>(items.Count);
            uint nextId = 1001;
            foreach (var item in items)
            {
                if (item.IsSeparatorBefore)
                {
                    _ = AppendMenuW(hMenu, MfSeparator, UIntPtr.Zero, null);
                }
                var cmdId = nextId++;
                idToAction[cmdId] = item.Action;
                var flags = MfString | (item.Enabled ? 0u : MfGrayed);
                var safeLabel = OperatorPromptModel.SanitizeOneLine(item.Label, 80);
                _ = AppendMenuW(hMenu, flags, (UIntPtr)cmdId, safeLabel);
            }

            _ = GetCursorPos(out var pt);
            _ = SetForegroundWindow(_hwnd);
            var selectedCmd = TrackPopupMenuEx(
                hMenu,
                TpmLeftAlign | TpmBottomAlign | TpmRightButton | TpmReturnCmd | TpmNonotify,
                pt.X,
                pt.Y,
                _hwnd,
                IntPtr.Zero);
            _ = PostMessageW(_hwnd, WmNull, UIntPtr.Zero, IntPtr.Zero);

            if (selectedCmd != 0 && idToAction.TryGetValue(selectedCmd, out var action))
            {
                ContextMenuActionSelected?.Invoke(action);
            }
        }
        finally
        {
            _ = DestroyMenu(hMenu);
        }
    }

    private IntPtr WindowProc(IntPtr hwnd, uint msg, UIntPtr wParam, IntPtr lParam)
    {
        try
        {
            if (msg == WmTrayCallback)
            {
                // Security item 7: strictly validate NOTIFYICON_VERSION_4 HIWORD(lParam) == TrayIconUid and event code.
                if (!TrayCallbackValidator.TryExtractNotifyIconEvent(wParam, lParam, TrayIconUid, out var evt))
                {
                    return IntPtr.Zero;
                }
                if (TrayCallbackValidator.IsLeftClickEvent(evt))
                {
                    LeftClicked?.Invoke();
                    return IntPtr.Zero;
                }
                if (TrayCallbackValidator.IsContextMenuEvent(evt))
                {
                    ShowNativeContextMenu();
                    return IntPtr.Zero;
                }
                return IntPtr.Zero;
            }
            else if (_wmTaskbarCreated != 0 && msg == _wmTaskbarCreated)
            {
                _iconAdded = false;
                AddOrRefreshTrayIcon(add: true);
                return IntPtr.Zero;
            }
            else if (msg == WmDpiChanged)
            {
                var newDpi = QueryTrayDpi();
                if (newDpi != _currentIconDpi)
                {
                    _currentIconDpi = newDpi;
                    ReplaceCurrentIcon(_currentStatus, newDpi);
                    AddOrRefreshTrayIcon(add: !_iconAdded);
                }
                return IntPtr.Zero;
            }

            return DefWindowProcW(hwnd, msg, wParam, lParam);
        }
        catch
        {
            // Never let managed exceptions unwind across a Win32 WndProc boundary.
            return IntPtr.Zero;
        }
    }

    private uint QueryTrayDpi()
    {
        if (_hwnd != IntPtr.Zero)
        {
            var dpi = GetDpiForWindow(_hwnd);
            if (dpi >= 96)
            {
                return dpi;
            }
        }
        return 96;
    }

    private void ReplaceCurrentIcon(TrayIconStatus status, uint dpi)
    {
        var size = Math.Clamp(GetSystemMetricsForDpi(SmCxSmIcon, dpi), 16, 48);
        var nextIcon = CreateStatusIcon(status, size);
        if (nextIcon == IntPtr.Zero)
        {
            return;
        }
        var oldIcon = _currentIcon;
        _currentIcon = nextIcon;
        if (oldIcon != IntPtr.Zero)
        {
            _ = DestroyIcon(oldIcon);
        }
    }

    /// <summary>
    /// Render a crisp per-monitor DPI 32-bit ARGB tray icon using brand violet (#7E22CE)
    /// and a high-contrast status dot (Neutral/Active/Warning/Stopped).
    /// </summary>
    private static IntPtr CreateStatusIcon(TrayIconStatus status, int size)
    {
        var bi = new BITMAPINFOHEADER
        {
            biSize = (uint)Marshal.SizeOf<BITMAPINFOHEADER>(),
            biWidth = size,
            biHeight = -size, // top-down DIB
            biPlanes = 1,
            biBitCount = 32,
            biCompression = 0, // BI_RGB
        };

        var colorBitmap = CreateDIBSection(IntPtr.Zero, ref bi, 0, out var bitsPtr, IntPtr.Zero, 0);
        if (colorBitmap == IntPtr.Zero || bitsPtr == IntPtr.Zero)
        {
            return IntPtr.Zero;
        }

        var maskBitmap = CreateBitmap(size, size, 1, 1, IntPtr.Zero);
        try
        {
            var pixels = new uint[size * size];

            // Brand violet (#7E22CE) rounded square base + crisp inner mark.
            const uint brandFill = 0xFF7E22CE;
            const uint brandBorder = 0xFF581C87;
            const uint glyphLight = 0xFFF5F3FF;
            var dotColor = status switch
            {
                TrayIconStatus.Active => 0xFF16A34Au,
                TrayIconStatus.Warning => 0xFFD97706u,
                TrayIconStatus.Stopped => 0xFFDC2626u,
                _ => 0xFF94A3B8u,
            };

            var radius = Math.Max(2.0, size * 0.22);
            var pad = Math.Max(1.0, size * 0.08);
            var minCoord = pad;
            var maxCoord = size - 1.0 - pad;

            for (var y = 0; y < size; y++)
            {
                for (var x = 0; x < size; x++)
                {
                    var dx = 0.0;
                    if (x < minCoord + radius) dx = (minCoord + radius) - x;
                    else if (x > maxCoord - radius) dx = x - (maxCoord - radius);

                    var dy = 0.0;
                    if (y < minCoord + radius) dy = (minCoord + radius) - y;
                    else if (y > maxCoord - radius) dy = y - (maxCoord - radius);

                    var dist = Math.Sqrt((dx * dx) + (dy * dy));
                    if (dist <= radius)
                    {
                        var isBorder = dist > radius - 1.1
                            || x <= minCoord + 0.5
                            || x >= maxCoord - 0.5
                            || y <= minCoord + 0.5
                            || y >= maxCoord - 0.5;
                        pixels[(y * size) + x] = isBorder ? brandBorder : brandFill;
                    }
                }
            }

            // Simple crisp "B" monogram bars inside the badge.
            var leftX = (int)Math.Round(size * 0.30);
            var rightX = (int)Math.Round(size * 0.60);
            var topY = (int)Math.Round(size * 0.24);
            var midY = (int)Math.Round(size * 0.48);
            var botY = (int)Math.Round(size * 0.74);
            var stroke = Math.Max(1, size / 10);

            FillRect(pixels, size, leftX, topY, leftX + stroke, botY, glyphLight);
            FillRect(pixels, size, leftX, topY, rightX, topY + stroke, glyphLight);
            FillRect(pixels, size, leftX, midY, rightX, midY + stroke, glyphLight);
            FillRect(pixels, size, leftX, botY - stroke, rightX, botY, glyphLight);
            FillRect(pixels, size, rightX - stroke, topY, rightX, midY + stroke, glyphLight);
            FillRect(pixels, size, rightX - stroke, midY, rightX, botY, glyphLight);

            // Bottom-right status dot with crisp dark ring for contrast on light and dark taskbars.
            var dotRadius = Math.Max(2.5, size * 0.21);
            var dotCx = size - dotRadius - 0.5;
            var dotCy = size - dotRadius - 0.5;
            for (var y = 0; y < size; y++)
            {
                for (var x = 0; x < size; x++)
                {
                    var d = Math.Sqrt(((x - dotCx) * (x - dotCx)) + ((y - dotCy) * (y - dotCy)));
                    if (d <= dotRadius)
                    {
                        pixels[(y * size) + x] = dotColor;
                    }
                    else if (d <= dotRadius + 1.1)
                    {
                        pixels[(y * size) + x] = 0xFF1E1B2E;
                    }
                }
            }

            var byteCount = pixels.Length * sizeof(uint);
            var rawBytes = new byte[byteCount];
            Buffer.BlockCopy(pixels, 0, rawBytes, 0, byteCount);
            Marshal.Copy(rawBytes, 0, bitsPtr, byteCount);

            var iconInfo = new ICONINFO
            {
                fIcon = true,
                xHotspot = 0,
                yHotspot = 0,
                hbmMask = maskBitmap,
                hbmColor = colorBitmap,
            };
            return CreateIconIndirect(ref iconInfo);
        }
        finally
        {
            if (maskBitmap != IntPtr.Zero)
            {
                _ = DeleteObject(maskBitmap);
            }
            _ = DeleteObject(colorBitmap);
        }
    }

    private static void FillRect(uint[] pixels, int size, int x0, int y0, int x1, int y1, uint color)
    {
        var cx0 = Math.Clamp(x0, 0, size);
        var cx1 = Math.Clamp(x1, 0, size);
        var cy0 = Math.Clamp(y0, 0, size);
        var cy1 = Math.Clamp(y1, 0, size);
        for (var y = cy0; y < cy1; y++)
        {
            for (var x = cx0; x < cx1; x++)
            {
                pixels[(y * size) + x] = color;
            }
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;

        if (_iconAdded && _hwnd != IntPtr.Zero)
        {
            var nid = new NOTIFYICONDATAW
            {
                cbSize = (uint)Marshal.SizeOf<NOTIFYICONDATAW>(),
                hWnd = _hwnd,
                uID = TrayIconUid,
                uFlags = 0,
            };
            _ = Shell_NotifyIconW(NimDelete, ref nid);
            _iconAdded = false;
        }

        if (_currentIcon != IntPtr.Zero)
        {
            _ = DestroyIcon(_currentIcon);
            _currentIcon = IntPtr.Zero;
        }

        if (_hwnd != IntPtr.Zero)
        {
            _ = DestroyWindow(_hwnd);
            _hwnd = IntPtr.Zero;
        }

        _ = UnregisterClassW(_windowClassName, GetModuleHandleW(null));
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, UIntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MONITORINFO
    {
        public uint cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WNDCLASSEXW
    {
        public uint cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        public string? lpszMenuName;
        public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NOTIFYICONDATAW
    {
        public uint cbSize;
        public IntPtr hWnd;
        public uint uID;
        public uint uFlags;
        public uint uCallbackMessage;
        public IntPtr hIcon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string szTip;
        public uint dwState;
        public uint dwStateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
        public string szInfo;
        public uint uTimeoutOrVersion;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string szInfoTitle;
        public uint dwInfoFlags;
        public Guid guidItem;
        public IntPtr hBalloonIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NOTIFYICONIDENTIFIER
    {
        public uint cbSize;
        public IntPtr hWnd;
        public uint uID;
        public Guid guidItem;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAPINFOHEADER
    {
        public uint biSize;
        public int biWidth;
        public int biHeight;
        public ushort biPlanes;
        public ushort biBitCount;
        public uint biCompression;
        public uint biSizeImage;
        public int biXPelsPerMeter;
        public int biYPelsPerMeter;
        public uint biClrUsed;
        public uint biClrImportant;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ICONINFO
    {
        [MarshalAs(UnmanagedType.Bool)]
        public bool fIcon;
        public uint xHotspot;
        public uint yHotspot;
        public IntPtr hbmMask;
        public IntPtr hbmColor;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string? lpModuleName);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern ushort RegisterClassExW(ref WNDCLASSEXW lpWndClass);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterClassW(string lpClassName, IntPtr hInstance);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateWindowExW(
        uint dwExStyle,
        string lpClassName,
        string lpWindowName,
        uint dwStyle,
        int x,
        int y,
        int nWidth,
        int nHeight,
        IntPtr hWndParent,
        IntPtr hMenu,
        IntPtr hInstance,
        IntPtr lpParam);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyWindow(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DefWindowProcW(IntPtr hWnd, uint msg, UIntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint RegisterWindowMessageW(string lpString);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr CreatePopupMenu();

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AppendMenuW(IntPtr hMenu, uint uFlags, UIntPtr uIDNewItem, string? lpNewItem);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint TrackPopupMenuEx(IntPtr hMenu, uint uFlags, int x, int y, IntPtr hwnd, IntPtr lptpm);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyMenu(IntPtr hMenu);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessageW(IntPtr hWnd, uint msg, UIntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetCursorPos(out POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetricsForDpi(int nIndex, uint dpi);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool Shell_NotifyIconW(uint dwMessage, ref NOTIFYICONDATAW lpData);

    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern int Shell_NotifyIconGetRect(ref NOTIFYICONIDENTIFIER identifier, out RECT iconLocation);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr CreateDIBSection(
        IntPtr hdc,
        ref BITMAPINFOHEADER pbmi,
        uint iUsage,
        out IntPtr ppvBits,
        IntPtr hSection,
        uint dwOffset);

    [DllImport("gdi32.dll", SetLastError = true)]
    private static extern IntPtr CreateBitmap(int nWidth, int nHeight, uint nPlanes, uint nBitCount, IntPtr lpBits);

    [DllImport("gdi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DeleteObject(IntPtr ho);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr CreateIconIndirect(ref ICONINFO piconinfo);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyIcon(IntPtr hIcon);
}
