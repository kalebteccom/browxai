// Local self-check for the update check itself (status-update-fetch-model.swift,
// status-update-session-io.swift, status-update-state-io.swift,
// status-update-scheduler-model.swift, status-update-coordinator.swift and
// status-update-machine-model.swift), part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI.
//
// Nothing here reaches the network. The check runs through a fake transport.
// The URLSession transport runs with its URL loaders replaced by a stub, on
// `.invalid` hosts, and the one test that follows a redirect to a listed host
// runs only after the stub has been seen to answer.

import Darwin
import Foundation

/// Answers each request with the next scripted result and records what it was sent.
final class FakeUpdateTransport: UpdateTransport {
    var script: [Result<UpdateHTTPResponse, UpdateTransportFailure>]
    private(set) var sent: [UpdateHTTPRequest] = []
    /// Runs inside `send`, before the answer, to try a second check mid-flight.
    var during: (() -> Void)?

    init(_ script: [Result<UpdateHTTPResponse, UpdateTransportFailure>] = []) {
        self.script = script
    }

    func send(_ request: UpdateHTTPRequest) -> Result<UpdateHTTPResponse, UpdateTransportFailure> {
        sent.append(request)
        during?()
        return script.isEmpty ? .failure(.offline) : script.removeFirst()
    }
}

/// The self-check's URL loader: every request gets the answer `respond` gives.
final class StubUpdateURLProtocol: URLProtocol {
    enum Answer {
        case http(status: Int, headers: [String: String], chunks: [Data])
        case redirect(to: String, status: Int)
        case redirectWithBody(to: String, chunks: [Data])
        case challenge(method: String)
        case error(URLError.Code)
    }

    static var respond: (URLRequest) -> Answer = { _ in .error(.cannotFindHost) }
    static var seen: [URLRequest] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        StubUpdateURLProtocol.seen.append(request)
        guard let url = request.url, let client = client else { return }
        switch StubUpdateURLProtocol.respond(request) {
        case .error(let code):
            client.urlProtocol(self, didFailWithError: URLError(code))
        case .redirect(let target, let status):
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Location": target])!
            if let next = URL(string: target) {
                client.urlProtocol(self, wasRedirectedTo: URLRequest(url: next), redirectResponse: response)
            }
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client.urlProtocolDidFinishLoading(self)
        case .redirectWithBody(let target, let chunks):
            let response = HTTPURLResponse(url: url, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: ["Location": target])!
            if let next = URL(string: target) {
                client.urlProtocol(self, wasRedirectedTo: URLRequest(url: next), redirectResponse: response)
            }
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            for chunk in chunks { client.urlProtocol(self, didLoad: chunk) }
            client.urlProtocolDidFinishLoading(self)
        case .challenge(let method):
            let space = URLProtectionSpace(host: url.host ?? "", port: 443, protocol: "https", realm: nil, authenticationMethod: method)
            let challenge = URLAuthenticationChallenge(
                protectionSpace: space, proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil,
                sender: StubChallengeSender.shared)
            StubChallengeSender.shared.onCancel = { [weak self] in
                guard let self = self else { return }
                self.client?.urlProtocol(self, didFailWithError: URLError(.userCancelledAuthentication))
            }
            client.urlProtocol(self, didReceive: challenge)
        case .http(let status, let headers, let chunks):
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
            client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            for chunk in chunks { client.urlProtocol(self, didLoad: chunk) }
            client.urlProtocolDidFinishLoading(self)
        }
    }
}

/// The sender a stub challenge reports its answer to.
final class StubChallengeSender: NSObject, URLAuthenticationChallengeSender {
    static let shared = StubChallengeSender()
    var onCancel: (() -> Void)?
    private(set) var answers: [String] = []

    func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) { answers.append("use") }
    func continueWithoutCredential(for challenge: URLAuthenticationChallenge) { answers.append("continue") }
    func cancel(_ challenge: URLAuthenticationChallenge) {
        answers.append("cancel")
        onCancel?()
    }
    func performDefaultHandling(for challenge: URLAuthenticationChallenge) { answers.append("default") }
    func rejectProtectionSpaceAndContinue(with challenge: URLAuthenticationChallenge) { answers.append("reject") }
}

extension StatusModelCheck {
    static let fetchNow = parseUpdateTimestamp("2026-12-05T12:00:00Z")!

    /// A `releases/latest` body for `version` with an arm64 zip and its checksum
    /// uploaded at `uploaded`.
    static func fakeReleaseBody(_ version: String, uploaded: String = "2026-12-01T11:00:00Z") -> Data {
        func asset(_ name: String, _ size: Int) -> [String: Any] {
            [
                "name": name, "size": size, "created_at": uploaded,
                "digest": "sha256:" + String(repeating: "0123456789abcdef", count: 4),
                "browser_download_url": pinnedAssetURLString(tag: "v" + version, assetName: name),
            ]
        }
        let zip = updateZipAssetName(version: version, label: .arm64)
        let release: [String: Any] = [
            "tag_name": "v" + version, "draft": false, "prerelease": false, "published_at": uploaded,
            "html_url": pinnedReleasePageURLString(tag: "v" + version), "body": "Notes.",
            "assets": [asset(zip, 90_000_000), asset(zip + ".sha256", 96)],
        ]
        return (try? JSONSerialization.data(withJSONObject: release, options: [.sortedKeys])) ?? Data()
    }

    static func ok(_ body: Data, etag: String? = "\"e1\"") -> Result<UpdateHTTPResponse, UpdateTransportFailure> {
        .success(UpdateHTTPResponse(status: 200, headers: etag.map { ["etag": $0] } ?? [:], body: body))
    }

    static func answer(_ status: Int, _ headers: [String: String] = [:]) -> Result<UpdateHTTPResponse, UpdateTransportFailure> {
        .success(UpdateHTTPResponse(status: status, headers: headers, body: Data()))
    }

    static func fetchContext(running: String = "0.27.0", now: Date = fetchNow, manual: Bool = false) -> UpdateCheckContext {
        UpdateCheckContext(runningVersion: running, ownLabel: .arm64, highWater: nil, held: [], skipped: nil, now: now, manual: manual)
    }

    static func offeredVersion(_ outcome: UpdateCheckOutcome) -> String? {
        if case .answered(.offer(let offer), _) = outcome { return offer.version }
        return nil
    }

    static func checkUpdateFetch() {
        checkUpdateCheckGolden()
        checkUpdatePhaseMoves()
        checkUpdateRequestAndAnswers()
        checkUpdateStateAfterCheck()
        checkUpdateSchedulerDecisions()
        checkUpdateCoordinator()
        checkUpdateSession()
    }

    // MARK: - Golden constants

    static func checkUpdateCheckGolden() {
        let g = updateGolden("check.json")
        let request = g["request"] as? [String: Any] ?? [:]
        let built = updateCheckRequest(cached: nil)
        check(request["url"] as? String == built.url && built.url == updateLatestReleaseURLString, "check: the request URL is the pinned one")
        let headers = (request["headers"] as? [[String]] ?? []).map { UpdateHeader(name: $0.first ?? "", value: $0.last ?? "") }
        check(built.headers == headers && headers.count == 3, "check: exactly Accept, User-Agent and Accept-Language without a cached body, got \(built.headers)")
        check(headers.contains(UpdateHeader(name: "Accept-Language", value: "en")), "check: Accept-Language is pinned to en")
        check(request["conditionalHeader"] as? String == "If-None-Match", "check: the conditional header name")
        check(!updateCheckUserAgent.contains(where: { $0.isNumber }), "check: the User-Agent carries no version")
        check(g["requestTimeoutSeconds"] as? Double == updateRequestTimeout, "check: request timeout")
        check(g["resourceTimeoutSeconds"] as? Double == updateResourceTimeout, "check: resource timeout")
        check(g["maxBodyBytes"] as? Int == maxReleaseResponseBytes, "check: body cap is the S1 response cap")
        let rl = g["rateLimit"] as? [String: Double] ?? [:]
        check(rl["minWaitSeconds"] == minUpdateRateLimitWait && rl["maxWaitSeconds"] == maxUpdateRateLimitWait, "check: rate-limit clamp")
        check(g["timerMaxSleepSeconds"] as? Double == maxUpdateTimerSleep, "check: timer sleep cap")
        check(goldenStrings(g["phases"]) == UpdatePhaseKind.allCases.map { $0.rawValue }, "check: the eight phases in order")
        let moves = g["moves"] as? [String: [String]] ?? [:]
        check(moves.count == UpdatePhaseKind.allCases.count, "check: one move list per phase")
        for kind in UpdatePhaseKind.allCases {
            let want = Set(moves[kind.rawValue] ?? ["?"])
            check(Set((updatePhaseMoves[kind] ?? []).map { $0.rawValue }) == want, "check: moves from \(kind.rawValue)")
        }
        let busy = Set(goldenStrings(g["busyPhases"]))
        for kind in UpdatePhaseKind.allCases {
            check(updatePhaseIsBusy(samplePhase(kind)) == busy.contains(kind.rawValue), "check: \(kind.rawValue) busy flag")
        }

        let answers = g["answers"] as? [[String: Any]] ?? []
        check(answers.count >= 15, "check: answer cases are populated")
        for c in answers {
            let name = c["name"] as? String ?? "?"
            guard let now = goldenDate(c["now"]), let status = c["status"] as? Int else {
                check(false, "check: \(name) parses")
                continue
            }
            let headers = c["headers"] as? [String: String] ?? [:]
            let (outcome, _) = evaluateUpdateAnswer(answer(status, headers), cached: nil, context: fetchContext(now: now))
            if let until = goldenDate(c["rateLimitedUntil"]) {
                check(outcome == .rateLimited(until: until), "check: \(name), got \(outcome)")
            } else {
                check(outcome == .failed(c["failure"] as? String == "unexpected-not-modified" ? .unexpectedNotModified : .status(status)), "check: \(name), got \(outcome)")
                check(c["failure"] as? String == (outcome == .failed(.unexpectedNotModified) ? "unexpected-not-modified" : "http-\(status)"), "check: \(name) code")
            }
        }
    }

    // MARK: - The update phases

    static func samplePhase(_ kind: UpdatePhaseKind, version: String = "0.28.0") -> UpdatePhase {
        switch kind {
        case .idle: return .idle
        case .checking: return .checking
        case .available: return .available(version: version)
        case .downloading: return .downloading(version: version)
        case .verifying: return .verifying(version: version)
        case .ready: return .ready(version: version)
        case .installing: return .installing(version: version)
        case .failed: return .failed(code: "offline")
        }
    }

    static func checkUpdatePhaseMoves() {
        var allowed = 0
        for from in UpdatePhaseKind.allCases {
            for to in UpdatePhaseKind.allCases {
                let legal = updatePhaseMoves[from]?.contains(to) == true
                let got = moveUpdatePhase(samplePhase(from), to: samplePhase(to))
                if legal {
                    allowed += 1
                    check(got == .success(samplePhase(to)), "phase: \(from.rawValue) to \(to.rawValue) is allowed")
                } else {
                    check(got == .failure(IllegalUpdateMove(from: from, to: to)), "phase: \(from.rawValue) to \(to.rawValue) is refused")
                }
            }
        }
        check(allowed == 16, "phase: 16 allowed moves of 64, got \(allowed)")
        check(!UpdatePhaseKind.allCases.contains { updatePhaseMoves[$0]?.contains($0) == true }, "phase: no phase moves to itself")
        // Every phase is reachable from idle.
        var reached: Set<UpdatePhaseKind> = [.idle]
        var frontier: [UpdatePhaseKind] = [.idle]
        while let k = frontier.popLast() {
            for n in updatePhaseMoves[k] ?? [] where !reached.contains(n) {
                reached.insert(n)
                frontier.append(n)
            }
        }
        check(reached.count == UpdatePhaseKind.allCases.count, "phase: every phase is reachable from idle")

        // The chain from available to installing keeps one version.
        let chain: [(UpdatePhase, UpdatePhase)] = [
            (.available(version: "0.28.0"), .downloading(version: "0.28.1")),
            (.downloading(version: "0.28.0"), .verifying(version: "0.28.1")),
            (.verifying(version: "0.28.0"), .ready(version: "0.28.1")),
            (.ready(version: "0.28.0"), .installing(version: "0.28.1")),
            (.installing(version: "0.28.0"), .ready(version: "0.28.1")),
        ]
        for (from, to) in chain {
            check(moveUpdatePhase(from, to: to) == .failure(IllegalUpdateMove(from: from.kind, to: to.kind)), "phase: \(from.kind.rawValue) to \(to.kind.rawValue) with another version is refused")
        }
        check(moveUpdatePhase(.checking, to: .available(version: "0.29.0")) == .success(.available(version: "0.29.0")), "phase: a check may offer any version")
        check(moveUpdatePhase(.checking, to: .available(version: "")) == .failure(IllegalUpdateMove(from: .checking, to: .available)), "phase: an empty version is refused")
        check(moveUpdatePhase(.checking, to: .failed(code: "")) == .failure(IllegalUpdateMove(from: .checking, to: .failed)), "phase: an empty failure code is refused")
        check(moveUpdatePhase(.downloading(version: "0.28.0"), to: .checking) == .failure(IllegalUpdateMove(from: .downloading, to: .checking)), "phase: no check while a download runs")
        check(moveUpdatePhase(.installing(version: "0.28.0"), to: .idle) == .failure(IllegalUpdateMove(from: .installing, to: .idle)), "phase: an install never ends idle in this process")
        check(moveUpdatePhase(.available(version: "0.28.0"), to: .installing(version: "0.28.0")) == .failure(IllegalUpdateMove(from: .available, to: .installing)), "phase: no install without verification")
        check(moveUpdatePhase(.failed(code: "x"), to: .downloading(version: "0.28.0")) == .failure(IllegalUpdateMove(from: .failed, to: .downloading)), "phase: no download straight from failed")
    }

    // MARK: - Request and answers

    static func checkUpdateRequestAndAnswers() {
        let cache = CachedReleaseAnswer(etag: "W/\"abc\"", body: fakeReleaseBody("0.28.0"))
        let conditional = updateCheckRequest(cached: cache)
        check(conditional.headers.map { $0.name } == ["Accept", "User-Agent", "Accept-Language", "If-None-Match"] && conditional.headers.last?.value == "W/\"abc\"", "request: If-None-Match carries the cached ETag")
        check(updateCheckRequest(cached: CachedReleaseAnswer(etag: "a\nb", body: Data())).headers.count == 3, "request: an ETag with a control byte is never sent")
        check(!conditional.headers.contains { ["authorization", "cookie"].contains($0.name.lowercased()) }, "request: no credentials or cookies")

        // 200 with an offer, and the cache it leaves.
        let t1 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        let r1 = runUpdateCheck(transport: t1, cached: nil, context: fetchContext())
        check(offeredVersion(r1.outcome) == "0.28.0", "answer: 200 offers 0.28.0, got \(r1.outcome)")
        check(r1.cache == CachedReleaseAnswer(etag: "\"e1\"", body: fakeReleaseBody("0.28.0")), "answer: a decoded 200 with an ETag is cached")
        check(t1.sent.count == 1 && t1.sent[0].headers.count == 3, "answer: the first check sends no If-None-Match")

        // 200 without an ETag, and 200 that does not decode.
        check(runUpdateCheck(transport: FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"), etag: nil)]), cached: nil, context: fetchContext()).cache == nil, "answer: no ETag, nothing cached")
        let bad = runUpdateCheck(transport: FakeUpdateTransport([ok(Data("{\"tag_name\": 1}".utf8))]), cached: nil, context: fetchContext())
        check(bad.outcome == .answered(.none(code: "wrong-type"), notModified: false) && bad.cache == nil, "answer: a body that does not decode is no update and not cached, got \(bad.outcome)")
        let older = runUpdateCheck(transport: FakeUpdateTransport([ok(fakeReleaseBody("0.26.0"))]), cached: nil, context: fetchContext())
        check(older.outcome == .answered(.none(code: "not-newer"), notModified: false), "answer: an older release is no update")

        // A body past the cap is never decoded, whatever the transport hands over.
        var big = fakeReleaseBody("0.28.0")
        big.append(Data(repeating: 0x20, count: maxReleaseResponseBytes + 1 - big.count))
        let huge = runUpdateCheck(transport: FakeUpdateTransport([ok(big)]), cached: nil, context: fetchContext())
        check(huge.outcome == .failed(.transport(.tooLarge)) && huge.cache == nil, "answer: a 200 body one byte past 1 MB is refused, got \(huge.outcome)")
        var exact = fakeReleaseBody("0.28.0")
        exact.append(Data(repeating: 0x20, count: maxReleaseResponseBytes - exact.count))
        check(offeredVersion(runUpdateCheck(transport: FakeUpdateTransport([ok(exact)]), cached: nil, context: fetchContext()).outcome) == "0.28.0", "answer: a body of exactly 1 MB is read")

        // 304 re-evaluates the cached body with the current clock: the delay passes.
        let fresh = CachedReleaseAnswer(etag: "\"e2\"", body: fakeReleaseBody("0.28.0", uploaded: "2026-12-05T11:00:00Z"))
        let held = runUpdateCheck(transport: FakeUpdateTransport([ok(fresh.body, etag: fresh.etag)]), cached: nil, context: fetchContext())
        check(held.outcome == .answered(.none(code: "delay"), notModified: false) && held.cache == fresh, "answer: a zip an hour old waits on a scheduled check")
        let t304 = FakeUpdateTransport([answer(304)])
        let later = runUpdateCheck(transport: t304, cached: held.cache, context: fetchContext(now: fetchNow.addingTimeInterval(25 * 3600)))
        check(offeredVersion(later.outcome) == "0.28.0" && later.cache == fresh, "answer: a 304 a day later offers the cached release, got \(later.outcome)")
        if case .answered(_, let nm) = later.outcome { check(nm, "answer: the 304 is marked not modified") } else { check(false, "answer: the 304 is answered") }
        check(t304.sent.first?.headers.last == UpdateHeader(name: "If-None-Match", value: "\"e2\""), "answer: the second check sends the ETag")
        let manualNow = runUpdateCheck(transport: FakeUpdateTransport([answer(304)]), cached: fresh, context: fetchContext(manual: true))
        check(offeredVersion(manualNow.outcome) == "0.28.0", "answer: a manual check offers at once")
        let stray = runUpdateCheck(transport: FakeUpdateTransport([answer(304)]), cached: nil, context: fetchContext())
        check(stray.outcome == .failed(.unexpectedNotModified), "answer: a 304 with nothing cached is a failure")

        // Failures keep the cache; the running version must parse before any request.
        for (failure, unreachable) in [(UpdateTransportFailure.offline, true), (.timedOut, true), (.tls, false), (.redirectRefused, false), (.tooLarge, false), (.authenticationRequired, false), (.other(-1), false)] {
            let r = runUpdateCheck(transport: FakeUpdateTransport([.failure(failure)]), cached: fresh, context: fetchContext())
            check(r.outcome == .failed(.transport(failure)) && r.cache == fresh, "answer: \(failure.code) fails and keeps the cache")
            check(UpdateCheckFailure.transport(failure).isUnreachable == unreachable, "answer: \(failure.code) unreachable is \(unreachable)")
        }
        let r500 = runUpdateCheck(transport: FakeUpdateTransport([answer(500)]), cached: fresh, context: fetchContext())
        check(r500.outcome == .failed(.status(500)) && r500.cache == fresh, "answer: a 500 keeps the cache")
        let rl = runUpdateCheck(transport: FakeUpdateTransport([answer(429, ["retry-after": "90"])]), cached: fresh, context: fetchContext())
        check(rl.outcome == .rateLimited(until: fetchNow.addingTimeInterval(90)) && rl.cache == fresh, "answer: a rate limit keeps the cache")
        let unknown = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        check(runUpdateCheck(transport: unknown, cached: nil, context: fetchContext(running: "unknown")).outcome == .failed(.notStarted("running-unknown")) && unknown.sent.isEmpty, "answer: an unknown running version makes no request")

        // URLError codes.
        let codes: [(URLError.Code, String)] = [
            (.notConnectedToInternet, "offline"), (.networkConnectionLost, "offline"), (.cannotFindHost, "offline"),
            (.cannotConnectToHost, "offline"), (.dnsLookupFailed, "offline"), (.dataNotAllowed, "offline"),
            (.timedOut, "timed-out"), (.secureConnectionFailed, "tls"), (.serverCertificateUntrusted, "tls"),
            (.serverCertificateHasBadDate, "tls"), (.appTransportSecurityRequiresSecureConnection, "tls"),
            (.httpTooManyRedirects, "redirect-refused"), (.dataLengthExceedsMaximum, "too-large"),
            (.userAuthenticationRequired, "authentication-required"), (.unsupportedURL, "bad-url"),
            (.cancelled, "network--999"), (.badServerResponse, "network--1011"),
        ]
        for (code, want) in codes {
            check(updateTransportFailure(urlErrorCode: code.rawValue).code == want, "urlerror: \(code.rawValue) is \(want)")
        }

        // The architecture label from Mach-O CPU types.
        check(updateArchLabel(architectures: updateArchitectureNames(cpuTypes: [0x0100_000C])) == .arm64, "label: arm64 executable")
        check(updateArchLabel(architectures: updateArchitectureNames(cpuTypes: [0x0100_0007])) == .x64, "label: x86_64 executable")
        check(updateArchLabel(architectures: updateArchitectureNames(cpuTypes: [0x0100_0007, 0x0100_000C])) == .universal, "label: universal executable")
        check(updateArchLabel(architectures: updateArchitectureNames(cpuTypes: [7])) == nil, "label: a 32 bit type has no label")
        check(updateArchLabel(architectures: updateArchitectureNames(cpuTypes: [])) == nil, "label: no architectures, no label")
    }

    // MARK: - State after a check

    static func checkUpdateStateAfterCheck() {
        let offer = runUpdateCheck(transport: FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))]), cached: nil, context: fetchContext())
        let base = UpdateState(lastCheck: UpdateLastCheck(at: fetchNow.addingTimeInterval(-3600), result: .failed, failures: 2), etag: "\"old\"")
        let s1 = updateStateAfterCheck(base, outcome: offer.outcome, cache: offer.cache, runningVersion: "0.27.0", now: fetchNow)
        check(s1.lastCheck == UpdateLastCheck(at: fetchNow, result: .available, failures: 0), "state: an offer resets failures and records available")
        check(s1.etag == "\"e1\"" && s1.highWater == "0.27.0", "state: the new ETag, and high-water raised to the running version")
        check(s1.highWater != "0.28.0", "state: high-water never takes the offered version")
        check(s1.autoCheck == base.autoCheck && s1.autoInstall == base.autoInstall && s1.held == base.held && s1.skipped == base.skipped, "state: nothing else changes")

        let none = updateStateAfterCheck(base, outcome: .answered(.none(code: "not-newer"), notModified: false), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(none.lastCheck?.result == .upToDate && none.etag == nil, "state: up to date, no ETag when the 200 had none")
        let nm = updateStateAfterCheck(base, outcome: .answered(.none(code: "delay"), notModified: true), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(nm.lastCheck?.result == .notModified && nm.etag == "\"old\"", "state: a 304 keeps the ETag")
        let f = updateStateAfterCheck(base, outcome: .failed(.transport(.offline)), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(f.lastCheck == UpdateLastCheck(at: fetchNow, result: .failed, failures: 3) && f.etag == "\"old\"", "state: a failure counts up and keeps the ETag")
        let due = nextScheduledUpdateCheck(autoCheck: true, launchedAt: fetchNow.addingTimeInterval(-86400), lastCheck: f.lastCheck, now: fetchNow, random: { 0 })
        check(due == fetchNow.addingTimeInterval(4 * 3600), "state: three failures back off 4 hours")
        let rl = updateStateAfterCheck(base, outcome: .rateLimited(until: fetchNow.addingTimeInterval(600)), cache: nil, runningVersion: "0.27.0", now: fetchNow)
        check(rl.lastCheck?.result == .failed && rl.lastCheck?.failures == 3, "state: a rate limit counts as a failure for the backoff")
        var capped = base
        capped.lastCheck?.failures = maxUpdateFailureCount
        check(updateStateAfterCheck(capped, outcome: .failed(.status(500)), cache: nil, runningVersion: "0.27.0", now: fetchNow).lastCheck?.failures == maxUpdateFailureCount, "state: failures stop at the cap")
        let high = UpdateState(highWater: "0.30.0")
        check(updateStateAfterCheck(high, outcome: offer.outcome, cache: offer.cache, runningVersion: "0.27.0", now: fetchNow).highWater == "0.30.0", "state: high-water is never lowered")
        check(updateStateAfterCheck(UpdateState(highWater: "0.27.0-next.1"), outcome: offer.outcome, cache: nil, runningVersion: "0.27.0", now: fetchNow).highWater == "0.27.0", "state: high-water moves up by precedence")
        check(updateStateAfterCheck(UpdateState(), outcome: offer.outcome, cache: nil, runningVersion: "unknown", now: fetchNow).highWater == nil, "state: an unknown running version sets no high-water")
        let encoded = encodeUpdateState(s1)
        check((try? parseUpdateState(encoded).get()) == s1, "state: the written state round-trips through the S1 validator")

        // The phase after a check.
        check(updatePhaseAfterCheck(offer.outcome, verifiedVersion: nil) == .available(version: "0.28.0"), "phase after: an offer is available")
        check(updatePhaseAfterCheck(offer.outcome, verifiedVersion: "0.28.0") == .ready(version: "0.28.0"), "phase after: an offer already verified is ready")
        check(updatePhaseAfterCheck(.answered(.none(code: "not-newer"), notModified: false), verifiedVersion: nil) == .idle, "phase after: no update is idle")
        check(updatePhaseAfterCheck(.rateLimited(until: fetchNow), verifiedVersion: nil) == .failed(code: "rate-limited"), "phase after: a rate limit fails")
        check(updatePhaseAfterCheck(.failed(.transport(.offline)), verifiedVersion: nil) == .failed(code: "offline"), "phase after: offline fails with its code")
    }

    // MARK: - Scheduler

    static func checkUpdateSchedulerDecisions() {
        let now = fetchNow
        let soon = now.addingTimeInterval(300)
        check(scheduledUpdateDecision(autoCheck: false, due: now, notBefore: nil, inFlight: false, now: now) == .off, "schedule: automatic checks off is off")
        check(scheduledUpdateDecision(autoCheck: true, due: nil, notBefore: nil, inFlight: false, now: now) == .off, "schedule: no due time is off")
        check(scheduledUpdateDecision(autoCheck: true, due: now, notBefore: nil, inFlight: true, now: now) == .busy, "schedule: never beside a running check")
        check(scheduledUpdateDecision(autoCheck: true, due: now, notBefore: nil, inFlight: false, now: now) == .run, "schedule: due now runs")
        check(scheduledUpdateDecision(autoCheck: true, due: soon, notBefore: nil, inFlight: false, now: now) == .wait(until: soon), "schedule: due later waits")
        check(scheduledUpdateDecision(autoCheck: true, due: now, notBefore: soon, inFlight: false, now: now) == .wait(until: soon), "schedule: a rate limit pushes the due time")
        check(scheduledUpdateDecision(autoCheck: true, due: soon, notBefore: now, inFlight: false, now: now) == .wait(until: soon), "schedule: a past rate limit changes nothing")

        check(manualUpdateDecision(now: now, lastManualAt: nil, notBefore: nil, inFlight: false) == .run, "manual: runs")
        check(manualUpdateDecision(now: now, lastManualAt: nil, notBefore: nil, inFlight: true) == .busy, "manual: busy while a check runs")
        check(manualUpdateDecision(now: now, lastManualAt: now.addingTimeInterval(-30), notBefore: nil, inFlight: false) == .tooSoon(until: now.addingTimeInterval(30)), "manual: once a minute")
        check(manualUpdateDecision(now: now, lastManualAt: now.addingTimeInterval(-60), notBefore: nil, inFlight: false) == .run, "manual: a minute later runs")
        check(manualUpdateDecision(now: now, lastManualAt: nil, notBefore: soon, inFlight: false) == .rateLimited(until: soon), "manual: held by a rate limit")
        check(manualUpdateDecision(now: soon, lastManualAt: nil, notBefore: soon, inFlight: false) == .run, "manual: runs once the reset time passes")

        check(updateTimerFireDate(.wait(until: soon), now: now) == soon, "timer: wakes at the due time")
        check(updateTimerFireDate(.wait(until: now.addingTimeInterval(86400)), now: now) == now.addingTimeInterval(maxUpdateTimerSleep), "timer: sleeps at most 15 minutes")
        check(updateTimerFireDate(.wait(until: now.addingTimeInterval(-5)), now: now) == now, "timer: never in the past")
        check(updateTimerFireDate(.off, now: now) == now.addingTimeInterval(maxUpdateTimerSleep), "timer: off still re-reads the state later")
        check(updateTimerFireDate(.run, now: now) == now, "timer: run fires now")
    }

    // MARK: - Coordinator, with the state file in a temp home

    final class Clock {
        var now: Date
        init(_ now: Date) { self.now = now }
    }

    static func makeUpdateHome(_ tag: String) -> String {
        let base = resolveRealPath(NSTemporaryDirectory()) ?? NSTemporaryDirectory()
        let home = base + "/browxai-update-fetch-\(getpid())-\(tag)"
        try? FileManager.default.removeItem(atPath: home)
        try? FileManager.default.createDirectory(atPath: home + "/Library/Application Support", withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        chmod(home, 0o700)
        chmod(home + "/Library", 0o700)
        return home
    }

    static func stateBytes(_ home: String) -> Data? {
        FileManager.default.contents(atPath: home + "/" + updateStateRelativePath)
    }

    static func writeStateBytes(_ home: String, _ data: Data) {
        let dir = home + "/Library/Application Support/Browxai"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? data.write(to: URL(fileURLWithPath: dir + "/" + updateStateFileName))
        chmod(dir + "/" + updateStateFileName, 0o600)
    }

    static func makeCoordinator(_ transport: FakeUpdateTransport, home: String, clock: Clock, label: UpdateArchLabel? = .arm64) -> UpdateCheckCoordinator {
        UpdateCheckCoordinator(
            transport: transport, store: FileUpdateStateStore(home: home), runningVersion: "0.27.0", ownLabel: label,
            launchedAt: fetchNow, clock: { clock.now }, random: { 0 })
    }

    static func checkUpdateCoordinator() {
        let fm = FileManager.default
        var homes: [String] = []
        defer { for h in homes { try? fm.removeItem(atPath: h) } }

        // No file: first scheduled check 10 minutes after launch, then the file is written.
        let h1 = makeUpdateHome("first")
        homes.append(h1)
        let clock = Clock(fetchNow)
        let t1 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        let c1 = makeCoordinator(t1, home: h1, clock: clock)
        let early = c1.scheduledTick()
        check(early.report == nil && t1.sent.isEmpty && early.wake == fetchNow.addingTimeInterval(firstUpdateCheckDelay), "coordinator: nothing before 10 minutes, wake at 10 minutes")
        clock.now = fetchNow.addingTimeInterval(firstUpdateCheckDelay)
        let first = c1.scheduledTick()
        check(t1.sent.count == 1 && first.report?.manual == false, "coordinator: the first scheduled check runs at 10 minutes")
        check(first.report?.phase == .available(version: "0.28.0") && c1.phase == .available(version: "0.28.0"), "coordinator: an offer moves to available")
        if case .written = first.report?.save { check(true, "coordinator: the state is written") } else { check(false, "coordinator: the state is written, got \(String(describing: first.report?.save))") }
        let saved = stateBytes(h1).flatMap { try? parseUpdateState($0).get() }
        check(saved?.lastCheck?.result == .available && saved?.etag == "\"e1\"" && saved?.highWater == "0.27.0" && saved?.autoCheck == true, "coordinator: the file holds the result, ETag and high-water")
        let mode = (try? fm.attributesOfItem(atPath: h1 + "/" + updateStateRelativePath)[.posixPermissions] as? Int) ?? -1
        check(mode == 0o600, "coordinator: the file is 0600, got \(String(mode, radix: 8))")
        clock.now = clock.now.addingTimeInterval(60)
        let next = c1.scheduledTick()
        check(next.report == nil && t1.sent.count == 1, "coordinator: no second scheduled check a minute later")
        check(next.wake == clock.now.addingTimeInterval(maxUpdateTimerSleep), "coordinator: the timer sleeps the cap while the day passes")
        check(c1.model().nextCheck == fetchNow.addingTimeInterval(firstUpdateCheckDelay + updateCheckInterval), "coordinator: the next check is a day after the last")
        // A day later, a 304 keeps the offer.
        t1.script = [answer(304)]
        clock.now = fetchNow.addingTimeInterval(firstUpdateCheckDelay + updateCheckInterval)
        let daily = c1.scheduledTick()
        check(t1.sent.count == 2 && t1.sent[1].headers.last?.name == "If-None-Match", "coordinator: the daily check is conditional")
        check(daily.report?.phase == .available(version: "0.28.0"), "coordinator: the 304 keeps the offer")
        check(stateBytes(h1).flatMap { try? parseUpdateState($0).get() }?.lastCheck?.result == .notModified, "coordinator: the 304 is recorded")

        // Automatic checks off: no scheduled request, ever; a manual check still runs.
        let h2 = makeUpdateHome("off")
        homes.append(h2)
        writeStateBytes(h2, encodeUpdateState(UpdateState(autoCheck: false)))
        let clock2 = Clock(fetchNow)
        let t2 = FakeUpdateTransport([ok(fakeReleaseBody("0.27.0")), ok(fakeReleaseBody("0.27.0")), ok(fakeReleaseBody("0.27.0"))])
        let c2 = makeCoordinator(t2, home: h2, clock: clock2)
        for hours: Double in [0.2, 1, 25, 216] {
            clock2.now = fetchNow.addingTimeInterval(hours * 3600)
            let tick = c2.scheduledTick()
            check(tick.report == nil, "coordinator: automatic checks off, no check \(hours) hours after launch")
        }
        check(t2.sent.isEmpty, "coordinator: automatic checks off makes no scheduled request")
        check(c2.model().nextCheck == nil && c2.model().autoCheck == false, "coordinator: the model shows no next check")
        let m1 = c2.manualCheck()
        check(t2.sent.count == 1, "coordinator: a manual check runs with automatic checks off")
        if case .ran(let report) = m1 {
            check(report.manual && report.phase == .idle && report.outcome == .answered(.none(code: "not-newer"), notModified: false), "coordinator: the manual check found nothing newer")
        } else {
            check(false, "coordinator: the manual check ran, got \(m1)")
        }
        check(stateBytes(h2).flatMap { try? parseUpdateState($0).get() }?.autoCheck == false, "coordinator: the toggle stays off after a manual check")
        clock2.now = clock2.now.addingTimeInterval(30)
        check(c2.manualCheck() == .refused(.tooSoon(until: clock2.now.addingTimeInterval(30))) && t2.sent.count == 1, "coordinator: a second manual check within a minute is refused")
        clock2.now = clock2.now.addingTimeInterval(31)
        if case .ran = c2.manualCheck() { check(t2.sent.count == 2, "coordinator: a minute later it runs") } else { check(false, "coordinator: a minute later it runs") }

        // A check never runs beside another.
        clock2.now = clock2.now.addingTimeInterval(120)
        var inner: ManualUpdateResult? = nil
        var innerTick: UpdateCheckReport?? = nil
        t2.during = {
            inner = c2.manualCheck()
            innerTick = c2.scheduledTick().report
        }
        _ = c2.manualCheck()
        t2.during = nil
        check(inner == .refused(.busy), "coordinator: a manual check during a check is refused as busy, got \(String(describing: inner))")
        check(innerTick == .some(nil), "coordinator: a scheduled tick during a check does nothing")
        check(t2.sent.count == 3, "coordinator: only the outer check made a request")

        // An invalid state file: no scheduled check, the manual check runs, reports and writes nothing.
        let h3 = makeUpdateHome("invalid")
        homes.append(h3)
        let invalidBytes = Data(#"{"version": 1, "autoCheck": "yes", "highWater": "0.40.0"}"#.utf8)
        writeStateBytes(h3, invalidBytes)
        let clock3 = Clock(fetchNow.addingTimeInterval(86400))
        let t3 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0")), .failure(.offline)])
        let c3 = makeCoordinator(t3, home: h3, clock: clock3)
        check(c3.scheduledTick().report == nil && t3.sent.isEmpty, "coordinator: an invalid file turns scheduled checks off")
        check(c3.model().stateProblem?.contains("wrong-type") == true, "coordinator: the model reports the invalid file")
        let m3 = c3.manualCheck()
        if case .ran(let report) = m3 {
            check(t3.sent.count == 1, "coordinator: the manual check runs with an invalid file")
            check(report.stateProblem?.hasPrefix(updateStateTitle + " could not be used: wrong-type (autoCheck).") == true, "coordinator: the report names the problem, got \(report.stateProblem ?? "nil")")
            check(report.save == nil, "coordinator: nothing is written over an invalid file")
            check(report.phase == .available(version: "0.28.0"), "coordinator: the check ran with defaults")
        } else {
            check(false, "coordinator: the manual check runs with an invalid file, got \(m3)")
        }
        check(stateBytes(h3) == invalidBytes, "coordinator: the invalid file is byte for byte unchanged")
        clock3.now = clock3.now.addingTimeInterval(120)
        _ = c3.manualCheck()
        check(stateBytes(h3) == invalidBytes, "coordinator: a failed check leaves the invalid file alone too")
        let dirNames = (try? fm.contentsOfDirectory(atPath: h3 + "/Library/Application Support/Browxai")) ?? []
        check(dirNames == [updateStateFileName], "coordinator: no backup or temp file beside the invalid file, got \(dirNames)")

        // An unreadable state file (over the size cap): same contract.
        let h4 = makeUpdateHome("unreadable")
        homes.append(h4)
        let bigBytes = Data(repeating: 0x20, count: maxUpdateStateBytes + 1)
        writeStateBytes(h4, bigBytes)
        let t4 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        let c4 = makeCoordinator(t4, home: h4, clock: Clock(fetchNow.addingTimeInterval(86400)))
        check(c4.scheduledTick().report == nil && t4.sent.isEmpty, "coordinator: an unreadable file turns scheduled checks off")
        if case .ran(let report) = c4.manualCheck() {
            check(report.stateProblem?.hasPrefix(updateStateTitle + " could not be read.") == true && report.save == nil, "coordinator: an unreadable file is reported and not written")
        } else {
            check(false, "coordinator: the manual check runs with an unreadable file")
        }
        check(stateBytes(h4) == bigBytes, "coordinator: the unreadable file is unchanged")

        // A symlinked state file reads as unreadable and is never followed or replaced.
        let h5 = makeUpdateHome("symlink")
        homes.append(h5)
        let target = h5 + "/elsewhere.json"
        let validBytes = encodeUpdateState(UpdateState())
        try? validBytes.write(to: URL(fileURLWithPath: target))
        try? fm.createDirectory(atPath: h5 + "/Library/Application Support/Browxai", withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.createSymbolicLink(atPath: h5 + "/" + updateStateRelativePath, withDestinationPath: target)
        let t5 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        let c5 = makeCoordinator(t5, home: h5, clock: Clock(fetchNow.addingTimeInterval(86400)))
        if case .ran(let report) = c5.manualCheck() {
            check(report.stateProblem != nil && report.save == nil, "coordinator: a symlinked file is reported and not written")
        } else {
            check(false, "coordinator: the manual check runs with a symlinked file")
        }
        check(fm.contents(atPath: target) == validBytes, "coordinator: the symlink target is untouched")

        // The writer refuses when the file changed after it was read (W5).
        let h6 = makeUpdateHome("changed")
        homes.append(h6)
        writeStateBytes(h6, encodeUpdateState(UpdateState()))
        let store = FileUpdateStateStore(home: h6)
        let read = store.read()
        writeStateBytes(h6, encodeUpdateState(UpdateState(autoCheck: false)))
        if case .saved(.refused) = saveUpdateState(UpdateState(highWater: "0.27.0"), over: read, store: store) {
            check(true, "state io: a file changed since the read is not replaced")
        } else {
            check(false, "state io: a file changed since the read is not replaced")
        }
        check(stateBytes(h6) == encodeUpdateState(UpdateState(autoCheck: false)), "state io: the changed file keeps its bytes")
        check(saveUpdateState(UpdateState(), over: UpdateStateRead(file: .invalid(.invalidJSON), bytes: Data("x".utf8)), store: store) == .leftAlone(problem: updateStateFileProblem(.invalid(.invalidJSON)) ?? ""), "state io: an invalid read is left alone")
        check(updateStateFileProblem(.absent) == nil && updateStateFileProblem(.valid(UpdateState())) == nil, "state io: absent and valid files may be written")
        // The writer refuses bytes on disk that do not parse even when they match `expected`.
        writeStateBytes(h6, Data("{}".utf8))
        if case .refused = store.write(UpdateState(), expected: Data("{}".utf8)) {
            check(stateBytes(h6) == Data("{}".utf8), "state io: the writer never replaces a file that does not parse")
        } else {
            check(false, "state io: the writer never replaces a file that does not parse")
        }

        // A rate limit holds both the schedule and the manual check.
        let h7 = makeUpdateHome("ratelimit")
        homes.append(h7)
        let clock7 = Clock(fetchNow.addingTimeInterval(86400))
        let t7 = FakeUpdateTransport([answer(403, ["x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Int(clock7.now.timeIntervalSince1970) + 1800)])])
        let c7 = makeCoordinator(t7, home: h7, clock: clock7)
        _ = c7.manualCheck()
        check(c7.notBefore == clock7.now.addingTimeInterval(1800) && c7.phase == .failed(code: "rate-limited"), "coordinator: a 403 rate limit sets the wait")
        clock7.now = clock7.now.addingTimeInterval(120)
        check(c7.manualCheck() == .refused(.rateLimited(until: clock7.now.addingTimeInterval(1680))) && t7.sent.count == 1, "coordinator: a manual check waits for the reset")
        check(c7.scheduledTick().report == nil && t7.sent.count == 1, "coordinator: the schedule waits for the reset")
        check(stateBytes(h7).flatMap { try? parseUpdateState($0).get() }?.lastCheck?.failures == 1, "coordinator: the rate limit is recorded as a failure")

        // Failures move to failed, then a later check from failed is allowed.
        let h8 = makeUpdateHome("failed")
        homes.append(h8)
        let clock8 = Clock(fetchNow.addingTimeInterval(86400))
        let t8 = FakeUpdateTransport([.failure(.offline), answer(503), ok(fakeReleaseBody("0.26.0"))])
        let c8 = makeCoordinator(t8, home: h8, clock: clock8)
        _ = c8.manualCheck()
        check(c8.phase == .failed(code: "offline") && c8.lastReport?.outcome == .failed(.transport(.offline)), "coordinator: offline fails")
        clock8.now = clock8.now.addingTimeInterval(61)
        _ = c8.manualCheck()
        check(c8.phase == .failed(code: "http-503"), "coordinator: a 503 fails from failed")
        let failState = stateBytes(h8).flatMap { try? parseUpdateState($0).get() }
        check(failState?.lastCheck?.failures == 2 && failState?.lastCheck?.result == .failed, "coordinator: two failures in a row are recorded")
        clock8.now = clock8.now.addingTimeInterval(30 * 60)
        check(c8.scheduledTick().report == nil, "coordinator: the 2 hour backoff holds the schedule")
        clock8.now = clock8.now.addingTimeInterval(90 * 60)
        check(c8.scheduledTick().report != nil && c8.phase == .idle, "coordinator: after the backoff the check runs and finds nothing")

        // An unknown architecture label: no request, nothing written.
        let h9 = makeUpdateHome("label")
        homes.append(h9)
        let t9 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        let c9 = makeCoordinator(t9, home: h9, clock: Clock(fetchNow), label: nil)
        if case .ran(let report) = c9.manualCheck() {
            check(t9.sent.isEmpty && report.outcome == .failed(.notStarted("unknown-architecture")) && report.save == nil, "coordinator: no label, no request and no write")
        } else {
            check(false, "coordinator: the manual check reports an unknown label")
        }
        check(stateBytes(h9) == nil, "coordinator: no file is created without a request")

        // A folder other users can write: the write is refused, and the next
        // scheduled check still waits a day.
        let h11 = makeUpdateHome("untrusted")
        homes.append(h11)
        let dir11 = h11 + "/Library/Application Support/Browxai"
        try? fm.createDirectory(atPath: dir11, withIntermediateDirectories: true)
        chmod(dir11, 0o777)
        let clock11 = Clock(fetchNow.addingTimeInterval(firstUpdateCheckDelay))
        let t11 = FakeUpdateTransport([ok(fakeReleaseBody("0.26.0")), ok(fakeReleaseBody("0.26.0"))])
        let c11 = makeCoordinator(t11, home: h11, clock: clock11)
        let tick11 = c11.scheduledTick()
        if case .some(.refused) = tick11.report?.save {
            check(t11.sent.count == 1 && stateBytes(h11) == nil, "coordinator: a write into an untrusted folder is refused")
        } else {
            check(false, "coordinator: a write into an untrusted folder is refused, got \(String(describing: tick11.report?.save))")
        }
        check(tick11.wake > clock11.now, "coordinator: a refused write does not wake the timer at once")
        clock11.now = clock11.now.addingTimeInterval(3600)
        check(c11.scheduledTick().report == nil && t11.sent.count == 1, "coordinator: a refused write still pushes the next check a day out")
        clock11.now = clock11.now.addingTimeInterval(updateCheckInterval)
        check(c11.scheduledTick().report != nil && t11.sent.count == 2, "coordinator: the next day it checks again")
        chmod(dir11, 0o700)

        // A verified version in staging (S6) comes back as ready.
        let h10 = makeUpdateHome("ready")
        homes.append(h10)
        let t10 = FakeUpdateTransport([ok(fakeReleaseBody("0.28.0"))])
        let c10 = makeCoordinator(t10, home: h10, clock: Clock(fetchNow))
        c10.verifiedVersion = "0.28.0"
        _ = c10.manualCheck()
        check(c10.phase == .ready(version: "0.28.0"), "coordinator: an offer for the verified version is ready")
    }

    // MARK: - URLSession transport with a stub loader

    static func stubTransport(maxBody: Int = maxReleaseResponseBytes) -> URLSessionUpdateTransport {
        URLSessionUpdateTransport(maxBodyBytes: maxBody, protocolClasses: [StubUpdateURLProtocol.self], deadlineSlack: 5)
    }

    static func stubRequest(_ path: String = "/releases/latest") -> UpdateHTTPRequest {
        var r = updateCheckRequest(cached: CachedReleaseAnswer(etag: "\"s1\"", body: Data()))
        r.url = "https://update-check.invalid" + path
        return r
    }

    /// Both delegate callbacks, called directly on a session that never starts a task.
    static func checkUpdateChallengeCallbacks() {
        let session = URLSession(configuration: updateSessionConfiguration(protocolClasses: [StubUpdateURLProtocol.self]))
        defer { session.invalidateAndCancel() }
        let task = session.dataTask(with: URL(string: "https://update-check.invalid/x")!)
        func challenge(_ method: String) -> URLAuthenticationChallenge {
            URLAuthenticationChallenge(
                protectionSpace: URLProtectionSpace(host: "update-check.invalid", port: 443, protocol: "https", realm: nil, authenticationMethod: method),
                proposedCredential: nil, previousFailureCount: 0, failureResponse: nil, error: nil, sender: StubChallengeSender.shared)
        }
        for (level, method, want) in [
            ("session", NSURLAuthenticationMethodClientCertificate, URLSession.AuthChallengeDisposition.cancelAuthenticationChallenge),
            ("session", NSURLAuthenticationMethodServerTrust, .performDefaultHandling),
            ("task", NSURLAuthenticationMethodClientCertificate, .cancelAuthenticationChallenge),
            ("task", NSURLAuthenticationMethodHTTPBasic, .cancelAuthenticationChallenge),
            ("task", NSURLAuthenticationMethodServerTrust, .performDefaultHandling),
        ] {
            let delegate = UpdateSessionDelegate(maxBodyBytes: 1)
            var got: URLSession.AuthChallengeDisposition? = nil
            var credential: URLCredential? = URLCredential(user: "x", password: "y", persistence: .none)
            if level == "session" {
                delegate.urlSession(session, didReceive: challenge(method)) { got = $0; credential = $1 }
            } else {
                delegate.urlSession(session, task: task, didReceive: challenge(method)) { got = $0; credential = $1 }
            }
            check(got == want && credential == nil, "challenge: \(level) level \(method) answers \(want.rawValue) with no credential")
            check(delegate.authenticationAsked == (want == .cancelAuthenticationChallenge), "challenge: \(level) level \(method) marks the refusal")
        }
    }

    static func checkUpdateSession() {
        let config = updateSessionConfiguration()
        check(config.httpCookieStorage == nil && config.httpShouldSetCookies == false && config.httpCookieAcceptPolicy == .never, "session: no cookies")
        check(config.urlCache == nil && config.requestCachePolicy == .reloadIgnoringLocalAndRemoteCacheData, "session: no cache")
        check(config.urlCredentialStorage == nil, "session: no credential storage")
        check(config.timeoutIntervalForRequest == 15 && config.timeoutIntervalForResource == 30, "session: 15 and 30 second timeouts")
        check(config.waitsForConnectivity == false, "session: does not wait for a network")
        check(config.httpAdditionalHeaders?.isEmpty ?? true, "session: no extra headers")
        check(config.tlsMinimumSupportedProtocolVersion == .TLSv12, "session: TLS 1.2 or later")

        check(URLSessionUpdateTransport().send(UpdateHTTPRequest(url: "http://api.github.com/x", headers: [])) == .failure(.badURL), "session: an http URL is never sent")
        check(URLSessionUpdateTransport().send(UpdateHTTPRequest(url: "not a url", headers: [])) == .failure(.badURL), "session: a malformed URL is never sent")

        // The stub must answer before anything else runs through it.
        StubUpdateURLProtocol.seen = []
        StubUpdateURLProtocol.respond = { _ in .http(status: 200, headers: ["ETag": "\"s2\"", "X-RateLimit-Remaining": "59"], chunks: [Data("{}".utf8)]) }
        let okResult = stubTransport().send(stubRequest())
        let stubAnswers = StubUpdateURLProtocol.seen.count == 1
        check(stubAnswers, "session: the stub loader answers, so no request leaves the process")
        guard stubAnswers else { return }
        check(okResult == .success(UpdateHTTPResponse(status: 200, headers: ["etag": "\"s2\"", "x-ratelimit-remaining": "59"], body: Data("{}".utf8))), "session: a 200 with header names in lower case, got \(okResult)")
        let sent = StubUpdateURLProtocol.seen.first?.allHTTPHeaderFields ?? [:]
        check(sent == ["Accept": updateCheckAcceptHeader, "User-Agent": updateCheckUserAgent, "Accept-Language": "en", "If-None-Match": "\"s1\""], "session: exactly the four headers are set, got \(sent)")
        check(StubUpdateURLProtocol.seen.first?.httpMethod == "GET" && StubUpdateURLProtocol.seen.first?.httpBody == nil, "session: a GET with no body")

        // The size cap: declared, streamed, and exactly at the cap.
        StubUpdateURLProtocol.respond = { _ in .http(status: 200, headers: ["Content-Length": "1048577"], chunks: [Data(repeating: 0x20, count: 16)]) }
        check(stubTransport().send(stubRequest()) == .failure(.tooLarge), "session: a declared length past the cap is refused")
        StubUpdateURLProtocol.respond = { _ in .http(status: 200, headers: [:], chunks: [Data(repeating: 0x20, count: 600_000), Data(repeating: 0x20, count: 600_000)]) }
        check(stubTransport().send(stubRequest()) == .failure(.tooLarge), "session: a streamed body past the cap is stopped")
        StubUpdateURLProtocol.respond = { _ in .http(status: 200, headers: [:], chunks: [Data(repeating: 0x20, count: 524_288), Data(repeating: 0x20, count: 524_288)]) }
        if case .success(let r) = stubTransport().send(stubRequest()) {
            check(r.body.count == maxReleaseResponseBytes, "session: a body of exactly 1 MB arrives whole")
        } else {
            check(false, "session: a body of exactly 1 MB arrives whole")
        }

        // Statuses pass through for the model to read.
        StubUpdateURLProtocol.respond = { _ in .http(status: 304, headers: ["ETag": "\"s1\""], chunks: []) }
        if case .success(let r) = stubTransport().send(stubRequest()) { check(r.status == 304, "session: a 304 passes through") } else { check(false, "session: a 304 passes through") }
        StubUpdateURLProtocol.respond = { _ in .http(status: 429, headers: ["Retry-After": "120"], chunks: [Data("slow down".utf8)]) }
        if case .success(let r) = stubTransport().send(stubRequest()) { check(r.status == 429 && r.headers["retry-after"] == "120", "session: a 429 passes through with its headers") } else { check(false, "session: a 429 passes through") }

        // Errors.
        for (code, want) in [(URLError.Code.notConnectedToInternet, UpdateTransportFailure.offline), (.timedOut, .timedOut), (.serverCertificateUntrusted, .tls), (.cannotFindHost, .offline)] {
            StubUpdateURLProtocol.respond = { _ in .error(code) }
            check(stubTransport().send(stubRequest()) == .failure(want), "session: URLError \(code.rawValue) is \(want.code)")
        }

        // Redirects: refused unless https to a listed host, at most three.
        for target in [
            "http://github.com/kalebteccom/browxai", "https://evil.example/x", "https://github.com:8443/x",
            "https://user@github.com/x", "https://GITHUB.com/x", "https://github.com.evil.example/x",
        ] {
            StubUpdateURLProtocol.seen = []
            StubUpdateURLProtocol.respond = { _ in .redirect(to: target, status: 302) }
            check(stubTransport().send(stubRequest()) == .failure(.redirectRefused), "session: a redirect to \(target) is refused")
            check(StubUpdateURLProtocol.seen.count == 1, "session: the refused redirect to \(target) is not followed")
        }
        // A refused redirect is cancelled at once: a body past the cap behind it
        // is never read, and the outcome is the refusal, not the cap or a cancel.
        StubUpdateURLProtocol.respond = { _ in .redirectWithBody(to: "https://evil.example/x", chunks: [Data(repeating: 0x20, count: 700_000), Data(repeating: 0x20, count: 700_000)]) }
        check(stubTransport().send(stubRequest()) == .failure(.redirectRefused), "session: a refused redirect with a 1.4 MB body is redirect-refused")

        // Authentication challenges: one rule at the task level and the session level.
        check(updateChallengeDisposition(authenticationMethod: NSURLAuthenticationMethodServerTrust) == .performDefaultHandling, "challenge: server trust takes the default evaluation")
        for method in [NSURLAuthenticationMethodClientCertificate, NSURLAuthenticationMethodHTTPBasic, NSURLAuthenticationMethodHTTPDigest, NSURLAuthenticationMethodNTLM, NSURLAuthenticationMethodNegotiate, NSURLAuthenticationMethodDefault, "x-unknown"] {
            check(updateChallengeDisposition(authenticationMethod: method) == .cancelAuthenticationChallenge, "challenge: \(method) is cancelled")
        }
        checkUpdateChallengeCallbacks()
        StubUpdateURLProtocol.respond = { _ in .challenge(method: NSURLAuthenticationMethodHTTPBasic) }
        check(stubTransport().send(stubRequest()) == .failure(.authenticationRequired), "session: a server asking for a password is refused")

        // Allowed redirects reach the stub only, which the check above proved answers.
        StubUpdateURLProtocol.seen = []
        StubUpdateURLProtocol.respond = { request in
            request.url?.host == "update-check.invalid"
                ? .redirect(to: "https://objects.githubusercontent.com/r/1", status: 302)
                : .http(status: 200, headers: [:], chunks: [Data("ok".utf8)])
        }
        let followed = stubTransport().send(stubRequest())
        check(followed == .success(UpdateHTTPResponse(status: 200, headers: [:], body: Data("ok".utf8))), "session: a redirect to a listed host is followed, got \(followed)")
        check(StubUpdateURLProtocol.seen.count == 2 && StubUpdateURLProtocol.seen.last?.allHTTPHeaderFields?["User-Agent"] == updateCheckUserAgent, "session: the redirected request keeps the fixed headers")
        check(StubUpdateURLProtocol.seen.last?.allHTTPHeaderFields?["Authorization"] == nil && StubUpdateURLProtocol.seen.last?.allHTTPHeaderFields?["Cookie"] == nil, "session: the redirected request carries no credentials")
        StubUpdateURLProtocol.seen = []
        StubUpdateURLProtocol.respond = { _ in .redirect(to: "https://github.com/hop/\(StubUpdateURLProtocol.seen.count)", status: 302) }
        check(stubTransport().send(stubRequest()) == .failure(.redirectRefused), "session: a fourth redirect is refused")
        check(StubUpdateURLProtocol.seen.count == 4, "session: three redirects followed, then the fourth refused, got \(StubUpdateURLProtocol.seen.count)")

        // The redirect request builder on its own.
        var original = URLRequest(url: URL(string: "https://api.github.com/repos/kalebteccom/browxai/releases/latest")!)
        original.setValue(updateCheckUserAgent, forHTTPHeaderField: "User-Agent")
        let built = updateRedirectRequest(original: original, proposedURL: URL(string: "https://github.com/x"), redirectsFollowed: 0)
        check(built?.url?.absoluteString == "https://github.com/x" && built?.httpMethod == "GET" && built?.allHTTPHeaderFields == ["User-Agent": updateCheckUserAgent], "redirect: same headers, new URL, GET")
        check(updateRedirectRequest(original: original, proposedURL: URL(string: "https://github.com/x"), redirectsFollowed: maxUpdateRedirects) == nil, "redirect: none past the cap")
        check(updateRedirectRequest(original: original, proposedURL: nil, redirectsFollowed: 0) == nil, "redirect: no target, no redirect")
        StubUpdateURLProtocol.respond = { _ in .error(.cannotFindHost) }
        StubUpdateURLProtocol.seen = []
    }
}
