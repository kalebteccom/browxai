// The LocalAuthentication adapter behind `OwnerAuthenticator`
// (status-owner-auth-model.swift). Thin on purpose: one LAContext per request,
// the `.deviceOwnerAuthentication` policy (Touch ID, a paired Apple Watch or the
// login password through the system sheet), and the error mapped to one of four
// results. Needs no entitlement; the app links LocalAuthentication.framework.

import Foundation
import LocalAuthentication

final class LocalOwnerAuthenticator: OwnerAuthenticator {
    /// Held while a sheet is up: LocalAuthentication cancels the evaluation when
    /// its context is deallocated.
    private var context: LAContext?

    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void) {
        let context = LAContext()
        self.context = context
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            self.context = nil
            DispatchQueue.main.async { completion(.unavailable) }
            return
        }
        context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
            let result = success ? OwnerAuthenticationResult.authenticated : ownerAuthenticationResult(error)
            DispatchQueue.main.async { [weak self] in
                // A later request may have its own context by now.
                if self?.context === context { self?.context = nil }
                completion(result)
            }
        }
    }

    /// The approval alert's prompt was abandoned while the sheet was up.
    func cancel() {
        context?.invalidate()
        context = nil
    }
}

/// An LAError code in the four results the pane tells apart. Anything unknown is a failure.
func ownerAuthenticationResult(_ error: Error?) -> OwnerAuthenticationResult {
    guard let code = (error as? LAError)?.code else { return .failed }
    switch code {
    case .userCancel, .systemCancel, .appCancel, .userFallback:
        return .cancelled
    case .passcodeNotSet, .notInteractive, .invalidContext:
        return .unavailable
    default:
        return .failed
    }
}
