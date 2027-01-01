import AppKit
import Combine
import Foundation

struct InFlightAction: Equatable {
    var controlKey: String
    var computer: String
    var switchOn: Bool?
    var computerId: String?
    var tvDecision: String?
    var limit: SharingLimit?
    var accessMode: String?
}

@MainActor
final class PanelStore: ObservableObject {
    static let sliderOriginal = 201
    static let maxVisibleTransfers = 5
    private static let copiedDurationNs: UInt64 = 1_500_000_000
    private static let sliderSettleNs: UInt64 = 400_000_000

    @Published var state: SharingPanelState = .empty
    @Published var inFlight: [String: InFlightAction] = [:]
    @Published var actionError: (computer: String, text: String)? = nil
    @Published var copied = false
    @Published var draftBitrateMbps: Int? = nil
    @Published var tvSettingsExpanded = false
    @Published var resolutionExpandedOverride: Bool? = nil

    var onSendEvent: ((String) -> Void)?

    private var nextRequestId = 1
    private var pendingRequests: [String: (key: String, computer: String, isCopyLink: Bool)] = [:]
    private var draftSettleTask: Task<Void, Never>? = nil
    private var draftReady = false
    private var copiedResetTask: Task<Void, Never>? = nil
    private var posterCache: [String: NSImage] = [:]

    func applyStateJSON(_ json: String) {
        guard let data = json.data(using: .utf8),
              let decoded = try? JSONDecoder().decode(SharingPanelState.self, from: data)
        else { return }
        if decoded.computer != state.computer {
            clearCopied()
            dropDraft()
        }
        state = decoded
        if decoded.limit == nil {
            dropDraft()
        }
    }

    func resolveAction(requestId: String, resultJSON: String) {
        guard let pending = pendingRequests.removeValue(forKey: requestId) else { return }
        inFlight.removeValue(forKey: pending.key)

        var result = ActionResult(ok: false, message: "That did not work.")
        if let data = resultJSON.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(ActionResult.self, from: data) {
            result = decoded
        }

        if !result.ok {
            actionError = (pending.computer, result.message?.isEmpty == false ? result.message! : "That did not work.")
        } else if pending.isCopyLink {
            markCopied()
        }

        flushDraftIfReady()
    }

    func pendingAction(for controlKey: String) -> InFlightAction? {
        inFlight["\(state.computer)|\(controlKey)"]
    }

    func isSwitchOn(_ name: SharingSwitchName) -> Bool {
        if let pending = pendingAction(for: "switch:\(name.rawValue)"), let on = pending.switchOn {
            return on
        }
        return state.switchStatus(name).on
    }

    func isSwitchBusy(_ name: SharingSwitchName) -> Bool {
        pendingAction(for: "switch:\(name.rawValue)") != nil || state.switchStatus(name).busy
    }

    var effectiveComputer: String {
        if let choosing = pendingAction(for: "choose-computer"), let id = choosing.computerId {
            return id
        }
        return state.computer
    }

    var displayedError: String? {
        if let err = actionError, err.computer == state.computer, !err.text.isEmpty {
            return err.text
        }
        for name in [SharingSwitchName.home, .away, .browser, .dlna] {
            if let err = state.switchStatus(name).error, !err.isEmpty {
                return err
            }
        }
        return nil
    }

    var effectiveLimit: SharingLimit? {
        if let pending = pendingAction(for: "set-limit")?.limit {
            return pending
        }
        return state.limit
    }

    var effectiveAccessMode: String? {
        if let pending = pendingAction(for: "set-access-mode")?.accessMode {
            return pending
        }
        return state.accessMode
    }

    var displayedBitrateMbps: Int {
        if let draftBitrateMbps { return draftBitrateMbps }
        return effectiveLimit?.maxBitrateMbps ?? 0
    }

    var isResolutionExpanded: Bool {
        if let override = resolutionExpandedOverride { return override }
        return (effectiveLimit?.maxResolution ?? 0) > 0
    }

    func posterImage(for dataUri: String?) -> NSImage? {
        guard let dataUri, !dataUri.isEmpty else { return nil }
        if let cached = posterCache[dataUri] { return cached }
        guard let comma = dataUri.firstIndex(of: ",") else { return nil }
        let base64 = String(dataUri[dataUri.index(after: comma)...])
        guard let data = Data(base64Encoded: base64), let img = NSImage(data: data) else { return nil }
        if posterCache.count > 24 { posterCache.removeAll() }
        posterCache[dataUri] = img
        return img
    }

    func toggleSwitch(_ name: SharingSwitchName) {
        guard !isSwitchBusy(name) else { return }
        let nextOn = !state.switchStatus(name).on
        sendAction(
            controlKey: "switch:\(name.rawValue)",
            payload: ["type": "switch", "name": name.rawValue, "on": nextOn],
            meta: InFlightAction(controlKey: "switch:\(name.rawValue)", computer: state.computer, switchOn: nextOn)
        )
    }

    func chooseComputer(_ id: String) {
        guard id != effectiveComputer else { return }
        sendAction(
            controlKey: "choose-computer",
            payload: ["type": "choose-computer", "id": id],
            meta: InFlightAction(controlKey: "choose-computer", computer: state.computer, computerId: id)
        )
    }

    func stopStream(_ playbackId: String) {
        sendAction(
            controlKey: "stop-stream:\(playbackId)",
            payload: ["type": "stop-stream", "playbackId": playbackId],
            meta: InFlightAction(controlKey: "stop-stream:\(playbackId)", computer: state.computer)
        )
    }

    func answerTv(ip: String, decision: String) {
        sendAction(
            controlKey: "answer-tv:\(ip)",
            payload: ["type": "answer-tv", "ip": ip, "decision": decision],
            meta: InFlightAction(controlKey: "answer-tv:\(ip)", computer: state.computer, tvDecision: decision)
        )
    }

    func setLimit(maxBitrateMbps: Int, maxResolution: Int) {
        let limit = SharingLimit(maxBitrateMbps: maxBitrateMbps, maxResolution: maxResolution)
        sendAction(
            controlKey: "set-limit",
            payload: ["type": "set-limit", "maxBitrateMbps": maxBitrateMbps, "maxResolution": maxResolution],
            meta: InFlightAction(controlKey: "set-limit", computer: state.computer, limit: limit)
        )
    }

    func setAccessMode(_ mode: String) {
        guard mode == "tailscale" || mode == "public", mode != effectiveAccessMode else { return }
        sendAction(
            controlKey: "set-access-mode",
            payload: ["type": "set-access-mode", "mode": mode],
            meta: InFlightAction(controlKey: "set-access-mode", computer: state.computer, accessMode: mode)
        )
    }

    func updateSliderDraft(_ rawValue: Int) {
        guard state.limit != nil else { return }
        draftSettleTask?.cancel()
        draftSettleTask = nil
        draftReady = false
        draftBitrateMbps = rawValue >= Self.sliderOriginal ? 0 : max(8, rawValue)
    }

    func commitSliderDraft() {
        guard draftBitrateMbps != nil else { return }
        draftSettleTask?.cancel()
        draftSettleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.sliderSettleNs)
            guard !Task.isCancelled, let self else { return }
            self.draftReady = true
            self.flushDraftIfReady()
        }
    }

    func pickResolution(_ resolution: Int) {
        guard let current = effectiveLimit, resolution != current.maxResolution else { return }
        let mbps = displayedBitrateMbps
        dropDraft()
        setLimit(maxBitrateMbps: mbps, maxResolution: resolution)
    }

    func simpleAction(_ type: String) {
        sendAction(
            controlKey: type,
            payload: ["type": type],
            meta: InFlightAction(controlKey: type, computer: state.computer),
            isCopyLink: type == "copy-link"
        )
    }

    func resetOnClose() {
        tvSettingsExpanded = false
        clearCopied()
        dropDraft()
    }

    private func dropDraft() {
        draftSettleTask?.cancel()
        draftSettleTask = nil
        draftReady = false
        draftBitrateMbps = nil
    }

    private func flushDraftIfReady() {
        guard draftReady, let mbps = draftBitrateMbps, pendingAction(for: "set-limit") == nil else { return }
        dropDraft()
        guard let limit = state.limit else { return }
        if mbps != limit.maxBitrateMbps {
            setLimit(maxBitrateMbps: mbps, maxResolution: limit.maxResolution)
        }
    }

    private func markCopied() {
        copiedResetTask?.cancel()
        copied = true
        copiedResetTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.copiedDurationNs)
            guard !Task.isCancelled, let self else { return }
            self.copied = false
        }
    }

    private func clearCopied() {
        copiedResetTask?.cancel()
        copiedResetTask = nil
        copied = false
    }

    private func sendAction(
        controlKey: String,
        payload: [String: Any],
        meta: InFlightAction,
        isCopyLink: Bool = false
    ) {
        let computer = state.computer
        let fullKey = "\(computer)|\(controlKey)"
        guard inFlight[fullKey] == nil else { return }

        let reqId = "req-\(nextRequestId)"
        nextRequestId += 1

        inFlight[fullKey] = meta
        pendingRequests[reqId] = (key: fullKey, computer: computer, isCopyLink: isCopyLink)
        actionError = nil

        let envelope: [String: Any] = [
            "type": "action",
            "requestId": reqId,
            "computer": computer,
            "action": payload,
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: envelope),
              let json = String(data: data, encoding: .utf8)
        else {
            inFlight.removeValue(forKey: fullKey)
            pendingRequests.removeValue(forKey: reqId)
            return
        }
        onSendEvent?(json)
    }
}
