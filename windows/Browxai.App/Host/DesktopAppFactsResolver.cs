#nullable enable

using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;

namespace Browxai.App.Host;

/// <summary>
/// Resolves canonical Windows desktop app display name, executable path, and verified
/// Authenticode signer facts for <see cref="OperatorPromptFlow"/> (RFC 0028 section 4.1; S1, S2).
///
/// Security invariants:
/// - Always resolves NTFS junctions and symlinks through <see cref="WindowsPathResolver.Default"/>
///   (<c>GetFinalPathNameByHandle</c>) and refuses UNC/ADS/reserved/8.3 paths before opening.
/// - Delegates both PE <c>VS_VERSION_INFO</c> display-name extraction and Authenticode verification
///   strictly to <see cref="WindowsAuthenticodeVerifier"/> on a single <c>FILE_SHARE_READ</c> handle
///   (zero path-based <c>FileVersionInfo.GetVersionInfo</c>, zero <c>CryptQueryObject</c>).
/// </summary>
public static class DesktopAppFactsResolver
{
    public static Task<DesktopAppFacts> ResolveAsync(string rawAppIdentity, CancellationToken ct = default) =>
        Task.Run(() => Resolve(rawAppIdentity), ct);

    public static DesktopAppFacts Resolve(string rawAppIdentity)
    {
        var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(rawAppIdentity);
        if (parsed is null)
        {
            return DesktopAppFacts.Empty;
        }

        if (parsed.Form == WindowsDesktopIdentityForm.Aumid)
        {
            var canonical = OperatorPromptModel.FormatWindowsCanonicalIdentity(rawAppIdentity);
            // Unverified MSIX publisher lookup fails closed to SignatureNotChecked (non-rememberable) in W2d.
            return new DesktopAppFacts(
                DisplayName: canonical,
                Signer: DesktopAppSigner.SignatureNotChecked,
                BundleOrExecutablePath: null);
        }

        // Resolve NTFS junctions/symlinks via GetFinalPathNameByHandle before touching PE metadata or trust APIs.
        var resolved = WindowsPathResolver.Default.ResolveFinalCanonicalPath(parsed.CanonicalValue);
        if (!resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath) || !File.Exists(resolved.CanonicalPath))
        {
            return new DesktopAppFacts(
                DisplayName: OperatorPromptModel.FormatWindowsCanonicalIdentity(rawAppIdentity),
                Signer: DesktopAppSigner.SignatureNotChecked,
                BundleOrExecutablePath: null);
        }

        var canonicalPath = resolved.CanonicalPath;
        var verification = WindowsAuthenticodeVerifier.VerifyFile(canonicalPath);
        var displayName = !string.IsNullOrWhiteSpace(verification.DisplayName)
            ? verification.DisplayName
            : Path.GetFileNameWithoutExtension(canonicalPath);

        return new DesktopAppFacts(
            DisplayName: displayName,
            Signer: verification.Signer,
            BundleOrExecutablePath: canonicalPath);
    }
}
