// macOS window capture via ScreenCaptureKit SCScreenshotManager (macOS 14+, RFC 0016 section 5.3, D26).
//
// CGWindowListCreateImage is deprecated from macOS 14 and is not used.
// Window matching uses SCShareableContent (by windowID, or by pid + title + frame)
// without calling any private AX-to-CGWindowID symbol.

import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

func captureWindowPng(windowId: String) throws -> WireCapture {
    guard CGPreflightScreenCaptureAccess() else {
        throw HelperError(
            code: "macos-app-no-screen-recording",
            message: "Browxai Desktop Helper needs Screen Recording permission. Allow Screen Recording for Browxai Desktop Helper in Browxai, Permissions. (permission.screen-recording-missing)"
        )
    }

    let semaphore = DispatchSemaphore(value: 0)
    var captured: WireCapture? = nil
    var failure: HelperError? = nil

    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let targetWindow = matchShareableWindow(windowId: windowId, in: content.windows) else {
                failure = HelperError(
                    code: "desktop-window-not-found",
                    message: "window '\(windowId)' was not found in SCShareableContent"
                )
                semaphore.signal()
                return
            }
            let filter = SCContentFilter(desktopIndependentWindow: targetWindow)
            let config = SCStreamConfiguration()
            let scale = Int(max(1.0, filter.pointPixelScale))
            config.width = max(1, Int(targetWindow.frame.width) * scale)
            config.height = max(1, Int(targetWindow.frame.height) * scale)
            config.showsCursor = false

            let image = try await SCScreenshotManager.captureImage(
                contentFilter: filter,
                configuration: config
            )
            let pngData = try encodePng(image)
            captured = WireCapture(
                pngBase64: pngData.base64EncodedString(),
                width: image.width,
                height: image.height
            )
        } catch let err as HelperError {
            failure = err
        } catch {
            failure = HelperError(
                code: "desktop-capture-failed",
                message: "ScreenCaptureKit capture failed: \(error.localizedDescription)"
            )
        }
        semaphore.signal()
    }

    let waitResult = semaphore.wait(timeout: .now() + .seconds(15))
    if waitResult == .timedOut {
        throw HelperError(
            code: "desktop-helper-timeout",
            message: "window capture timed out after 15 seconds"
        )
    }
    if let err = failure {
        throw err
    }
    guard let result = captured else {
        throw HelperError(
            code: "desktop-capture-failed",
            message: "window capture returned no image"
        )
    }
    return result
}

private func matchShareableWindow(windowId: String, in windows: [SCWindow]) -> SCWindow? {
    if let numericId = UInt32(windowId),
        let exact = windows.first(where: { $0.windowID == numericId })
    {
        return exact
    }
    // Fallback when windowId is synthetic ("ax-<pid>-<index>"): match by owning pid, title, and frame.
    // No match is `desktop-window-not-found`: another window of the app may show another document.
    let parts = windowId.split(separator: "-")
    if parts.count == 3, parts[0] == "ax",
        let pid = Int32(parts[1]),
        let axWins = try? listWindows(pid: pid),
        let target = axWins.first(where: { $0.windowId == windowId })
    {
        let targetRect = CGRect(
            x: target.frame.x,
            y: target.frame.y,
            width: target.frame.width,
            height: target.frame.height
        )
        return windows.first(where: { sc in
            guard sc.owningApplication?.processID == pid else { return false }
            let titleMatches = (sc.title ?? "") == target.title
            let frameMatches =
                abs(sc.frame.origin.x - targetRect.origin.x) <= 4
                && abs(sc.frame.origin.y - targetRect.origin.y) <= 4
                && abs(sc.frame.size.width - targetRect.size.width) <= 4
                && abs(sc.frame.size.height - targetRect.size.height) <= 4
            return titleMatches && frameMatches
        })
    }
    return nil
}

private func encodePng(_ image: CGImage) throws -> Data {
    let mutableData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(
        mutableData,
        UTType.png.identifier as CFString,
        1,
        nil
    ) else {
        throw HelperError(
            code: "desktop-capture-failed",
            message: "could not create PNG encoder"
        )
    }
    CGImageDestinationAddImage(dest, image, nil)
    guard CGImageDestinationFinalize(dest) else {
        throw HelperError(
            code: "desktop-capture-failed",
            message: "PNG finalization failed"
        )
    }
    return mutableData as Data
}
