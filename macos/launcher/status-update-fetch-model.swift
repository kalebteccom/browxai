// The update check over an injectable transport (RFC 0022 section 4.1): the one
// request, what each answer means, and the state the app writes afterwards. Pure
// apart from the transport it is handed: the launcher passes the URLSession
// transport of status-update-session-io.swift, the self-check a fake, so no test
// reaches the network.
//
// The check makes one GET to the pinned `releases/latest` URL. It sets four
// headers: `Accept`, a fixed `User-Agent` with no version, `Accept-Language: en`
// so the Mac's languages are not sent, and `If-None-Match` only when this
// process still holds the body that ETag names. A 304 then
// re-evaluates that body with the current clock and state, so a release held back
// by the 24 hour delay is offered once the delay has passed.

import Foundation

let updateCheckAcceptHeader = "application/vnd.github+json"
/// No version, no build, no identifier (RFC 0022 section 4.1, T12).
let updateCheckUserAgent = "Browxai-update-check"
/// Fixed, so URLSession does not send the Mac's preferred languages (T12).
let updateCheckAcceptLanguage = "en"
let updateRequestTimeout: TimeInterval = 15
let updateResourceTimeout: TimeInterval = 30
/// A rate-limit reset further ahead than this is read as this, so a forged or
/// wrong header cannot stop checks for longer than one backoff step at most.
let maxUpdateRateLimitWait: TimeInterval = updateBackoffMax
/// The shortest wait a rate-limit answer imposes.
let minUpdateRateLimitWait: TimeInterval = 60

// MARK: - Transport

struct UpdateHTTPRequest: Equatable {
    var url: String
    /// Header name and value, in the order they are set.
    var headers: [UpdateHeader]
}

struct UpdateHeader: Equatable {
    var name: String
    var value: String
}

struct UpdateHTTPResponse: Equatable {
    var status: Int
    /// Header names in lower case.
    var headers: [String: String]
    var body: Data
}

/// Why no HTTP answer arrived, in stable codes.
enum UpdateTransportFailure: Error, Equatable {
    /// No network, no DNS answer, no connection, or the connection dropped.
    case offline
    case timedOut
    /// TLS or App Transport Security refused the connection.
    case tls
    /// A redirect the F2 rule refused, or more than `maxUpdateRedirects`.
    case redirectRefused
    /// More body bytes than the cap; the transfer was stopped there.
    case tooLarge
    /// The server asked for credentials; the session offers none.
    case authenticationRequired
    /// The request was not made: the URL is not https.
    case badURL
    case other(Int)

    var code: String {
        switch self {
        case .offline: return "offline"
        case .timedOut: return "timed-out"
        case .tls: return "tls"
        case .redirectRefused: return "redirect-refused"
        case .tooLarge: return "too-large"
        case .authenticationRequired: return "authentication-required"
        case .badURL: return "bad-url"
        case .other(let n): return "network-\(n)"
        }
    }

    /// "Could not reach GitHub" in the status line (section 4.1, offline).
    var isUnreachable: Bool {
        switch self {
        case .offline, .timedOut: return true
        case .tls, .redirectRefused, .tooLarge, .authenticationRequired, .badURL, .other: return false
        }
    }
}

/// One request, one answer or one failure. Blocking; the launcher calls it off
/// the main thread.
protocol UpdateTransport {
    func send(_ request: UpdateHTTPRequest) -> Result<UpdateHTTPResponse, UpdateTransportFailure>
}

/// The URLError codes the transport maps, as raw values so the mapping is pure.
func updateTransportFailure(urlErrorCode code: Int) -> UpdateTransportFailure {
    switch URLError.Code(rawValue: code) {
    case .notConnectedToInternet, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost,
        .dnsLookupFailed, .internationalRoamingOff, .callIsActive, .dataNotAllowed:
        return .offline
    case .timedOut:
        return .timedOut
    case .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted,
        .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid, .clientCertificateRejected,
        .clientCertificateRequired, .appTransportSecurityRequiresSecureConnection:
        return .tls
    case .httpTooManyRedirects, .redirectToNonExistentLocation:
        return .redirectRefused
    case .dataLengthExceedsMaximum:
        return .tooLarge
    case .userAuthenticationRequired, .userCancelledAuthentication:
        return .authenticationRequired
    case .badURL, .unsupportedURL:
        return .badURL
    default:
        return .other(code)
    }
}

// MARK: - This copy

/// The `lipo -archs` names for the Mach-O CPU types `Bundle.executableArchitectures`
/// reports (section 4.2). A type other than arm64 and x86_64 is named by number,
/// which `updateArchLabel` then refuses.
func updateArchitectureNames(cpuTypes: [Int]) -> [String] {
    cpuTypes.map { type in
        switch type {
        case 0x0100_000C: return "arm64"
        case 0x0100_0007: return "x86_64"
        default: return "cpu-\(type)"
        }
    }
}

// MARK: - The request

/// The body of the last 200 answer this process holds, and the ETag it came with.
struct CachedReleaseAnswer: Equatable {
    var etag: String
    var body: Data
}

/// The one request. `If-None-Match` goes out only with a cached body for that
/// ETag, because a 304 is only useful when the body it confirms is at hand.
func updateCheckRequest(cached: CachedReleaseAnswer?) -> UpdateHTTPRequest {
    var headers = [
        UpdateHeader(name: "Accept", value: updateCheckAcceptHeader),
        UpdateHeader(name: "User-Agent", value: updateCheckUserAgent),
        UpdateHeader(name: "Accept-Language", value: updateCheckAcceptLanguage),
    ]
    if let c = cached, isStorableUpdateETag(c.etag) {
        headers.append(UpdateHeader(name: "If-None-Match", value: c.etag))
    }
    return UpdateHTTPRequest(url: updateLatestReleaseURLString, headers: headers)
}

// MARK: - What an answer without an offer means

/// How an answer that made no offer reads to the person. `evaluateRelease` says
/// why it offered nothing in a stable code; most codes mean "up to date", and a
/// few mean the check did not do its job, which the pane must not call "up to
/// date".
enum UpdateNoOfferReading: Equatable {
    /// Nothing newer is offered to this copy, for a reason that needs no action:
    /// the running version is the latest, or a newer one is held, skipped or
    /// still inside the 24 hour delay of a scheduled check.
    case current
    /// A version at or above the latest has already run on this Mac, so the
    /// forward-only rule offers nothing, whatever is published.
    case alreadyRan
    /// The latest release is newer, but no download for this copy passes the
    /// checks (missing or renamed asset, a changed address, a bad size or digest).
    case noDownload
    /// The answer could not be read as a release, or names a tag that is not a version.
    case unreadable
}

/// The reading of a `UpdateDecision.none` code. A code this app does not know is
/// `unreadable`, so a new refusal is shown as a problem and never as "up to date".
func updateNoOfferReading(code: String) -> UpdateNoOfferReading {
    switch code {
    case "not-newer", "draft", "prerelease", "held", "skipped", "delay":
        return .current
    case "not-above-high-water":
        return .alreadyRan
    case "no-asset", "no-checksum", "duplicate-asset", "asset-url", "checksum-url", "release-url", "asset-size",
        "checksum-size", "no-digest", "bad-digest", "bad-checksum-digest":
        return .noDownload
    default:
        return .unreadable
    }
}

/// The failure code an answer without an offer makes, or nil when it is not a failure.
func updateNoOfferFailureCode(_ decision: UpdateDecision) -> String? {
    guard case .none(let code) = decision else { return nil }
    switch updateNoOfferReading(code: code) {
    case .current, .alreadyRan: return nil
    case .noDownload: return "no-download"
    case .unreadable: return "unreadable"
    }
}

// MARK: - What an answer means

enum UpdateCheckFailure: Equatable {
    case transport(UpdateTransportFailure)
    /// An HTTP status the check does not act on: 3xx after a refused redirect, 4xx, 5xx.
    case status(Int)
    /// A 304 to a request that sent no `If-None-Match`.
    case unexpectedNotModified
    /// The check could not start: the running version or the label is unknown.
    case notStarted(String)

    var code: String {
        switch self {
        case .transport(let t): return t.code
        case .status(let s): return "http-\(s)"
        case .unexpectedNotModified: return "unexpected-not-modified"
        case .notStarted(let why): return why
        }
    }

    var isUnreachable: Bool {
        if case .transport(let t) = self { return t.isUnreachable }
        return false
    }
}

enum UpdateCheckOutcome: Equatable {
    /// A 200 or a 304, evaluated. `notModified` is true for a 304.
    case answered(UpdateDecision, notModified: Bool)
    /// A 403 or 429 that named a reset time: no check before `until`.
    case rateLimited(until: Date)
    case failed(UpdateCheckFailure)
}

/// The wait a 403 or 429 names, from `x-ratelimit-remaining: 0` with
/// `x-ratelimit-reset` (epoch seconds) or from `retry-after` (seconds). Nil
/// when it names none. Clamped to [`minUpdateRateLimitWait`, `maxUpdateRateLimitWait`].
func updateRateLimitUntil(status: Int, headers: [String: String], now: Date) -> Date? {
    guard status == 403 || status == 429 else { return nil }
    var until: Date? = nil
    let field = { (name: String) in headers[name].map(trimHTTPWhitespace) }
    if let after = field("retry-after").flatMap(asciiInteger) {
        until = now.addingTimeInterval(TimeInterval(after))
    } else if field("x-ratelimit-remaining") == "0", let reset = field("x-ratelimit-reset").flatMap(asciiInteger) {
        until = Date(timeIntervalSince1970: TimeInterval(reset))
    }
    guard let raw = until else { return nil }
    let wait = min(max(raw.timeIntervalSince(now), minUpdateRateLimitWait), maxUpdateRateLimitWait)
    return now.addingTimeInterval(wait)
}

/// A non-negative decimal integer of at most 12 digits, nothing else.
/// A header value without the optional whitespace HTTP allows around it: space
/// and tab only. Any other whitespace stays and makes the value unreadable.
func trimHTTPWhitespace(_ s: String) -> String {
    var bytes = Array(s.utf8)[...]
    while let b = bytes.first, b == 0x20 || b == 0x09 { bytes = bytes.dropFirst() }
    while let b = bytes.last, b == 0x20 || b == 0x09 { bytes = bytes.dropLast() }
    return String(decoding: bytes, as: UTF8.self)
}

private func asciiInteger(_ s: String) -> Int? {
    let bytes = Array(s.utf8)
    guard !bytes.isEmpty, bytes.count <= 12, bytes.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }) else { return nil }
    return Int(s)
}

/// What one transport result means. `cached` is what the request was built from.
/// Returns the outcome and the cache to keep for the next check. A body over the
/// cap is never decoded, even when a transport hands one over.
func evaluateUpdateAnswer(
    _ result: Result<UpdateHTTPResponse, UpdateTransportFailure>, cached: CachedReleaseAnswer?,
    context: UpdateCheckContext
) -> (outcome: UpdateCheckOutcome, cache: CachedReleaseAnswer?) {
    let response: UpdateHTTPResponse
    switch result {
    case .failure(let failure): return (.failed(.transport(failure)), cached)
    case .success(let r): response = r
    }
    switch response.status {
    case 200:
        guard response.body.count <= maxReleaseResponseBytes else { return (.failed(.transport(.tooLarge)), cached) }
        let decision = evaluateReleaseResponse(response.body, context: context)
        // Keep the body only when it decoded and came with an ETag the state file accepts.
        var next: CachedReleaseAnswer? = nil
        if let etag = response.headers["etag"], isStorableUpdateETag(etag),
            case .success = decodeGitHubRelease(response.body)
        {
            next = CachedReleaseAnswer(etag: etag, body: response.body)
        }
        return (.answered(decision, notModified: false), next)
    case 304:
        guard let c = cached else { return (.failed(.unexpectedNotModified), nil) }
        return (.answered(evaluateReleaseResponse(c.body, context: context), notModified: true), c)
    default:
        if let until = updateRateLimitUntil(status: response.status, headers: response.headers, now: context.now) {
            return (.rateLimited(until: until), cached)
        }
        return (.failed(.status(response.status)), cached)
    }
}

/// The check: one request through `transport`, then `evaluateUpdateAnswer`.
func runUpdateCheck(
    transport: UpdateTransport, cached: CachedReleaseAnswer?, context: UpdateCheckContext
) -> (outcome: UpdateCheckOutcome, cache: CachedReleaseAnswer?) {
    guard parseSemVer(context.runningVersion) != nil else {
        return (.failed(.notStarted("running-unknown")), cached)
    }
    let request = updateCheckRequest(cached: cached)
    // A 304 confirms only a body whose ETag went out with the request.
    let sent = request.headers.contains { $0.name == "If-None-Match" } ? cached : nil
    let answer = evaluateUpdateAnswer(transport.send(request), cached: sent, context: context)
    switch answer.outcome {
    case .answered: return answer
    // A failure or a rate limit keeps the body this process already had.
    case .failed, .rateLimited: return (answer.outcome, cached)
    }
}

// MARK: - The state written afterwards

/// The state after a check. Only `lastCheck`, `etag` and `highWater` change:
///
/// - `lastCheck`: the time and result; failures in a row count up on a failure
///   or a rate limit (the backoff), and back to 0 on any answer.
/// - `etag`: the one a 200 came with, or none; kept on a 304 and on a failure.
/// - `highWater`: raised to the running version when that is higher ("installed
///   or run", section 4.7). Never lowered, and never set from an offered version,
///   which has not run on this Mac.
func updateStateAfterCheck(
    _ state: UpdateState, outcome: UpdateCheckOutcome, cache: CachedReleaseAnswer?, runningVersion: String, now: Date
) -> UpdateState {
    var next = state
    let failures = state.lastCheck?.failures ?? 0
    switch outcome {
    case .answered(let decision, let notModified):
        let result: UpdateCheckResult
        var failuresNow = 0
        if updateNoOfferFailureCode(decision) != nil {
            // An answer the check could not use is not "up to date": it backs off like a failure.
            result = .failed
            failuresNow = min(failures + 1, maxUpdateFailureCount)
        } else if notModified {
            result = .notModified
        } else if case .offer = decision {
            result = .available
        } else {
            result = .upToDate
        }
        next.lastCheck = UpdateLastCheck(at: now, result: result, failures: failuresNow)
        if !notModified { next.etag = cache?.etag }
    case .rateLimited, .failed:
        next.lastCheck = UpdateLastCheck(at: now, result: .failed, failures: min(failures + 1, maxUpdateFailureCount))
    }
    // The state validator refuses a high-water mark that does not parse, so a
    // missing mark is the only case besides a lower one.
    if let running = parseSemVer(runningVersion) {
        let mark = state.highWater.flatMap(parseSemVer)
        if state.highWater == nil || mark.map({ compareSemVer(running, $0) > 0 }) == true {
            next.highWater = running.text
        }
    }
    return next
}

/// The phase a finished check moves to. `verifiedVersion` is the version already
/// verified in staging, if any (S6): an offer for it goes back to ready.
func updatePhaseAfterCheck(_ outcome: UpdateCheckOutcome, verifiedVersion: String?) -> UpdatePhase {
    switch outcome {
    case .answered(.offer(let offer), _):
        return offer.version == verifiedVersion ? .ready(version: offer.version) : .available(version: offer.version)
    case .answered(let decision, _):
        if let code = updateNoOfferFailureCode(decision) { return .failed(code: code) }
        return .idle
    case .rateLimited:
        return .failed(code: "rate-limited")
    case .failed(let failure):
        return .failed(code: failure.code)
    }
}
