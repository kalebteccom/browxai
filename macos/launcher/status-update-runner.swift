// The launcher's update timer (RFC 0022 section 4.1). A thin shell around
// `UpdateCheckCoordinator`: one serial queue for the state file and the
// request, one one-shot timer on the main run loop, and a re-read on wake from
// sleep. The decisions live in status-update-scheduler-model.swift.
//
// The timer sleeps until the next due time, at most 15 minutes at a time, and
// each wake only reads the state file. A request is made only when the scheduled
// check is due with automatic checks on, or when the person asks.

import AppKit
import Foundation

final class UpdateCheckRunner {
    private let coordinator: UpdateCheckCoordinator
    private let queue = DispatchQueue(label: "com.kalebtec.browxai.update-check", qos: .utility)
    private var timer: Timer?
    private var wakeObserver: NSObjectProtocol?
    /// Main thread only. The checks started and not yet returned, and a tick
    /// queued and not yet returned. The queue is serial, so two checks never run
    /// side by side; these flags only keep presses and wakes from piling up behind
    /// a running check, and say whether one runs (`isChecking`).
    private var inFlight = UpdateChecksInFlight()
    private var tickQueued = false
    /// Main thread only. True from a manual press, or from a due scheduled check's
    /// start, until that check's model arrives. Unaffected by `refresh` and toggle
    /// reports, which can arrive while a check runs.
    var isChecking: Bool { inFlight.checking }
    /// Called on the main thread after every check, every refusal, every toggle
    /// write and every `refresh`. The Settings pane's Updates section renders it.
    var onChange: ((UpdateModel) -> Void)?
    /// Called on the main thread when a check is about to make its request, so the
    /// status line can say "Checking for updates..." before the answer arrives.
    var onCheckStarted: (() -> Void)?
    /// Called on the main thread when "Check for Updates..." was refused.
    var onManualRefused: ((ManualUpdateDecision) -> Void)?

    init(coordinator: UpdateCheckCoordinator) {
        self.coordinator = coordinator
    }

    /// The runner for this app copy: its version from Info.plist, its label from
    /// its own main executable's Mach-O header.
    convenience init(layout: Layout, launchedAt: Date = Date()) {
        let version = infoValue(layout, "CFBundleShortVersionString") ?? ""
        let cpuTypes = Bundle(url: layout.contents.deletingLastPathComponent())?
            .executableArchitectures?.map { $0.intValue } ?? []
        let label = updateArchLabel(architectures: updateArchitectureNames(cpuTypes: cpuTypes))
        self.init(coordinator: UpdateCheckCoordinator(
            transport: URLSessionUpdateTransport(), store: FileUpdateStateStore(), runningVersion: version,
            ownLabel: label, launchedAt: launchedAt))
    }

    func start() {
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [weak self] _ in self?.tick() }
        rearm(at: Date().addingTimeInterval(firstUpdateCheckDelay))
        refresh()
    }

    /// Read the state file again and report the model. Makes no request.
    func refresh() {
        queue.async { [weak self] in
            guard let self = self else { return }
            let model = self.coordinator.model()
            DispatchQueue.main.async { self.onChange?(model) }
        }
    }

    /// The "Check for updates automatically" toggle: write it on the check's
    /// queue, so it never races a check's own write, then decide again.
    func setAutoCheck(_ on: Bool, completion: @escaping (UpdateAutoCheckResult) -> Void) {
        queue.async { [weak self] in
            guard let self = self else { return }
            let result = self.coordinator.setAutoCheck(on)
            let model = self.coordinator.model()
            DispatchQueue.main.async {
                completion(result)
                self.onChange?(model)
                self.settingsChanged()
            }
        }
    }

    func stop() {
        timer?.invalidate()
        timer = nil
        if let observer = wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
        wakeObserver = nil
    }

    /// "Check for Updates...". The S3 button and the S5 menu commands call this.
    func checkNow() {
        guard !inFlight.manual else { return }
        inFlight.manual = true
        onCheckStarted?()
        queue.async { [weak self] in
            guard let self = self else { return }
            let result = self.coordinator.manualCheck()
            let model = self.coordinator.model()
            let wake = self.coordinator.nextWake()
            DispatchQueue.main.async {
                self.inFlight.manual = false
                if case .refused(let decision) = result { self.onManualRefused?(decision) }
                self.finish(model: model, wake: wake)
            }
        }
    }

    /// The toggle or the state file changed: decide again now.
    func settingsChanged() {
        tick()
    }

    private func tick() {
        guard !tickQueued else { return }
        tickQueued = true
        queue.async { [weak self] in
            guard let self = self else { return }
            // A due check is about to run: say so before the request goes out.
            if let due = self.coordinator.model().nextCheck, due <= Date() {
                DispatchQueue.main.async {
                    self.inFlight.scheduled = true
                    self.onCheckStarted?()
                }
            }
            let wake = self.coordinator.scheduledTick().wake
            let model = self.coordinator.model()
            DispatchQueue.main.async {
                self.tickQueued = false
                self.inFlight.scheduled = false
                self.finish(model: model, wake: wake)
            }
        }
    }

    private func finish(model: UpdateModel, wake: Date) {
        rearm(at: wake)
        onChange?(model)
    }

    /// At least a second out, so no answer from the coordinator can spin the timer.
    private func rearm(at date: Date) {
        timer?.invalidate()
        let t = Timer(fire: max(date, Date().addingTimeInterval(1)), interval: 0, repeats: false) { [weak self] _ in self?.tick() }
        t.tolerance = 60
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }
}
