#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>
/// Mirrors <c>Windows.Security.Credentials.UI.UserConsentVerifierAvailability</c>.
/// </summary>
public enum WindowsHelloAvailability
{
    Available = 0,
    DeviceNotPresent = 1,
    NotConfiguredForUser = 2,
    DisabledByPolicy = 3,
    DeviceBusy = 4,
    UnknownError = 99,
}

/// <summary>
/// Mirrors <c>Windows.Security.Credentials.UI.UserConsentVerificationResult</c>.
/// </summary>
public enum WindowsHelloVerificationResult
{
    Verified = 0,
    DeviceNotPresent = 1,
    NotConfiguredForUser = 2,
    DisabledByPolicy = 3,
    DeviceBusy = 4,
    RetriesExhausted = 5,
    Canceled = 6,
    UnknownError = 99,
}

/// <summary>
/// Mirrors WinRT <c>ABI::Windows::Foundation::AsyncStatus</c>.
/// </summary>
public enum WinRtAsyncStatus
{
    Started = 0,
    Completed = 1,
    Canceled = 2,
    Error = 3,
}

public enum CredentialFallbackStatus
{
    Verified,
    Cancelled,
    WrongUserSid,
    PasswordlessOrEmpty,
    Failed,
    Unavailable,
}

/// <summary>
/// Injectable OS seam for Windows Hello (<c>IUserConsentVerifierInterop</c>) and
/// verified <c>CredUIPromptForWindowsCredentialsW</c> + <c>LogonUserW</c> fallback
/// so unit tests exercise every branch deterministically without interactive prompts.
/// </summary>
public interface IWindowsOwnerAuthBackend
{
    WindowsHelloAvailability CheckHelloAvailability();
    WindowsHelloVerificationResult RequestHelloVerification(nint parentHwnd, string reason);
    CredentialFallbackStatus PromptAndVerifyOsCredentials(nint parentHwnd, string reason);
}

/// <summary>
/// Windows owner-presence authenticator implementing RFC 0028 section 4.2 (S4, S5):
/// 1. Checks Windows Hello availability first:
///    - <see cref="WindowsHelloAvailability.Available"/>: invokes HWND-parented
///      <c>IUserConsentVerifierInterop.RequestVerificationForWindowAsync(hwnd, reason)</c>
///      requesting the exact parameterized <c>IAsyncOperation&lt;UserConsentVerificationResult&gt;</c>
///      IID (<c>FD596FFD-2318-558F-9DBE-D21DF43764A5</c>), verifies
///      <c>IAsyncInfo.Status == Completed</c> and <c>IAsyncInfo.ErrorCode == 0</c>, and
///      reads <c>GetResults</c> strictly from the <c>IAsyncOperation&lt;UserConsentVerificationResult&gt;</c>
///      interface pointer.
///    - <see cref="WindowsHelloAvailability.DisabledByPolicy"/>: fails closed IMMEDIATELY
///      (NEVER falls back to CredUI, preserving organization policy).
///    - <see cref="WindowsHelloAvailability.DeviceNotPresent"/> or
///      <see cref="WindowsHelloAvailability.NotConfiguredForUser"/>: falls back to
///      <c>CredUIPromptForWindowsCredentialsW</c>, unpacks credentials into a pinned
///      <c>char[]</c> (never materializing the password as an immutable managed <c>string</c>),
///      verifies via <c>CredUIParseUserNameW</c> + <c>LogonUserW</c> + logon-token user SID
///      match, and wipes both native and pinned managed credential buffers in <c>finally</c>.
///    - Passwordless accounts / empty passwords fail closed (never click-through).
/// 2. Always mints a single-use, TTL-bounded, SHA-256 digest-bound <see cref="OwnerAuthProof"/>
///    exclusively through <see cref="OwnerAuthAndGateModel.AuthenticateForOwnerProof"/>.
/// </summary>
public sealed class WindowsOwnerAuthenticator : IOwnerAuthenticator
{
    private readonly IWindowsOwnerAuthBackend _backend;
    private readonly nint _defaultParentHwnd;
    private readonly Func<long>? _monotonicNowMs;

    public WindowsOwnerAuthenticator(
        nint defaultParentHwnd = 0,
        IWindowsOwnerAuthBackend? backend = null,
        Func<long>? monotonicNowMs = null)
    {
        _defaultParentHwnd = defaultParentHwnd;
        _backend = backend ?? Win32OwnerAuthBackend.Instance;
        _monotonicNowMs = monotonicNowMs;
    }

    public OwnerAuthenticationResult Authenticate(string reason) =>
        AuthenticateForWindow(_defaultParentHwnd, reason);

    /// <summary>
    /// Perform HWND-parented owner presence verification without minting a proof.
    /// Prefer <see cref="AuthenticateForOwnerProof"/> for all settings/allow/startup writes.
    /// </summary>
    public OwnerAuthenticationResult AuthenticateForWindow(nint parentHwnd, string reason)
    {
        var safeReason = OperatorPromptModel.SanitizeOneLine(reason, 120);
        if (string.IsNullOrWhiteSpace(safeReason))
        {
            return OwnerAuthenticationResult.Failed;
        }

        var availability = _backend.CheckHelloAvailability();
        switch (availability)
        {
            case WindowsHelloAvailability.Available:
            {
                var helloResult = _backend.RequestHelloVerification(parentHwnd, safeReason);
                return helloResult switch
                {
                    WindowsHelloVerificationResult.Verified => OwnerAuthenticationResult.Authenticated,
                    WindowsHelloVerificationResult.Canceled => OwnerAuthenticationResult.Cancelled,
                    WindowsHelloVerificationResult.DisabledByPolicy => OwnerAuthenticationResult.Unavailable,
                    WindowsHelloVerificationResult.DeviceNotPresent
                        or WindowsHelloVerificationResult.NotConfiguredForUser
                        or WindowsHelloVerificationResult.DeviceBusy => OwnerAuthenticationResult.Unavailable,
                    _ => OwnerAuthenticationResult.Failed,
                };
            }

            case WindowsHelloAvailability.DisabledByPolicy:
                // RFC 0028 section 4.2 S4: NEVER fall back to CredUI when disabled by policy.
                return OwnerAuthenticationResult.Unavailable;

            case WindowsHelloAvailability.DeviceNotPresent:
            case WindowsHelloAvailability.NotConfiguredForUser:
            {
                var credResult = _backend.PromptAndVerifyOsCredentials(parentHwnd, safeReason);
                return credResult switch
                {
                    CredentialFallbackStatus.Verified => OwnerAuthenticationResult.Authenticated,
                    CredentialFallbackStatus.Cancelled => OwnerAuthenticationResult.Cancelled,
                    CredentialFallbackStatus.PasswordlessOrEmpty
                        or CredentialFallbackStatus.Unavailable => OwnerAuthenticationResult.Unavailable,
                    _ => OwnerAuthenticationResult.Failed,
                };
            }

            case WindowsHelloAvailability.DeviceBusy:
            case WindowsHelloAvailability.UnknownError:
            default:
                return OwnerAuthenticationResult.Unavailable;
        }
    }

    /// <summary>
    /// Perform HWND-parented owner authentication and mint a single-use, TTL-bounded,
    /// SHA-256 digest-bound <see cref="OwnerAuthProof"/> via
    /// <see cref="OwnerAuthAndGateModel.AuthenticateForOwnerProof"/> (RFC 0028 section 4.2, S5).
    /// </summary>
    public OwnerAuthProofResult AuthenticateForOwnerProof(
        nint parentHwnd,
        string reason,
        string changeDigest)
    {
        var bound = new WindowBoundAdapter(this, parentHwnd);
        return OwnerAuthAndGateModel.AuthenticateForOwnerProof(bound, reason, changeDigest, _monotonicNowMs);
    }

    private sealed class WindowBoundAdapter(WindowsOwnerAuthenticator owner, nint hwnd) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) =>
            owner.AuthenticateForWindow(hwnd, reason);
    }
}

/// <summary>
/// Native Win32/WinRT implementation of <see cref="IWindowsOwnerAuthBackend"/>.
/// Parameterized WinRT IIDs are pinned directly from Windows 11 SDK 10.0.26100.0
/// <c>windows.security.credentials.ui.h</c> and verified against WinRT SHA-1 pIID derivation.
/// </summary>
public sealed class Win32OwnerAuthBackend : IWindowsOwnerAuthBackend
{
    public static readonly Win32OwnerAuthBackend Instance = new();

    private const uint CredUiWinGeneric = 0x00000001;
    private const uint CredUiWinEnumerateCurrentUser = 0x00000200;
    private const uint CredPackProtectedCredentials = 0x00000001;
    private const int ErrorCancelled = 1223;
    private const uint Logon32LogonInteractive = 2;
    private const uint Logon32LogonNetwork = 3;
    private const uint Logon32ProviderDefault = 0;

    /// <summary>IID for <c>Windows.Foundation.IAsyncInfo</c>.</summary>
    internal static readonly Guid IidAsyncInfo = new("00000036-0000-0000-C000-000000000046");

    /// <summary>IID for <c>Windows.Security.Credentials.UI.IUserConsentVerifierStatics</c>.</summary>
    internal static readonly Guid IidUserConsentVerifierStatics = new("AF4F3F91-564C-4DDC-B8B5-973447627C65");

    /// <summary>IID for <c>IUserConsentVerifierInterop</c> (<c>userconsentverifierinterop.h</c>).</summary>
    internal static readonly Guid IidUserConsentVerifierInterop = new("39E050C3-4E74-441A-8DC0-B81104DF949C");

    /// <summary>
    /// Parameterized IID for <c>IAsyncOperation&lt;UserConsentVerificationResult&gt;</c>
    /// (Windows SDK 10.0.26100.0 <c>windows.security.credentials.ui.h</c>).
    /// </summary>
    internal static readonly Guid IidAsyncOperationVerificationResult = new("FD596FFD-2318-558F-9DBE-D21DF43764A5");

    /// <summary>
    /// Parameterized IID for <c>IAsyncOperation&lt;UserConsentVerifierAvailability&gt;</c>
    /// (Windows SDK 10.0.26100.0 <c>windows.security.credentials.ui.h</c>).
    /// </summary>
    internal static readonly Guid IidAsyncOperationVerifierAvailability = new("DDD384F3-D818-5D83-AB4B-32119C28587C");

    private const string UserConsentVerifierClassName = "Windows.Security.Credentials.UI.UserConsentVerifier";

    /// <summary>
    /// Pure fail-closed decoder for <c>IAsyncOperation&lt;UserConsentVerificationResult&gt;</c>
    /// completion. Returns <see cref="WindowsHelloVerificationResult.Verified"/> ONLY when
    /// <c>IAsyncInfo.Status == Completed</c>, <c>IAsyncInfo.ErrorCode == 0</c>,
    /// <c>GetResults</c> succeeded (<c>hr &gt;= 0</c>), and <paramref name="rawResult"/> is
    /// exact enum value <c>0</c> (<c>Verified</c>).
    /// </summary>
    public static WindowsHelloVerificationResult DecodeVerificationOutcome(
        WinRtAsyncStatus asyncStatus,
        int asyncErrorCode,
        int getResultsHResult,
        int rawResult)
    {
        if (asyncStatus == WinRtAsyncStatus.Canceled)
        {
            return WindowsHelloVerificationResult.Canceled;
        }
        if (asyncStatus != WinRtAsyncStatus.Completed || asyncErrorCode != 0 || getResultsHResult < 0)
        {
            return WindowsHelloVerificationResult.UnknownError;
        }
        return rawResult switch
        {
            0 => WindowsHelloVerificationResult.Verified,
            1 => WindowsHelloVerificationResult.DeviceNotPresent,
            2 => WindowsHelloVerificationResult.NotConfiguredForUser,
            3 => WindowsHelloVerificationResult.DisabledByPolicy,
            4 => WindowsHelloVerificationResult.DeviceBusy,
            5 => WindowsHelloVerificationResult.RetriesExhausted,
            6 => WindowsHelloVerificationResult.Canceled,
            _ => WindowsHelloVerificationResult.UnknownError,
        };
    }

    /// <summary>
    /// Pure fail-closed decoder for <c>IAsyncOperation&lt;UserConsentVerifierAvailability&gt;</c>.
    /// </summary>
    public static WindowsHelloAvailability DecodeAvailabilityOutcome(
        WinRtAsyncStatus asyncStatus,
        int asyncErrorCode,
        int getResultsHResult,
        int rawResult)
    {
        if (asyncStatus != WinRtAsyncStatus.Completed || asyncErrorCode != 0 || getResultsHResult < 0)
        {
            return WindowsHelloAvailability.UnknownError;
        }
        return rawResult switch
        {
            0 => WindowsHelloAvailability.Available,
            1 => WindowsHelloAvailability.DeviceNotPresent,
            2 => WindowsHelloAvailability.NotConfiguredForUser,
            3 => WindowsHelloAvailability.DisabledByPolicy,
            4 => WindowsHelloAvailability.DeviceBusy,
            _ => WindowsHelloAvailability.UnknownError,
        };
    }

    public WindowsHelloAvailability CheckHelloAvailability()
    {
        if (!OperatingSystem.IsWindows())
        {
            return WindowsHelloAvailability.UnknownError;
        }
        return CheckHelloAvailabilityWin32();
    }

    public WindowsHelloVerificationResult RequestHelloVerification(nint parentHwnd, string reason)
    {
        if (!OperatingSystem.IsWindows())
        {
            return WindowsHelloVerificationResult.UnknownError;
        }
        return RequestHelloVerificationWin32(parentHwnd, reason);
    }

    public CredentialFallbackStatus PromptAndVerifyOsCredentials(nint parentHwnd, string reason)
    {
        if (!OperatingSystem.IsWindows())
        {
            return CredentialFallbackStatus.Unavailable;
        }
        return PromptAndVerifyOsCredentialsWin32(parentHwnd, reason);
    }

    [SupportedOSPlatform("windows")]
    private static WindowsHelloAvailability CheckHelloAvailabilityWin32()
    {
        var initHr = RoInitialize(1); // RO_INIT_MULTITHREADED
        var shouldUninit = initHr >= 0;
        var hString = IntPtr.Zero;
        var factoryPtr = IntPtr.Zero;
        try
        {
            var hr = WindowsCreateString(UserConsentVerifierClassName, (uint)UserConsentVerifierClassName.Length, out hString);
            if (hr < 0)
            {
                return WindowsHelloAvailability.UnknownError;
            }
            var iid = IidUserConsentVerifierStatics;
            hr = RoGetActivationFactory(hString, ref iid, out factoryPtr);
            if (hr < 0 || factoryPtr == IntPtr.Zero)
            {
                return WindowsHelloAvailability.UnknownError;
            }

            // Vtable slot 6 on IUserConsentVerifierStatics is CheckAvailabilityAsync(out IAsyncOperation<UserConsentVerifierAvailability>*)
            var vtable = Marshal.ReadIntPtr(factoryPtr);
            var checkAvailFnPtr = Marshal.ReadIntPtr(vtable, 6 * IntPtr.Size);
            var checkAvail = Marshal.GetDelegateForFunctionPointer<CheckAvailabilityAsyncDelegate>(checkAvailFnPtr);
            hr = checkAvail(factoryPtr, out var asyncOpPtr);
            if (hr < 0 || asyncOpPtr == IntPtr.Zero)
            {
                return WindowsHelloAvailability.UnknownError;
            }
            try
            {
                var (status, errorCode, getResultsHr, rawVal) = WaitAndReadWinRtAsyncOperationInt32(
                    asyncOpPtr,
                    IidAsyncOperationVerifierAvailability);
                return DecodeAvailabilityOutcome(status, errorCode, getResultsHr, rawVal);
            }
            finally
            {
                Marshal.Release(asyncOpPtr);
            }
        }
        catch
        {
            return WindowsHelloAvailability.UnknownError;
        }
        finally
        {
            if (factoryPtr != IntPtr.Zero)
            {
                Marshal.Release(factoryPtr);
            }
            if (hString != IntPtr.Zero)
            {
                _ = WindowsDeleteString(hString);
            }
            if (shouldUninit)
            {
                RoUninitialize();
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private static WindowsHelloVerificationResult RequestHelloVerificationWin32(nint parentHwnd, string reason)
    {
        var initHr = RoInitialize(1);
        var shouldUninit = initHr >= 0;
        var classHString = IntPtr.Zero;
        var reasonHString = IntPtr.Zero;
        var interopPtr = IntPtr.Zero;
        try
        {
            var hr = WindowsCreateString(UserConsentVerifierClassName, (uint)UserConsentVerifierClassName.Length, out classHString);
            if (hr < 0)
            {
                return WindowsHelloVerificationResult.UnknownError;
            }
            hr = WindowsCreateString(reason, (uint)reason.Length, out reasonHString);
            if (hr < 0)
            {
                return WindowsHelloVerificationResult.UnknownError;
            }

            var iid = IidUserConsentVerifierInterop;
            hr = RoGetActivationFactory(classHString, ref iid, out interopPtr);
            if (hr < 0 || interopPtr == IntPtr.Zero)
            {
                return WindowsHelloVerificationResult.UnknownError;
            }

            // Vtable slot 6 on IUserConsentVerifierInterop is RequestVerificationForWindowAsync(HWND, HSTRING, REFIID, void**)
            // CRITICAL: request the exact parameterized IAsyncOperation<UserConsentVerificationResult> IID (NEVER IAsyncInfo!).
            var vtable = Marshal.ReadIntPtr(interopPtr);
            var reqFnPtr = Marshal.ReadIntPtr(vtable, 6 * IntPtr.Size);
            var reqFn = Marshal.GetDelegateForFunctionPointer<RequestVerificationForWindowAsyncDelegate>(reqFnPtr);
            var asyncOpIid = IidAsyncOperationVerificationResult;
            hr = reqFn(interopPtr, parentHwnd, reasonHString, ref asyncOpIid, out var asyncOpPtr);
            if (hr < 0 || asyncOpPtr == IntPtr.Zero)
            {
                return WindowsHelloVerificationResult.UnknownError;
            }
            try
            {
                var (status, errorCode, getResultsHr, rawVal) = WaitAndReadWinRtAsyncOperationInt32(
                    asyncOpPtr,
                    IidAsyncOperationVerificationResult);
                return DecodeVerificationOutcome(status, errorCode, getResultsHr, rawVal);
            }
            finally
            {
                Marshal.Release(asyncOpPtr);
            }
        }
        catch
        {
            return WindowsHelloVerificationResult.UnknownError;
        }
        finally
        {
            if (interopPtr != IntPtr.Zero)
            {
                Marshal.Release(interopPtr);
            }
            if (reasonHString != IntPtr.Zero)
            {
                _ = WindowsDeleteString(reasonHString);
            }
            if (classHString != IntPtr.Zero)
            {
                _ = WindowsDeleteString(classHString);
            }
            if (shouldUninit)
            {
                RoUninitialize();
            }
        }
    }

    /// <summary>
    /// Wait for a WinRT <c>IAsyncOperation&lt;T&gt;</c> (where <c>T</c> is an <c>int32</c> enum):
    /// 1. Queries <paramref name="expectedAsyncOpIid"/> to guarantee a true <c>IAsyncOperation&lt;T&gt;*</c>.
    /// 2. Queries <see cref="IidAsyncInfo"/> separately to poll <c>get_Status</c> (slot 7) and verify
    ///    <c>get_ErrorCode</c> (slot 8 on <c>IAsyncInfo</c>) == 0 when <c>Status == Completed</c>.
    /// 3. Calls <c>GetResults</c> (slot 8 on the verified <c>IAsyncOperation&lt;T&gt;*</c>) ONLY when
    ///    <c>Status == Completed &amp;&amp; ErrorCode == 0</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    internal static (WinRtAsyncStatus Status, int ErrorCode, int GetResultsHr, int RawResult) WaitAndReadWinRtAsyncOperationInt32(
        IntPtr rawUnknownPtr,
        Guid expectedAsyncOpIid,
        int timeoutMs = 120_000)
    {
        if (rawUnknownPtr == IntPtr.Zero)
        {
            return (WinRtAsyncStatus.Error, unchecked((int)0x80004003), unchecked((int)0x80004003), -1);
        }

        // Verify the object truly implements the exact parameterized IAsyncOperation<T> IID.
        var qiOpHr = Marshal.QueryInterface(rawUnknownPtr, in expectedAsyncOpIid, out var typedOpPtr);
        if (qiOpHr < 0 || typedOpPtr == IntPtr.Zero)
        {
            return (WinRtAsyncStatus.Error, qiOpHr, qiOpHr, -1);
        }

        var asyncInfoPtr = IntPtr.Zero;
        try
        {
            var qiInfoHr = Marshal.QueryInterface(typedOpPtr, in IidAsyncInfo, out asyncInfoPtr);
            if (qiInfoHr < 0 || asyncInfoPtr == IntPtr.Zero)
            {
                return (WinRtAsyncStatus.Error, qiInfoHr, qiInfoHr, -1);
            }

            // IAsyncInfo vtable: IInspectable (0..5), get_Id (6), get_Status (7), get_ErrorCode (8), Cancel (9), Close (10)
            var infoVtable = Marshal.ReadIntPtr(asyncInfoPtr);
            var getStatus = Marshal.GetDelegateForFunctionPointer<GetAsyncStatusDelegate>(
                Marshal.ReadIntPtr(infoVtable, 7 * IntPtr.Size));
            var getErrorCode = Marshal.GetDelegateForFunctionPointer<GetAsyncErrorCodeDelegate>(
                Marshal.ReadIntPtr(infoVtable, 8 * IntPtr.Size));
            var closeAsync = Marshal.GetDelegateForFunctionPointer<CloseAsyncInfoDelegate>(
                Marshal.ReadIntPtr(infoVtable, 10 * IntPtr.Size));

            try
            {
                var deadline = Environment.TickCount64 + timeoutMs;
                while (Environment.TickCount64 < deadline)
                {
                    var statusHr = getStatus(asyncInfoPtr, out var rawStatus);
                    if (statusHr < 0)
                    {
                        return (WinRtAsyncStatus.Error, statusHr, statusHr, -1);
                    }

                    if (rawStatus == (int)WinRtAsyncStatus.Completed)
                    {
                        var errHr = getErrorCode(asyncInfoPtr, out var asyncErr);
                        if (errHr < 0)
                        {
                            return (WinRtAsyncStatus.Error, errHr, errHr, -1);
                        }
                        if (asyncErr != 0)
                        {
                            return (WinRtAsyncStatus.Error, asyncErr, asyncErr, -1);
                        }

                        // IAsyncOperation<T> vtable: IInspectable (0..5), put_Completed (6), get_Completed (7), GetResults (8)
                        var opVtable = Marshal.ReadIntPtr(typedOpPtr);
                        var getResults = Marshal.GetDelegateForFunctionPointer<GetAsyncResultInt32Delegate>(
                            Marshal.ReadIntPtr(opVtable, 8 * IntPtr.Size));
                        var resultsHr = getResults(typedOpPtr, out var resultValue);
                        return (WinRtAsyncStatus.Completed, 0, resultsHr, resultsHr >= 0 ? resultValue : -1);
                    }

                    if (rawStatus == (int)WinRtAsyncStatus.Canceled)
                    {
                        return (WinRtAsyncStatus.Canceled, 0, unchecked((int)0x800704C7), -1);
                    }

                    if (rawStatus == (int)WinRtAsyncStatus.Error)
                    {
                        _ = getErrorCode(asyncInfoPtr, out var asyncErr);
                        return (WinRtAsyncStatus.Error, asyncErr != 0 ? asyncErr : unchecked((int)0x80004005), unchecked((int)0x80004005), -1);
                    }

                    if (rawStatus != (int)WinRtAsyncStatus.Started)
                    {
                        return (WinRtAsyncStatus.Error, unchecked((int)0x8000FFFF), unchecked((int)0x8000FFFF), -1);
                    }

                    System.Threading.Thread.Sleep(25);
                }
                return (WinRtAsyncStatus.Error, unchecked((int)0x800705B4), unchecked((int)0x800705B4), -1);
            }
            finally
            {
                _ = closeAsync(asyncInfoPtr);
            }
        }
        finally
        {
            if (asyncInfoPtr != IntPtr.Zero)
            {
                Marshal.Release(asyncInfoPtr);
            }
            Marshal.Release(typedOpPtr);
        }
    }

    [SupportedOSPlatform("windows")]
    private static CredentialFallbackStatus PromptAndVerifyOsCredentialsWin32(nint parentHwnd, string reason)
    {
        try
        {
            var currentSid = WindowsSecurityPrimitives.GetCurrentUserSid();
            var uiInfo = new CREDUI_INFO
            {
                cbSize = Marshal.SizeOf<CREDUI_INFO>(),
                hwndParent = parentHwnd,
                pszCaptionText = "Browxai owner verification",
                pszMessageText = $"Confirm your Windows password to {reason}.",
                hbmBanner = IntPtr.Zero,
            };

            uint authPackage = 0;
            var outAuthBuf = IntPtr.Zero;
            uint outAuthBufSize = 0;
            var save = false;

            var promptRc = CredUIPromptForWindowsCredentialsW(
                ref uiInfo,
                0,
                ref authPackage,
                IntPtr.Zero,
                0,
                out outAuthBuf,
                out outAuthBufSize,
                ref save,
                CredUiWinGeneric | CredUiWinEnumerateCurrentUser);

            if (promptRc == ErrorCancelled)
            {
                return CredentialFallbackStatus.Cancelled;
            }
            if (promptRc != 0 || outAuthBuf == IntPtr.Zero || outAuthBufSize == 0)
            {
                return CredentialFallbackStatus.Unavailable;
            }

            var userBuf = new char[513];
            var domainBuf = new char[257];
            var passBuf = new char[513];
            GCHandle passPin = default;
            try
            {
                uint userLen = (uint)userBuf.Length;
                uint domainLen = (uint)domainBuf.Length;
                uint passLen = (uint)passBuf.Length;
                if (!CredUnPackAuthenticationBufferW(
                        CredPackProtectedCredentials,
                        outAuthBuf,
                        outAuthBufSize,
                        userBuf,
                        ref userLen,
                        domainBuf,
                        ref domainLen,
                        passBuf,
                        ref passLen))
                {
                    userLen = (uint)userBuf.Length;
                    domainLen = (uint)domainBuf.Length;
                    passLen = (uint)passBuf.Length;
                    if (!CredUnPackAuthenticationBufferW(
                            0,
                            outAuthBuf,
                            outAuthBufSize,
                            userBuf,
                            ref userLen,
                            domainBuf,
                            ref domainLen,
                            passBuf,
                            ref passLen))
                    {
                        return CredentialFallbackStatus.Failed;
                    }
                }

                var rawUser = ExtractNulTerminated(userBuf);
                var rawDomain = ExtractNulTerminated(domainBuf);
                // Enforce NUL termination and check non-empty password WITHOUT materializing a managed string.
                passBuf[^1] = '\0';
                var passNulIdx = Array.IndexOf(passBuf, '\0');
                if (string.IsNullOrEmpty(rawUser) || passNulIdx <= 0)
                {
                    return CredentialFallbackStatus.PasswordlessOrEmpty;
                }

                var parsedUserBuf = new char[513];
                var parsedDomainBuf = new char[257];
                try
                {
                    string userToLogon;
                    string? domainToLogon;
                    if (string.IsNullOrEmpty(rawDomain)
                        && CredUIParseUserNameW(
                            rawUser,
                            parsedUserBuf,
                            (uint)parsedUserBuf.Length,
                            parsedDomainBuf,
                            (uint)parsedDomainBuf.Length) == 0)
                    {
                        userToLogon = ExtractNulTerminated(parsedUserBuf);
                        var dom = ExtractNulTerminated(parsedDomainBuf);
                        domainToLogon = string.IsNullOrEmpty(dom)
                            ? (userToLogon.Contains('@') ? null : ".")
                            : dom;
                    }
                    else
                    {
                        userToLogon = rawUser;
                        domainToLogon = string.IsNullOrEmpty(rawDomain)
                            ? (userToLogon.Contains('@') ? null : ".")
                            : rawDomain;
                    }

                    // Pin the mutable char[] password buffer directly for LogonUserW (zero immutable string copy).
                    passPin = GCHandle.Alloc(passBuf, GCHandleType.Pinned);
                    var passPtr = passPin.AddrOfPinnedObject();

                    var loggedOn = LogonUserW(
                        userToLogon,
                        domainToLogon,
                        passPtr,
                        Logon32LogonInteractive,
                        Logon32ProviderDefault,
                        out var tokenPtr);
                    if (!loggedOn)
                    {
                        loggedOn = LogonUserW(
                            userToLogon,
                            domainToLogon,
                            passPtr,
                            Logon32LogonNetwork,
                            Logon32ProviderDefault,
                            out tokenPtr);
                    }

                    if (!loggedOn || tokenPtr == IntPtr.Zero)
                    {
                        return CredentialFallbackStatus.Failed;
                    }

                    using var logonToken = new SafeAccessTokenHandle(tokenPtr);
                    var verifiedSid = WindowsSecurityPrimitives.ReadTokenUserSid(logonToken);
                    if (!string.Equals(verifiedSid, currentSid, StringComparison.OrdinalIgnoreCase))
                    {
                        return CredentialFallbackStatus.WrongUserSid;
                    }

                    return CredentialFallbackStatus.Verified;
                }
                finally
                {
                    ZeroCharArray(parsedUserBuf);
                    ZeroCharArray(parsedDomainBuf);
                }
            }
            finally
            {
                if (passPin.IsAllocated)
                {
                    passPin.Free();
                }
                ZeroCharArray(userBuf);
                ZeroCharArray(domainBuf);
                ZeroCharArray(passBuf);
                if (outAuthBuf != IntPtr.Zero)
                {
                    ZeroNativeMemory(outAuthBuf, outAuthBufSize);
                    CoTaskMemFree(outAuthBuf);
                }
            }
        }
        catch
        {
            return CredentialFallbackStatus.Failed;
        }
    }

    private static string ExtractNulTerminated(char[] buf)
    {
        var nul = Array.IndexOf(buf, '\0');
        return nul >= 0 ? new string(buf, 0, nul) : new string(buf);
    }

    private static void ZeroCharArray(char[] chars)
    {
        CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(chars.AsSpan()));
        Array.Clear(chars);
    }

    private static void ZeroNativeMemory(IntPtr ptr, uint byteLength)
    {
        if (ptr == IntPtr.Zero || byteLength == 0)
        {
            return;
        }
        var zeros = new byte[Math.Min(byteLength, 4096)];
        var offset = 0;
        while (offset < byteLength)
        {
            var chunk = (int)Math.Min((uint)zeros.Length, byteLength - (uint)offset);
            Marshal.Copy(zeros, 0, ptr + offset, chunk);
            offset += chunk;
        }
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CheckAvailabilityAsyncDelegate(IntPtr self, out IntPtr asyncOp);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int RequestVerificationForWindowAsyncDelegate(
        IntPtr self,
        nint appWindow,
        IntPtr message,
        ref Guid riid,
        out IntPtr asyncOp);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetAsyncStatusDelegate(IntPtr self, out int status);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetAsyncErrorCodeDelegate(IntPtr self, out int errorCode);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int CloseAsyncInfoDelegate(IntPtr self);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    internal delegate int GetAsyncResultInt32Delegate(IntPtr self, out int result);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDUI_INFO
    {
        public int cbSize;
        public nint hwndParent;
        public string? pszMessageText;
        public string? pszCaptionText;
        public IntPtr hbmBanner;
    }

    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int RoInitialize(int initType);

    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern void RoUninitialize();

    [DllImport("combase.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int WindowsCreateString(string sourceString, uint length, out IntPtr hstring);

    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int WindowsDeleteString(IntPtr hstring);

    [DllImport("combase.dll", ExactSpelling = true)]
    private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid, out IntPtr factory);

    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern void CoTaskMemFree(IntPtr pv);

    [DllImport("credui.dll", CharSet = CharSet.Unicode)]
    private static extern int CredUIPromptForWindowsCredentialsW(
        ref CREDUI_INFO pUiInfo,
        int dwAuthError,
        ref uint pulAuthPackage,
        IntPtr pvInAuthBuffer,
        uint ulInAuthBufferSize,
        out IntPtr ppvOutAuthBuffer,
        out uint pulOutAuthBufferSize,
        [MarshalAs(UnmanagedType.Bool)] ref bool pfSave,
        uint dwFlags);

    [DllImport("credui.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredUnPackAuthenticationBufferW(
        uint dwFlags,
        IntPtr pAuthBuffer,
        uint cbAuthBuffer,
        [Out] char[] pszUserName,
        ref uint pcchMaxUserName,
        [Out] char[] pszDomainName,
        ref uint pcchMaxDomainName,
        [Out] char[] pszPassword,
        ref uint pcchMaxPassword);

    [DllImport("credui.dll", CharSet = CharSet.Unicode)]
    private static extern int CredUIParseUserNameW(
        string pszUserName,
        [Out] char[] pszUser,
        uint ulUserMaxChars,
        [Out] char[] pszDomain,
        uint ulDomainMaxChars);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool LogonUserW(
        string lpszUsername,
        string? lpszDomain,
        nint lpszPassword,
        uint dwLogonType,
        uint dwLogonProvider,
        out IntPtr phToken);
}
