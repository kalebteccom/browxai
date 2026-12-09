// Safe atomic IO for `desktop-app-usage.json` and coordinator for inbound
// `desktop-open-notice` frames (RFC 0025 Slice P6).
//
// SECURITY:
// - Strict directory chain trust (`directoryChainIsTrusted`) and home-folder
//   containment before reading or writing. Only `Library/Application Support/Browxai`
//   is created (mode 0700) when missing, never any parent above it.
// - Never follows symlinks (`lstat` + `O_NOFOLLOW` + `fstat` on the open fd) and
//   refuses files owned by another user, non-regular files, or files over
//   `desktopUsageMaxBytes` (64 KiB).
// - Atomic write via `O_CREAT | O_EXCL | O_NOFOLLOW` temp file at mode 0600,
//   `fchmod(0600)`, `fsync` file, symlink re-check on target, `rename(2)`, and
//   `fsync` directory.
// - Losing or corrupting `desktop-app-usage.json` only loses a display column,
//   so a corrupt regular user-owned file resets cleanly to a fresh table while
//   unsafe files (symlinks, other-owner, oversized) are refused untouched.

import Darwin
import Foundation

enum DesktopUsageWriteResult: Equatable {
    case written(DesktopAppUsage)
    case refused(String)
}

private func usageWriteAll(_ fd: Int32, _ data: Data) -> Bool {
    var offset = 0
    return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
        guard let base = raw.baseAddress else { return true }
        while offset < data.count {
            let n = write(fd, base + offset, data.count - offset)
            if n < 0 {
                if errno == EINTR { continue }
                return false
            }
            offset += n
        }
        return true
    }
}

private func usageRandomHex() -> String {
    var bytes = [UInt8](repeating: 0, count: 8)
    arc4random_buf(&bytes, bytes.count)
    return bytes.map { String(format: "%02x", $0) }.joined()
}

private func isPlainDirectory(_ path: String) -> Bool {
    var st = stat()
    return lstat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR
}

/// Resolve and verify the app's support directory inside `home`, creating the
/// final `Browxai` directory at mode 0700 when absent. Refuses symlinks,
/// untrusted directory chains, or paths outside `home`.
private func trustedUsageDirectory(path: String, home: String) -> String? {
    let directory = (path as NSString).deletingLastPathComponent
    guard let realHome = resolveRealPath(home) else { return nil }
    var dirStat = stat()
    if lstat(directory, &dirStat) == 0 {
        guard (dirStat.st_mode & S_IFMT) == S_IFDIR, dirStat.st_uid == getuid() else { return nil }
    } else if errno == ENOENT {
        let parent = (directory as NSString).deletingLastPathComponent
        guard let realParent = resolveRealPath(parent),
            isResolvedPathContained(childPath: realParent, insideBasePath: realHome),
            directoryChainIsTrusted(startingAt: realParent)
        else { return nil }
        let created = realParent + "/" + (directory as NSString).lastPathComponent
        if mkdir(created, 0o700) != 0 && errno != EEXIST { return nil }
    } else {
        return nil
    }
    guard let realDirectory = resolveRealPath(directory),
        isPlainDirectory(realDirectory),
        isResolvedPathContained(childPath: realDirectory, insideBasePath: realHome),
        directoryChainIsTrusted(startingAt: realDirectory)
    else { return nil }
    return realDirectory
}

/// Read `desktop-app-usage.json` under W1/W2 safety rules. Returns nil when
/// absent, unreadable, unsafe, or invalid.
func readDesktopAppUsage(home: String = NSHomeDirectory()) -> DesktopAppUsage? {
    let path = desktopUsagePath(home: home)
    guard case .bytes(let data) = readCapabilityFile(
        path: path, home: home, maxBytes: desktopUsageMaxBytes)
    else { return nil }
    guard case .success(let usage) = parseDesktopAppUsage(data) else { return nil }
    return usage
}

/// Safely record `bundleID` as used at `date` in `desktop-app-usage.json` using
/// atomic `O_NOFOLLOW` / `0600` temp-file replacement.
func writeDesktopAppUsage(
    recording bundleID: String,
    at date: Date = Date(),
    home: String = NSHomeDirectory()
) -> DesktopUsageWriteResult {
    guard isValidBundleId(bundleID), !isBuiltInPermabanned(bundleID),
        !operatorHasControlChar(bundleID), operatorJSLength(bundleID) <= operatorMaxDesktopIdChars
    else {
        return .refused("invalid-bundle-id")
    }
    let path = desktopUsagePath(home: home)
    guard let realDirectory = trustedUsageDirectory(path: path, home: home) else {
        return .refused("untrusted-directory")
    }
    let fileName = (path as NSString).lastPathComponent
    let realPath = realDirectory + "/" + fileName

    let current: DesktopAppUsage?
    switch readCapabilityFile(path: realPath, home: home, maxBytes: desktopUsageMaxBytes) {
    case .absent:
        current = nil
    case .unreadable:
        // Symlink, non-regular file, wrong owner, or oversized file: refuse without touching it.
        return .refused("unsafe-target")
    case .bytes(let data):
        // Regular, user-owned, within size cap: reset cleanly if corrupt JSON.
        if case .success(let parsed) = parseDesktopAppUsage(data) {
            current = parsed
        } else {
            current = nil
        }
    }

    guard let updated = recordDesktopAppUse(current, bundleID: bundleID, at: date),
        let encoded = encodeDesktopAppUsage(updated)
    else { return .refused("encode-failed") }

    let tempPath = realDirectory + "/" + settingsTempName(fileName: fileName, suffix: usageRandomHex())
    let tfd = open(tempPath, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard tfd >= 0 else { return .refused("temp-open-failed") }
    let ok = usageWriteAll(tfd, encoded) && fchmod(tfd, 0o600) == 0 && fsync(tfd) == 0
    close(tfd)
    guard ok else {
        unlink(tempPath)
        return .refused("temp-write-failed")
    }

    // Re-check target immediately before rename so a symlink swap cannot be overwritten.
    var targetStat = stat()
    if lstat(realPath, &targetStat) == 0 {
        guard (targetStat.st_mode & S_IFMT) == S_IFREG, targetStat.st_uid == getuid() else {
            unlink(tempPath)
            return .refused("unsafe-target")
        }
    } else if errno != ENOENT {
        unlink(tempPath)
        return .refused("unsafe-target")
    }

    guard rename(tempPath, realPath) == 0 else {
        unlink(tempPath)
        return .refused("rename-failed")
    }
    let dfd = open(realDirectory, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    if dfd >= 0 {
        fsync(dfd)
        close(dfd)
    }
    return .written(updated)
}

/// Read and verify the current settings file and keychain seal, returning the
/// safe `OperatorDesktopLists` payload to push on connect/reconnect (or nil
/// for an unmigrated v1 file without a seal key).
func readVerifiedLiveDesktopLists(
    home: String = NSHomeDirectory(),
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore()
) -> OperatorDesktopLists? {
    buildLiveDesktopListsPayload(
        settingsState: readDaemonSettings(home: home),
        keychain: keychain.read())
}

/// Read, verify, and push live desktop permission lists through `send`.
/// Returns true if sent (or if no frame is needed for legacy v1), false if
/// `send` reported that the frame could not be sent right now.
@discardableResult
func syncVerifiedLiveDesktopLists(
    home: String = NSHomeDirectory(),
    keychain: DesktopSealKeychainStore = LoginKeychainDesktopSealStore(),
    send: (OperatorDesktopLists) -> Bool
) -> Bool {
    guard let lists = readVerifiedLiveDesktopLists(home: home, keychain: keychain) else {
        return true
    }
    return send(lists)
}

/// Handles inbound `desktop-open-notice` frames off the main thread:
/// 1. Updates in-memory last-used timestamps immediately and coalesces atomic
///    disk writes to `desktop-app-usage.json` to at most once per app ID per
///    `minWriteInterval` seconds (default 60s).
/// 2. On EVERY high-reach saved-allow open (R5, NEVER suppressed by the 60s
///    disk-write coalescing above), resolves installed bundle display name and
///    delivers BOTH the localized status-item line (`onNotice` / `onPassiveNotice`)
///    AND the passive macOS user notification (`notifier`).
final class DesktopOpenNoticeCoordinator {
    private let facts: DesktopAppFactsProvider
    private let factsTimeout: TimeInterval
    private let strings: AppStrings
    private let now: () -> Date
    private let recordUsage: (String, Date) -> DesktopUsageWriteResult
    private let ioQueue = DispatchQueue(label: "com.kalebtec.browxai.desktop-usage", qos: .utility)
    private var coalescer: DesktopUsageWriteCoalescer
    private let deliver: (@escaping () -> Void) -> Void
    private let notifier: DesktopOpenUserNotifier
    private let onNotice: (String) -> Void
    private let onPassiveNotice: ((DesktopOpenPassiveNotice) -> Void)?

    init(
        facts: DesktopAppFactsProvider,
        factsTimeout: TimeInterval = desktopAppFactsTimeoutSeconds,
        strings: AppStrings = .mainBundle,
        now: @escaping () -> Date = Date.init,
        home: String = NSHomeDirectory(),
        minWriteInterval: TimeInterval = desktopUsageWriteIntervalSeconds,
        recordUsage: ((String, Date) -> DesktopUsageWriteResult)? = nil,
        deliver: @escaping (@escaping () -> Void) -> Void = { DispatchQueue.main.async(execute: $0) },
        notifier: DesktopOpenUserNotifier = NoopDesktopOpenUserNotifier(),
        onPassiveNotice: ((DesktopOpenPassiveNotice) -> Void)? = nil,
        onNotice: @escaping (String) -> Void
    ) {
        self.facts = facts
        self.factsTimeout = factsTimeout
        self.strings = strings
        self.now = now
        self.coalescer = DesktopUsageWriteCoalescer(
            initial: readDesktopAppUsage(home: home),
            minInterval: minWriteInterval)
        self.recordUsage = recordUsage ?? { bundleID, stamp in
            writeDesktopAppUsage(recording: bundleID, at: stamp, home: home)
        }
        self.deliver = deliver
        self.notifier = notifier
        self.onPassiveNotice = onPassiveNotice
        self.onNotice = onNotice
    }

    func handle(_ notice: OperatorDesktopOpenNotice) {
        guard isValidBundleId(notice.app), !isBuiltInPermabanned(notice.app) else { return }
        let stamp = now()
        ioQueue.async { [weak self] in
            guard let self = self else { return }
            if self.coalescer.recordAndShouldFlush(bundleID: notice.app, at: stamp) {
                _ = self.recordUsage(notice.app, stamp)
            }
        }
        // Passive notice surfaces on EVERY R5 open (never coalesced with disk writes).
        guard desktopOpenNeedsPassiveNotice(notice) else { return }
        facts.resolveAppFacts(bundleID: notice.app, timeout: factsTimeout) { [weak self] appFacts in
            guard let self = self,
                let payload = buildDesktopOpenPassiveNoticePayload(notice, facts: appFacts, strings: self.strings)
            else { return }
            self.deliver {
                self.onNotice(payload.message)
                self.onPassiveNotice?(payload)
                self.notifier.postPassiveNotice(payload)
            }
        }
    }

    /// Snapshot of the latest in-memory usage table (including coalesced opens).
    func snapshotUsage() -> DesktopAppUsage {
        ioQueue.sync { coalescer.usage }
    }

    /// Tests: wait for pending usage writes to finish.
    func drain() { ioQueue.sync {} }
}
