#nullable enable

using System;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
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
///      <c>IUserConsentVerifierInterop.RequestVerificationForWindowAsync(hwnd, reason)</c>.
///    - <see cref="WindowsHelloAvailability.DisabledByPolicy"/>: fails closed IMMEDIATELY
///      (NEVER falls back to CredUI, preserving organization policy).
///    - <see cref="WindowsHelloAvailability.DeviceNotPresent"/> or
///      <see cref="WindowsHelloAvailability.NotConfiguredForUser"/>: falls back to
///      <c>CredUIPromptForWindowsCredentialsW</c> verified explicitly via
///      <c>CredUnPackAuthenticationBufferW</c> + <c>CredUIParseUserNameW</c> +
///      <c>LogonUserW</c> + logon-token user SID match + <c>ZeroMemory</c>.
///    - Passwordless accounts / empty passwords fail closed (never click-through).
/// 2. Always mints a single-use SHA-256 digest-bound <see cref="OwnerAuthProof"/>
///    exclusively through <see cref="OwnerAuthAndGateModel.AuthenticateForOwnerProof"/>.
/// </summary>
public sealed class WindowsOwnerAuthenticator : IOwnerAuthenticator
{
    private readonly IWindowsOwnerAuthBackend _backend;
    private readonly nint _defaultParentHwnd;

    public WindowsOwnerAuthenticator(
        nint defaultParentHwnd = 0,
        IWindowsOwnerAuthBackend? backend = null)
    {
        _defaultParentHwnd = defaultParentHwnd;
        _backend = backend ?? Win32OwnerAuthBackend.Instance;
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
                // RFC 0028 §4.2 S4: NEVER fall back to CredUI when disabled by policy!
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
    /// Perform HWND-parented owner authentication and mint a single-use SHA-256
    /// digest-bound <see cref="OwnerAuthProof"/> via
    /// <see cref="OwnerAuthAndGateModel.AuthenticateForOwnerProof"/> (RFC 0028 §4.2, S5).
    /// </summary>
    public OwnerAuthProofResult AuthenticateForOwnerProof(
        nint parentHwnd,
        string reason,
        string changeDigest)
    {
        var bound = new WindowBoundAdapter(this, parentHwnd);
        return OwnerAuthAndGateModel.AuthenticateForOwnerProof(bound, reason, changeDigest);
    }

    private sealed class WindowBoundAdapter(WindowsOwnerAuthenticator owner, nint hwnd) : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) =>
            owner.AuthenticateForWindow(hwnd, reason);
    }
}

/// <summary>
/// Native Win32 implementation of <see cref="IWindowsOwnerAuthBackend"/> using
/// <c>CredUIPromptForWindowsCredentialsW</c> + <c>CredUnPackAuthenticationBufferW</c> +
/// <c>CredUIParseUserNameW</c> + <c>LogonUserW</c> + SID equality check +
/// <c>CryptographicOperations.ZeroMemory</c>, and WinRT COM interop activation
/// for <c>Windows.Security.Credentials.UI.UserConsentVerifier</c>
/// (<c>IUserConsentVerifierInterop</c>).
/// </summary>
public sealed class Win32OwnerAuthBackend : IWindowsOwnerAuthBackend
{
    public static readonly Win32OwnerAuthBackend Instance = new();

    private const uint CredUiWinGeneric = 0x00000001;
    private const uint CredUiWinEnumerateCurrentUser = 0x00000200;
    private const uint CredPackProtectedCredentials = 0x00000001;
    private const int ErrorCancelled = 1223;
    private const int ErrorInsufficientBuffer = 122;
    private const uint Logon32LogonInteractive = 2;
    private const uint Logon32LogonNetwork = 3;
    private const uint Logon32ProviderDefault = 0;

    // IID for Windows.Security.Credentials.UI.IUserConsentVerifierStatics
    private static readonly Guid IidUserConsentVerifierStatics = new("AF4F3F91-564C-4DDC-B8B5-973447627C65");
    // IID for IUserConsentVerifierInterop (userconsentverifierinterop.h)
    private static readonly Guid IidUserConsentVerifierInterop = new("39E050C3-4E74-441A-8DC0-B81104DF949C");
    private const string UserConsentVerifierClassName = "Windows.Security.Credentials.UI.UserConsentVerifier";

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
                return WindowsHelloAvailability.NotConfiguredForUser;
            }
            var iid = IidUserConsentVerifierStatics;
            hr = RoGetActivationFactory(hString, ref iid, out factoryPtr);
            if (hr < 0 || factoryPtr == IntPtr.Zero)
            {
                return WindowsHelloAvailability.NotConfiguredForUser;
            }

            // Vtable slot 6 on IUserConsentVerifierStatics is CheckAvailabilityAsync(out IAsyncOperation<UserConsentVerifierAvailability>)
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
                if (!WaitForWinRtAsyncOperationInt32(asyncOpPtr, out var rawVal))
                {
                    return WindowsHelloAvailability.UnknownError;
                }
                return rawVal switch
                {
                    0 => WindowsHelloAvailability.Available,
                    1 => WindowsHelloAvailability.DeviceNotPresent,
                    2 => WindowsHelloAvailability.NotConfiguredForUser,
                    3 => WindowsHelloAvailability.DisabledByPolicy,
                    4 => WindowsHelloAvailability.DeviceBusy,
                    _ => WindowsHelloAvailability.UnknownError,
                };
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
                return WindowsHelloVerificationResult.NotConfiguredForUser;
            }

            // Vtable slot 6 on IUserConsentVerifierInterop is RequestVerificationForWindowAsync(HWND, HSTRING, REFIID, void**)
            var vtable = Marshal.ReadIntPtr(interopPtr);
            var reqFnPtr = Marshal.ReadIntPtr(vtable, 6 * IntPtr.Size);
            var reqFn = Marshal.GetDelegateForFunctionPointer<RequestVerificationForWindowAsyncDelegate>(reqFnPtr);
            var asyncIid = new Guid("00000036-0000-0000-C000-000000000046"); // IAsyncInfo base
            hr = reqFn(interopPtr, parentHwnd, reasonHString, ref asyncIid, out var asyncOpPtr);
            if (hr < 0 || asyncOpPtr == IntPtr.Zero)
            {
                return WindowsHelloVerificationResult.UnknownError;
            }
            try
            {
                if (!WaitForWinRtAsyncOperationInt32(asyncOpPtr, out var rawVal))
                {
                    return WindowsHelloVerificationResult.UnknownError;
                }
                return rawVal switch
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

    [SupportedOSPlatform("windows")]
    private static bool WaitForWinRtAsyncOperationInt32(IntPtr asyncOpPtr, out int resultValue)
    {
        resultValue = -1;
        // Poll IAsyncInfo::get_Status (IInspectable 6 + IAsyncInfo Id=6, Status=7 -> vtable slot 7).
        var asyncInfoIid = new Guid("00000036-0000-0000-C000-000000000046");
        var hr = Marshal.QueryInterface(asyncOpPtr, ref asyncInfoIid, out var asyncInfoPtr);
        if (hr < 0 || asyncInfoPtr == IntPtr.Zero)
        {
            return false;
        }
        try
        {
            var infoVtable = Marshal.ReadIntPtr(asyncInfoPtr);
            var getStatus = Marshal.GetDelegateForFunctionPointer<GetAsyncStatusDelegate>(
                Marshal.ReadIntPtr(infoVtable, 7 * IntPtr.Size));

            var deadline = Environment.TickCount64 + 120_000;
            while (Environment.TickCount64 < deadline)
            {
                if (getStatus(asyncInfoPtr, out var status) < 0)
                {
                    return false;
                }
                if (status == 1) // Completed
                {
                    // IAsyncOperation<T>::GetResults is vtable slot 8 on the IAsyncOperation interface.
                    var opVtable = Marshal.ReadIntPtr(asyncOpPtr);
                    var getResults = Marshal.GetDelegateForFunctionPointer<GetAsyncResultInt32Delegate>(
                        Marshal.ReadIntPtr(opVtable, 8 * IntPtr.Size));
                    return getResults(asyncOpPtr, out resultValue) >= 0;
                }
                if (status == 2) // Canceled
                {
                    resultValue = (int)WindowsHelloVerificationResult.Canceled;
                    return true;
                }
                if (status == 3) // Error
                {
                    return false;
                }
                System.Threading.Thread.Sleep(25);
            }
            return false;
        }
        finally
        {
            Marshal.Release(asyncInfoPtr);
        }
    }

    [SupportedOSPlatform("windows")]
    private static CredentialFallbackStatus PromptAndVerifyOsCredentialsWin32(nint parentHwnd, string reason)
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
                // Retry without CredPackProtectedCredentials flag if buffer was unpacked plain.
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
            var rawPass = ExtractNulTerminated(passBuf);

            // RFC 0028 §4.2 S4: passwordless accounts / empty passwords MUST fail closed!
            if (string.IsNullOrEmpty(rawUser) || string.IsNullOrEmpty(rawPass))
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
                    domainToLogon = string.IsNullOrEmpty(dom) ? "." : dom;
                }
                else
                {
                    userToLogon = rawUser;
                    domainToLogon = string.IsNullOrEmpty(rawDomain) ? "." : rawDomain;
                }

                var loggedOn = LogonUserW(
                    userToLogon,
                    domainToLogon,
                    rawPass,
                    Logon32LogonInteractive,
                    Logon32ProviderDefault,
                    out var tokenPtr);
                if (!loggedOn)
                {
                    // Fallback for Microsoft / Entra ID cached credentials.
                    loggedOn = LogonUserW(
                        userToLogon,
                        domainToLogon,
                        rawPass,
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

    private static string ExtractNulTerminated(char[] buf)
    {
        var nul = Array.IndexOf(buf, '\0');
        return nul >= 0 ? new string(buf, 0, nul) : new string(buf);
    }

    private static void ZeroCharArray(char[] chars)
    {
        CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(chars.AsSpan()));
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
    private delegate int GetAsyncStatusDelegate(IntPtr self, out int status);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetAsyncResultInt32Delegate(IntPtr self, out int result);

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
        string lpszPassword,
        uint dwLogonType,
        uint dwLogonProvider,
        out IntPtr phToken);
}
