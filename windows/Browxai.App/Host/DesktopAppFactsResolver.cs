#nullable enable

using System;
using System.Diagnostics;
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
/// - Delegates signature verification strictly to <see cref="WindowsAuthenticodeVerifier"/>
///   (single <c>FILE_SHARE_READ</c> handle, cache-only whole-chain revocation, catalog lookup on
///   the same handle, and <c>WTHelper*</c> verified trust-state extraction; zero <c>CryptQueryObject</c>).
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
        var displayName = ReadDisplayName(canonicalPath) ?? Path.GetFileNameWithoutExtension(canonicalPath);
        var verification = WindowsAuthenticodeVerifier.VerifyFile(canonicalPath);

        return new DesktopAppFacts(
            DisplayName: displayName,
            Signer: verification.Signer,
            BundleOrExecutablePath: canonicalPath);
    }

    private static string? ReadDisplayName(string executablePath)
    {
        try
        {
            var info = FileVersionInfo.GetVersionInfo(executablePath);
            if (!string.IsNullOrWhiteSpace(info.FileDescription))
            {
                return info.FileDescription;
            }
            if (!string.IsNullOrWhiteSpace(info.ProductName))
            {
                return info.ProductName;
            }
        }
        catch
        {
            // Fall back cleanly to filename stem.
        }
        return null;
    }
}
