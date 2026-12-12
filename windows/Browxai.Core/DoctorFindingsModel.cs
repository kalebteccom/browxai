#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;

namespace Browxai.Core;

public enum DoctorInstallKind { Npm, Runtime, App }

public enum DoctorScreenRecordingFact { Held, Missing, NeedsRelaunch }

public enum DoctorApprovalsChannelFact
{
    Ready,
    Waiting,
    OffFailed,
    OffAnotherInstance,
    OffUnsigned,
}

/// <summary>
/// Every fact a doctor detector reads (mirrors <c>DoctorFacts</c> in
/// <c>src/doctor/findings-from.ts</c> and <c>macos/launcher/status-health-model.swift</c>).
/// Null means not probed, never false.
/// </summary>
public sealed record DoctorFacts
{
    public DoctorFindingPlatform Platform { get; init; } = DoctorFindingPlatform.Windows;
    public DoctorInstallKind? InstallKind { get; init; }
    public int? NodeMajor { get; init; }
    public bool? InstallCliBuilt { get; init; }
    public bool? AppInstalled { get; init; }
    public bool? AppSignatureValid { get; init; }
    public bool? AppInApplications { get; init; }
    public bool? CommandOnPath { get; init; }
    public bool? CommandShadowed { get; init; }
    public bool? ServiceRegistered { get; init; }
    public bool? ServiceNeedsApproval { get; init; }
    public bool? ServiceRunning { get; init; }
    public bool? ServiceAnswering { get; init; }
    public IReadOnlyList<string>? CapabilitiesEffective { get; init; }
    public bool? HelperRunning { get; init; }
    public bool? PermissionAccessibility { get; init; }
    public DoctorScreenRecordingFact? PermissionScreenRecording { get; init; }
    public DoctorApprovalsChannelFact? ApprovalsChannel { get; init; }
    public bool? ApprovalsTokenValid { get; init; }
    public bool? OwnerAuthAvailable { get; init; }
    public IReadOnlyList<string>? ClientsConnected { get; init; }
    public IReadOnlyList<string>? ClientsStale { get; init; }
    public IReadOnlyList<string>? ClientsOwnServer { get; init; }
    public int? ConsentRecordedVersion { get; init; }
    public int? ConsentCurrentVersion { get; init; }
    public bool? SettingsFailedClosed { get; init; }
    public bool? SettingsSavedListNarrows { get; init; }
    public bool? BrowserAvailable { get; init; }
    public bool? WorkspaceWritable { get; init; }
    public int? DesktopAppsListed { get; init; }
    public bool? DesktopAtspiReachable { get; init; }
    public bool? CredentialsProviderFound { get; init; }
    public bool? WindowsLongPathsEnabled { get; init; }
    public bool? WindowsWorkspacePathLong { get; init; }
    public bool? WindowsPowershellBlocksScripts { get; init; }
    public bool? WindowsPathShimOnPath { get; init; }
    public bool? WindowsInteractiveSession { get; init; }
    public bool? WindowsOnedriveWorkspace { get; init; }
    public bool? WindowsDefenderQuarantineHint { get; init; }
}

/// <summary>
/// Evaluates the closed set of 36 doctor detectors against <see cref="DoctorFindingsRegistry.Specs"/>
/// (exact parity with <c>src/doctor/findings-from.ts</c> and <c>test/fixtures/doctor/facts-to-findings.json</c>).
/// </summary>
public static class DoctorFindingsModel
{
    private static bool HasEffectiveCapability(DoctorFacts f, string cap) =>
        f.CapabilitiesEffective is not null && f.CapabilitiesEffective.Contains(cap, StringComparer.Ordinal);

    private static bool IsDesktopOn(DoctorFacts f) => HasEffectiveCapability(f, "native-desktop");

    private static bool IsNonEmpty(IReadOnlyList<string>? list) => list is not null && list.Count > 0;

    private static bool IsConsentPending(DoctorFacts f)
    {
        if (f.ConsentCurrentVersion is null) return false;
        if (f.ConsentRecordedVersion is null) return true;
        return f.ConsentRecordedVersion.Value < f.ConsentCurrentVersion.Value;
    }

    public static bool EvaluateDetector(string detectorId, DoctorFacts f) => detectorId switch
    {
        "node-below-22" => f.InstallKind is not null && f.InstallKind != DoctorInstallKind.App && f.NodeMajor is < 22,
        "cli-build-missing" => f.InstallCliBuilt == false,
        "app-signature-invalid" => f.AppInstalled == true && f.AppSignatureValid == false,
        "app-outside-applications" => f.AppInstalled == true && f.AppInApplications == false,
        "command-not-on-path" => f.CommandOnPath == false && f.CommandShadowed != true,
        "command-shadowed" => f.CommandShadowed == true,
        "service-not-registered" => f.ServiceRegistered == false && f.ServiceNeedsApproval != true,
        "service-needs-approval" => f.ServiceNeedsApproval == true,
        "service-not-running" => f.ServiceRegistered == true && f.ServiceRunning == false,
        "service-not-answering" => f.ServiceRunning == true && f.ServiceAnswering == false,
        "helper-not-running" => IsDesktopOn(f) && f.HelperRunning == false,
        "accessibility-missing" => IsDesktopOn(f) && f.PermissionAccessibility == false,
        "screen-recording-missing" => IsDesktopOn(f) && f.PermissionScreenRecording == DoctorScreenRecordingFact.Missing,
        "screen-recording-needs-relaunch" => IsDesktopOn(f) && f.PermissionScreenRecording == DoctorScreenRecordingFact.NeedsRelaunch,
        "approvals-channel-failed" => f.ApprovalsChannel == DoctorApprovalsChannelFact.OffFailed,
        "approvals-another-instance" => f.ApprovalsChannel == DoctorApprovalsChannelFact.OffAnotherInstance,
        "approvals-unsigned" => f.ApprovalsChannel == DoctorApprovalsChannelFact.OffUnsigned,
        "approvals-token-invalid" => f.ApprovalsTokenValid == false,
        "owner-auth-unavailable" => f.OwnerAuthAvailable == false,
        "clients-none" => f.ClientsConnected is not null && f.ClientsConnected.Count == 0,
        "client-entry-stale" => IsNonEmpty(f.ClientsStale),
        "client-entry-own-server" => f.AppInstalled == true && IsNonEmpty(f.ClientsOwnServer),
        "consent-missing-or-old" => IsConsentPending(f),
        "settings-failed-closed" => f.SettingsFailedClosed == true,
        "saved-list-narrows" => f.SettingsSavedListNarrows == true,
        "browser-unavailable" => f.BrowserAvailable == false,
        "workspace-not-writable" => f.WorkspaceWritable == false,
        "desktop-no-apps" => IsDesktopOn(f) && f.DesktopAppsListed == 0,
        "atspi-unreachable" => IsDesktopOn(f) && f.DesktopAtspiReachable == false,
        "credentials-provider-missing" => HasEffectiveCapability(f, "credentials") && f.CredentialsProviderFound == false,
        "windows-long-paths-disabled" => f.WindowsLongPathsEnabled == false && f.WindowsWorkspacePathLong == true,
        "windows-powershell-policy-restricted" => f.WindowsPowershellBlocksScripts == true,
        "windows-path-shim-missing" => f.WindowsPathShimOnPath == false,
        "windows-not-interactive-session" => IsDesktopOn(f) && f.WindowsInteractiveSession == false,
        "windows-onedrive-workspace" => f.WindowsOnedriveWorkspace == true,
        "windows-defender-quarantine-hint" => f.WindowsDefenderQuarantineHint == true,
        _ => false,
    };

    public static IReadOnlyList<DoctorFindingSpec> FindingsFrom(
        DoctorFacts facts,
        DoctorFindingSurface surface,
        IReadOnlyList<DoctorFindingSpec>? specs = null)
    {
        var table = specs ?? DoctorFindingsRegistry.Specs;
        return table
            .Where(s => s.Surfaces.Contains(surface)
                && s.Platforms.Contains(facts.Platform)
                && EvaluateDetector(s.Detect, facts))
            .ToList();
    }
}
