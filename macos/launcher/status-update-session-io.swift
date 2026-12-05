// The URLSession transport for the update check (RFC 0022 section 4.1, F2).
// Blocking: call `send` off the main thread.
//
// - An ephemeral session per request: no cookies, no URL cache, no credential
//   storage, no stored proxy or server credentials offered, and any
//   authentication challenge but the server's TLS trust is cancelled, at
//   the task level and the session level (client certificates). App
//   Transport Security stays on; only https URLs are sent.
// - A 15 second request timeout, a 30 second resource timeout, and a hard
//   deadline a few seconds past that in case the session never calls back.
// - Redirects follow `updateRedirectAllowed` (https, a listed host, at most
//   `maxUpdateRedirects`). Any other redirect is refused and the task is
//   cancelled at once, so its body is never read.
// - The body is counted as it arrives. A declared length over the cap stops the
//   request before any body, and the first byte past the cap stops it there.

import Foundation

/// The configuration every update request uses. `protocolClasses` replaces the
/// session's URL loaders and is set only by the self-check, with a fake.
func updateSessionConfiguration(protocolClasses: [AnyClass]? = nil) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpCookieAcceptPolicy = .never
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.timeoutIntervalForRequest = updateRequestTimeout
    config.timeoutIntervalForResource = updateResourceTimeout
    config.waitsForConnectivity = false
    config.httpMaximumConnectionsPerHost = 1
    config.httpAdditionalHeaders = [:]
    config.tlsMinimumSupportedProtocolVersion = .TLSv12
    if let classes = protocolClasses { config.protocolClasses = classes }
    return config
}

/// The answer to any authentication challenge, task-level or session-level:
/// the default TLS server trust evaluation, and nothing else. A server or proxy
/// asking for a password or a client certificate is cancelled.
func updateChallengeDisposition(authenticationMethod: String) -> URLSession.AuthChallengeDisposition {
    authenticationMethod == NSURLAuthenticationMethodServerTrust ? .performDefaultHandling : .cancelAuthenticationChallenge
}

/// The request a redirect continues with, or nil to refuse it. Only the URL
/// changes: the method stays GET and the headers are the ones the check set.
func updateRedirectRequest(original: URLRequest, proposedURL: URL?, redirectsFollowed: Int) -> URLRequest? {
    guard let url = proposedURL, updateRedirectAllowed(url.absoluteString, redirectsFollowed: redirectsFollowed) else {
        return nil
    }
    var next = URLRequest(url: url, cachePolicy: original.cachePolicy, timeoutInterval: original.timeoutInterval)
    next.httpMethod = "GET"
    next.httpShouldHandleCookies = false
    for (name, value) in original.allHTTPHeaderFields ?? [:] { next.setValue(value, forHTTPHeaderField: name) }
    return next
}

/// Collects one task's answer. Every callback runs on the session's serial
/// delegate queue; `send` reads the result only after `done` is signalled.
final class UpdateSessionDelegate: NSObject, URLSessionDataDelegate {
    let maxBodyBytes: Int
    let done = DispatchSemaphore(value: 0)
    private(set) var redirectsFollowed = 0
    private(set) var redirectRefused = false
    private(set) var tooLarge = false
    private(set) var authenticationAsked = false
    private var response: HTTPURLResponse?
    private var body = Data()
    private(set) var result: Result<UpdateHTTPResponse, UpdateTransportFailure> = .failure(.other(0))

    init(maxBodyBytes: Int) {
        self.maxBodyBytes = maxBodyBytes
    }

    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        guard let original = task.originalRequest,
            let next = updateRedirectRequest(original: original, proposedURL: request.url, redirectsFollowed: redirectsFollowed)
        else {
            redirectRefused = true
            completionHandler(nil)
            // Stop now; the refused 3xx body is never read.
            task.cancel()
            return
        }
        redirectsFollowed += 1
        completionHandler(next)
    }

    /// Task-level challenges: HTTP authentication and server trust for this task.
    func urlSession(
        _ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        completionHandler(answer(challenge), nil)
    }

    /// Session-level challenges: client certificates and connection-wide server
    /// trust arrive here. Without this method URLSession would apply its default.
    func urlSession(
        _ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        completionHandler(answer(challenge), nil)
    }

    private func answer(_ challenge: URLAuthenticationChallenge) -> URLSession.AuthChallengeDisposition {
        let disposition = updateChallengeDisposition(authenticationMethod: challenge.protectionSpace.authenticationMethod)
        if disposition == .cancelAuthenticationChallenge { authenticationAsked = true }
        return disposition
    }

    func urlSession(
        _ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            return
        }
        if http.expectedContentLength > Int64(maxBodyBytes) {
            tooLarge = true
            completionHandler(.cancel)
            return
        }
        self.response = http
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !tooLarge, !redirectRefused else { return }
        if body.count + data.count > maxBodyBytes {
            tooLarge = true
            body = Data()
            dataTask.cancel()
            return
        }
        body.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        result = finish(error: error)
        done.signal()
    }

    private func finish(error: Error?) -> Result<UpdateHTTPResponse, UpdateTransportFailure> {
        // The refusal cancels the task, so it is read before the cancel error.
        if redirectRefused { return .failure(.redirectRefused) }
        if tooLarge { return .failure(.tooLarge) }
        if authenticationAsked { return .failure(.authenticationRequired) }
        if let error = error {
            let ns = error as NSError
            guard ns.domain == NSURLErrorDomain else { return .failure(.other(ns.code)) }
            return .failure(updateTransportFailure(urlErrorCode: ns.code))
        }
        guard let http = response else { return .failure(.other(0)) }
        var headers: [String: String] = [:]
        for (key, value) in http.allHeaderFields {
            guard let name = key as? String, let text = value as? String else { continue }
            headers[name.lowercased()] = text
        }
        return .success(UpdateHTTPResponse(status: http.statusCode, headers: headers, body: body))
    }
}

/// The transport the launcher uses.
struct URLSessionUpdateTransport: UpdateTransport {
    var maxBodyBytes: Int = maxReleaseResponseBytes
    /// The self-check's fake URL loader. Nil in the app.
    var protocolClasses: [AnyClass]? = nil
    /// How long `send` waits past the resource timeout before it gives up on the session.
    var deadlineSlack: TimeInterval = 5

    func send(_ request: UpdateHTTPRequest) -> Result<UpdateHTTPResponse, UpdateTransportFailure> {
        guard let url = URL(string: request.url), url.scheme == "https", url.host != nil else { return .failure(.badURL) }
        let delegate = UpdateSessionDelegate(maxBodyBytes: maxBodyBytes)
        let queue = OperationQueue()
        queue.maxConcurrentOperationCount = 1
        let config = updateSessionConfiguration(protocolClasses: protocolClasses)
        let session = URLSession(configuration: config, delegate: delegate, delegateQueue: queue)
        var urlRequest = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: updateRequestTimeout)
        urlRequest.httpMethod = "GET"
        urlRequest.httpShouldHandleCookies = false
        for header in request.headers { urlRequest.setValue(header.value, forHTTPHeaderField: header.name) }
        let task = session.dataTask(with: urlRequest)
        task.resume()
        let deadline = DispatchTime.now() + config.timeoutIntervalForResource + deadlineSlack
        if delegate.done.wait(timeout: deadline) == .timedOut {
            session.invalidateAndCancel()
            return .failure(.timedOut)
        }
        // Breaks the session's strong reference to the delegate.
        session.invalidateAndCancel()
        return delegate.result
    }
}
