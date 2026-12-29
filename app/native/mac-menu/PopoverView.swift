import AppKit
import SwiftUI

private struct PopoverBodyHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct PopoverFooterHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct MeasureHeight<Key: PreferenceKey>: View where Key.Value == CGFloat {
    var body: some View {
        GeometryReader { proxy in
            Color.clear.preference(key: Key.self, value: proxy.size.height)
        }
    }
}

struct SharingPopoverView: View {
    static let width: CGFloat = 340
    static let minHeight: CGFloat = 140
    static let maxHeight: CGFloat = 660

    @ObservedObject var store: PanelStore
    var onPreferredHeightChange: ((CGFloat) -> Void)? = nil

    @Namespace private var computerTabs
    @Namespace private var resolutionTabs
    @ViewState private var bodyHeight: CGFloat = 0
    @ViewState private var footerHeight: CGFloat = 42
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var isLiveContainer: Bool { onPreferredHeightChange != nil }
    private var isLocal: Bool { store.state.host == nil }
    private var isOffline: Bool {
        if let host = store.state.host { return !host.online }
        return false
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if isLiveContainer {
                ScrollView(.vertical, showsIndicators: false) {
                    mainSections
                        .background(MeasureHeight<PopoverBodyHeightKey>())
                        .frame(width: Self.width, alignment: .topLeading)
                }
                .frame(maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
            } else {
                mainSections
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(width: Self.width, alignment: .topLeading)
            }

            bottomSection
                .background(MeasureHeight<PopoverFooterHeightKey>())
                .fixedSize(horizontal: false, vertical: true)
                .layoutPriority(1)
        }
        .frame(width: Self.width)
        .frame(maxHeight: isLiveContainer ? .infinity : nil, alignment: .top)
        .popoverSurface()
        .foregroundStyle(Theme.text)
        .focusEffectDisabled()
        .environment(\.colorScheme, .dark)
        .onPreferenceChange(PopoverBodyHeightKey.self) { h in
            if abs(h - bodyHeight) >= 0.5 {
                bodyHeight = h
                reportPreferredHeight()
            }
        }
        .onPreferenceChange(PopoverFooterHeightKey.self) { h in
            if abs(h - footerHeight) >= 0.5 {
                footerHeight = h
                reportPreferredHeight()
            }
        }
    }

    private func reportPreferredHeight() {
        guard let onPreferredHeightChange, bodyHeight > 0, footerHeight > 0 else { return }
        onPreferredHeightChange(bodyHeight + footerHeight)
    }

    private var mainSections: some View {
        VStack(alignment: .leading, spacing: 0) {
            headerSection

            if isOffline, let host = store.state.host {
                offlineSection(host: host)
            }

            if !store.state.transfers.isEmpty {
                transfersSection
            }

            if isLocal {
                settingsSection(local: true)
            }

            if !isOffline && !store.state.pending.isEmpty {
                pendingSection
            }

            if !isOffline {
                streamsSection
            }

            if !isLocal && !isOffline {
                settingsSection(local: false)
            }
        }
    }

    // MARK: - Header

    private var headerSection: some View {
        let state = store.state
        let title = state.host?.name ?? (state.computers.isEmpty ? "Sharing" : "This Mac")
        return VStack(alignment: .leading, spacing: 8) {
            if !state.computers.isEmpty {
                computerSwitcher(state.computers)
            }

            HStack(alignment: .firstTextBaseline, spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 14, weight: .semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    if let host = state.host {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(host.online ? Theme.green : Theme.yellow)
                                .frame(width: 6, height: 6)
                            Text(PanelFormat.hostStatus(host))
                                .font(Theme.sub)
                                .foregroundStyle(Theme.text2)
                                .lineLimit(1)
                        }
                    }
                }
                Spacer(minLength: 4)
                if !state.streams.isEmpty {
                    Text(PanelFormat.rate(state.bitsPerSecond))
                        .font(Theme.mono)
                        .monospacedDigit()
                        .foregroundStyle(Theme.text2)
                }
            }

            if let host = state.host, host.online {
                serviceChipsRow
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 11)
    }

    private func computerSwitcher(_ computers: [SharingComputer]) -> some View {
        let selected = store.effectiveComputer
        let choosing = store.pendingAction(for: "choose-computer") != nil
        return HStack(spacing: 2) {
            ForEach(computers) { computer in
                let active = computer.id == selected
                Button {
                    withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                        store.chooseComputer(computer.id)
                    }
                } label: {
                    HStack(spacing: 6) {
                        if let online = computer.online {
                            Circle()
                                .fill(online ? Theme.green : Theme.yellow)
                                .frame(width: 6, height: 6)
                        }
                        Text(computer.name)
                            .font(.system(size: 12, weight: active ? .medium : .regular))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    .foregroundStyle(active ? Theme.text : Theme.text2)
                    .padding(.horizontal, 9)
                    .frame(maxWidth: .infinity)
                    .frame(height: 26)
                    .background {
                        if active {
                            GlassThumb(namespace: computerTabs, id: "computer")
                        }
                    }
                    .contentShape(.capsule)
                }
                .buttonStyle(.plain)
                .disabled(choosing)
                .opacity(choosing ? (active ? 0.8 : 0.5) : 1)
            }
        }
        .padding(2)
        .background(Color.white.opacity(0.05), in: .capsule)
        .animation(.tabSwitch(reduceMotion: reduceMotion), value: selected)
    }

    private var serviceChipsRow: some View {
        HStack(spacing: 6) {
            serviceChip(.browser, label: "Browser")
            let tvLabel: String = {
                if store.isSwitchOn(.tv), let code = store.state.pairingCode, !code.isEmpty {
                    return "TV · \(code)"
                }
                return "TV"
            }()
            serviceChip(.tv, label: tvLabel)
            serviceChip(.dlna, label: "DLNA")
        }
    }

    private func serviceChip(_ name: SharingSwitchName, label: String) -> some View {
        let sw = store.state.switches[name]
        let isOn = store.isSwitchOn(name) && sw.error == nil
        let isError = sw.error != nil
        let isBusy = store.isSwitchBusy(name)
        let dotColor: Color = isError ? Theme.red : (isOn ? Theme.green : Theme.muted)
        let textColor: Color = isError ? Theme.red : (isOn ? Theme.text : Theme.muted)

        return HStack(spacing: 5) {
            Circle()
                .fill(dotColor)
                .frame(width: 5, height: 5)
            Text(label)
                .font(Theme.mono)
                .foregroundStyle(textColor)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(isOn ? Theme.fillHover : Color.white.opacity(0.03), in: .capsule)
        .overlay {
            Capsule().strokeBorder(isOn || isError ? Theme.border : Theme.separator, lineWidth: 0.75)
        }
        .opacity(isBusy ? 0.65 : 1)
    }

    // MARK: - Offline

    private func offlineSection(host: SharingHostInfo) -> some View {
        let choosing = store.pendingAction(for: "choose-computer") != nil
        let forgetting = store.pendingAction(for: "forget-host") != nil
        return VStack(alignment: .leading, spacing: 0) {
            Separator()
            VStack(alignment: .leading, spacing: 10) {
                Text("Lumex isn't answering on \(host.name). It may be off or asleep.")
                    .font(Theme.body)
                    .foregroundStyle(Theme.text2)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Button("Switch to This Mac") {
                        store.chooseComputer("")
                    }
                    .buttonStyle(LumexButtonStyle(kind: .secondary))
                    .disabled(choosing)

                    Button("Forget") {
                        store.simpleAction("forget-host")
                    }
                    .buttonStyle(LumexButtonStyle(kind: .quiet))
                    .disabled(forgetting)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
        }
    }

    // MARK: - Transfers

    private var transfersSection: some View {
        let transfers = store.state.transfers
        let totalSpeed = transfers.reduce(0.0) { $0 + ($1.bytesPerSecond ?? 0) }
        let countLabel = transfers.count == 1 ? "1 active" : "\(transfers.count) active"
        let speedLabel = totalSpeed > 0 ? PanelFormat.bytesPerSecond(totalSpeed) : ""
        let meta = [countLabel, speedLabel].filter { !$0.isEmpty }.joined(separator: " · ")
        let visible = Array(transfers.prefix(PanelStore.maxVisibleTransfers))
        let extra = transfers.count - visible.count

        return VStack(alignment: .leading, spacing: 0) {
            Separator()
            sectionHeader(label: "Transfers", meta: meta)
            ForEach(Array(visible.enumerated()), id: \.element.id) { index, transfer in
                if index > 0 { Separator().padding(.horizontal, 14) }
                transferRow(transfer)
            }
            if extra > 0 {
                Text("+\(extra) more in Lumex")
                    .font(Theme.mono)
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
            }
        }
    }

    private func transferRow(_ t: SharingTransfer) -> some View {
        let pct = t.percent.map { Int($0.rounded()) }
        let statText: String = {
            if t.status == "paused" { return pct != nil ? "Paused · \(pct!)%" : "Paused" }
            if t.status == "queued" { return "Queued" }
            return pct != nil ? "\(pct!)%" : "Running"
        }()
        let speed = t.bytesPerSecond.map { PanelFormat.bytesPerSecond($0) } ?? ""
        let eta = t.etaSec.map { PanelFormat.eta($0) } ?? ""
        let meta = [t.kind, t.deviceName ?? "", speed, eta].filter { !$0.isEmpty }.joined(separator: " · ")
        let showBar = t.percent != nil || t.status == "running"

        return VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(t.title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 4)
                Text(statText)
                    .font(Theme.mono)
                    .monospacedDigit()
                    .foregroundStyle(t.status == "paused" ? Theme.yellow : Theme.text2)
            }
            if !meta.isEmpty {
                Text(meta)
                    .font(Theme.mono)
                    .monospacedDigit()
                    .foregroundStyle(Theme.text2)
                    .lineLimit(1)
            }
            if showBar {
                ProgressBarView(
                    fraction: t.percent.map { min(1, max(0, $0 / 100.0)) },
                    paused: t.status == "paused"
                )
                .padding(.top, 4)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
    }

    // MARK: - Pending TVs

    private var pendingSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Separator()
            ForEach(Array(store.state.pending.enumerated()), id: \.element.id) { index, tv in
                if index > 0 { Separator().padding(.horizontal, 14) }
                pendingRow(tv)
            }
        }
    }

    private func pendingRow(_ tv: PendingTv) -> some View {
        let pending = store.pendingAction(for: "answer-tv:\(tv.ip)")
        return VStack(alignment: .leading, spacing: 3) {
            Text("\(tv.name) wants to connect")
                .font(.system(size: 12.5, weight: .semibold))
            Text(tv.ip)
                .font(Theme.mono)
                .foregroundStyle(Theme.text2)
            HStack(spacing: 6) {
                Button("Allow once") { store.answerTv(ip: tv.ip, decision: "allow-once") }
                    .buttonStyle(LumexButtonStyle(kind: .secondary))
                    .disabled(pending != nil)
                Button("Always allow") { store.answerTv(ip: tv.ip, decision: "remember") }
                    .buttonStyle(LumexButtonStyle(kind: .secondary))
                    .disabled(pending != nil)
                Button("Block") { store.answerTv(ip: tv.ip, decision: "block") }
                    .buttonStyle(LumexButtonStyle(kind: .destructive))
                    .disabled(pending != nil)
            }
            .padding(.top, 5)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    // MARK: - Streams

    private var streamsSection: some View {
        let streams = store.state.streams
        let health = PanelFormat.health(store.state)

        return VStack(alignment: .leading, spacing: 0) {
            Separator()
            if streams.isEmpty {
                Text("Nobody is watching right now.")
                    .font(Theme.body)
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
            } else {
                sectionHeader(
                    label: "Watching now",
                    meta: streams.count == 1 ? "1 stream" : "\(streams.count) streams"
                )
                ForEach(Array(streams.enumerated()), id: \.element.id) { index, stream in
                    if index > 0 { Separator().padding(.horizontal, 14) }
                    streamRow(stream)
                }
            }
            if let health {
                Text(health)
                    .font(Theme.mono)
                    .monospacedDigit()
                    .foregroundStyle(Theme.text2)
                    .padding(.horizontal, 14)
                    .padding(.bottom, 10)
            }
        }
    }

    private func streamRow(_ s: SharingStream) -> some View {
        let hasTime = (s.durationSec ?? 0) > 0 && s.positionSec != nil
        let timeStr = hasTime ? "\(PanelFormat.clock(s.positionSec!)) of \(PanelFormat.clock(s.durationSec!))" : ""
        let subtitle = [s.device, s.status, timeStr].filter { !$0.isEmpty }.joined(separator: " · ")
        let stopping = s.playbackId.map { store.pendingAction(for: "stop-stream:\($0)") != nil } ?? false

        return HStack(alignment: .top, spacing: 11) {
            if let poster = store.posterImage(for: s.poster) {
                Image(nsImage: poster)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 50, height: 75)
                    .clipShape(RoundedRectangle(cornerRadius: 6))
                    .overlay {
                        RoundedRectangle(cornerRadius: 6).strokeBorder(Theme.border, lineWidth: 0.75)
                    }
            }

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(s.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    if let pid = s.playbackId {
                        Button("Stop") { store.stopStream(pid) }
                            .buttonStyle(LumexButtonStyle(kind: .quiet))
                            .disabled(stopping)
                    }
                }

                Text(subtitle)
                    .font(Theme.sub)
                    .foregroundStyle(Theme.text2)
                    .fixedSize(horizontal: false, vertical: true)

                HStack(spacing: 10) {
                    specCell(label: "Movie", value: s.resolution ?? "Unknown")
                    specCell(label: "HDR", value: s.hdr ?? (s.resolution != nil ? "No" : "Unknown"))
                    specCell(label: "Sending", value: PanelFormat.rate(s.bitsPerSecond))
                }
                .padding(.top, 4)

                Text(PanelFormat.delivery(s))
                    .font(Theme.sub)
                    .foregroundStyle(Theme.text2)
                    .padding(.top, 2)

                if hasTime, let pos = s.positionSec, let dur = s.durationSec, dur > 0 {
                    ProgressBarView(fraction: min(1, max(0, pos / dur)), paused: false)
                        .padding(.top, 4)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    private func specCell(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            Text(label)
                .font(Theme.monoSmall)
                .foregroundStyle(Theme.muted)
            Text(value)
                .font(Theme.mono)
                .monospacedDigit()
                .foregroundStyle(Theme.text)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // MARK: - Settings / Controls

    private func settingsSection(local: Bool) -> some View {
        let code = store.isSwitchOn(.tv) ? store.state.pairingCode : nil
        let codeSuffix = (code?.isEmpty == false) ? ", code \(code!)" : ""
        let summary = "Browser \(store.isSwitchOn(.browser) ? "on" : "off"), TV \(store.isSwitchOn(.tv) ? "on" : "off")\(codeSuffix)"
        let expanded = local || store.hostSettingsExpanded

        return VStack(alignment: .leading, spacing: 0) {
            Separator()
            if local {
                sectionHeader(label: "Sharing controls", meta: "")
            } else {
                DisclosureRow(
                    title: "Host settings",
                    summary: summary,
                    expanded: store.hostSettingsExpanded
                ) {
                    withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                        store.hostSettingsExpanded.toggle()
                    }
                }
            }

            if expanded {
                VStack(alignment: .leading, spacing: 2) {
                    switchRow(.browser, title: "Browser access", hint: "Watch from any browser")
                    let tvHint = (code?.isEmpty == false) ? "Pairing code \(code!)" : "On your home network"
                    switchRow(.tv, title: "TV app and phone remotes", hint: tvHint)
                    switchRow(.dlna, title: "TV (DLNA)", hint: "For TVs without the Lumex app")

                    if let limit = store.effectiveLimit {
                        limitControls(limit: limit, local: local)
                    } else if !local {
                        Text("To set the bitrate for TVs from here, update Lumex on the host and your sync server.")
                            .font(Theme.sub)
                            .foregroundStyle(Theme.text2)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 14)
                            .padding(.top, 6)
                            .padding(.bottom, 6)
                    }

                    if let url = store.state.publicUrl, !url.isEmpty {
                        Button(store.copied ? "Copied" : "Copy browser link") {
                            store.simpleAction("copy-link")
                        }
                        .buttonStyle(LumexButtonStyle(kind: .secondary))
                        .disabled(store.pendingAction(for: "copy-link") != nil)
                        .padding(.horizontal, 14)
                        .padding(.top, 4)
                        .padding(.bottom, 6)
                    }
                }
                .padding(.bottom, 6)
                .transition(.opacity)
            }
        }
    }

    private func switchRow(_ name: SharingSwitchName, title: String, hint: String) -> some View {
        let isOn = store.isSwitchOn(name)
        let isBusy = store.isSwitchBusy(name)
        return SwitchHoverRow {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.system(size: 12.5))
                        .foregroundStyle(Theme.text)
                    Text(hint)
                        .font(Theme.sub)
                        .foregroundStyle(Theme.text2)
                }
                Spacer(minLength: 4)
                Toggle(title, isOn: Binding(
                    get: { isOn },
                    set: { _ in store.toggleSwitch(name) }
                ))
                .toggleStyle(.switch)
                .controlSize(.mini)
                .labelsHidden()
                .tint(Theme.green)
                .disabled(isBusy)
            }
            .opacity(isBusy ? 0.65 : 1)
        } onTap: {
            store.toggleSwitch(name)
        }
    }

    private func limitControls(limit: SharingLimit, local: Bool) -> some View {
        let pending = store.pendingAction(for: "set-limit") != nil
        let mbps = store.displayedBitrateMbps
        let valueLabel = mbps > 0 ? "\(mbps) Mbps" : "Original"
        let sliderBinding = Binding<Double>(
            get: { Double(mbps > 0 ? mbps : PanelStore.sliderOriginal) },
            set: { store.updateSliderDraft(Int($0.rounded())) }
        )
        let choices: [(Int, String)] = [(0, "Same as the movie"), (1080, "1080p"), (720, "720p")]

        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Max bitrate for TVs")
                    .font(Theme.body)
                    .foregroundStyle(Theme.text)
                Spacer()
                Text(valueLabel)
                    .font(Theme.mono)
                    .monospacedDigit()
                    .foregroundStyle(Theme.text2)
            }

            Slider(value: sliderBinding, in: 8...Double(PanelStore.sliderOriginal), step: 1) { editing in
                if !editing { store.commitSliderDraft() }
            }
            .controlSize(.mini)
            .tint(Theme.accent)
            .opacity(pending ? 0.7 : 1)

            HStack {
                Text("8 Mbps")
                Spacer()
                Text("50 Mbps")
                Spacer()
                Text("100 Mbps")
                Spacer()
                Text("Original")
            }
            .font(Theme.monoSmall)
            .foregroundStyle(Theme.muted)

            Button {
                withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                    store.resolutionExpandedOverride = !store.isResolutionExpanded
                }
            } label: {
                HStack(spacing: 5) {
                    Text("Resolution")
                        .font(Theme.sub)
                        .foregroundStyle(Theme.text2)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .rotationEffect(.degrees(store.isResolutionExpanded ? 90 : 0))
                }
            }
            .buttonStyle(.plain)
            .padding(.top, 2)

            if store.isResolutionExpanded {
                HStack(spacing: 4) {
                    ForEach(choices, id: \.0) { value, label in
                        let selected = limit.maxResolution == value
                        Button {
                            withAnimation(.tabSwitch(reduceMotion: reduceMotion)) {
                                store.pickResolution(value)
                            }
                        } label: {
                            Text(label)
                                .font(.system(size: 11.5, weight: selected ? .medium : .regular))
                                .foregroundStyle(selected ? Theme.text : Theme.text2)
                                .padding(.horizontal, 8)
                                .frame(height: 22)
                                .background {
                                    if selected {
                                        GlassThumb(namespace: resolutionTabs, id: "res")
                                    }
                                }
                                .contentShape(.capsule)
                        }
                        .buttonStyle(.plain)
                        .disabled(pending)
                    }
                }
                .padding(2)
                .background(Color.white.opacity(0.05), in: .capsule)
                .animation(.tabSwitch(reduceMotion: reduceMotion), value: limit.maxResolution)
            }

            Text("Also for browsers set to Auto. \(local ? "This Mac" : "The host") converts movies above it, one at a time.")
                .font(Theme.sub)
                .foregroundStyle(Theme.text2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 2)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
    }

    // MARK: - Footer

    private var bottomSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let error = store.displayedError {
                Separator()
                Text(error)
                    .font(Theme.body)
                    .foregroundStyle(Theme.red)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
            }
            Separator()
            HStack(spacing: 4) {
                Button(isLocal ? "Sharing settings" : "This Mac's sharing") {
                    store.simpleAction("open-sharing")
                }
                Button("Open Lumex") {
                    store.simpleAction("open-lumex")
                }
                Spacer(minLength: 4)
                Button("Quit") {
                    store.simpleAction("quit")
                }
            }
            .buttonStyle(LumexButtonStyle(kind: .quiet))
            .padding(.horizontal, 8)
            .padding(.vertical, 8)
        }
    }

    private func sectionHeader(label: String, meta: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
                .font(Theme.mono)
                .foregroundStyle(Theme.muted)
            Spacer(minLength: 4)
            if !meta.isEmpty {
                Text(meta)
                    .font(Theme.mono)
                    .monospacedDigit()
                    .foregroundStyle(Theme.text2)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 9)
        .padding(.bottom, 3)
    }
}

// MARK: - Supporting Views

private struct DisclosureRow: View {
    let title: String
    let summary: String
    let expanded: Bool
    let action: () -> Void
    @ViewState private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 12.5))
                    .foregroundStyle(Theme.text)
                Spacer(minLength: 4)
                if !expanded {
                    Text(summary)
                        .font(Theme.mono)
                        .foregroundStyle(Theme.text2)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(Theme.text2)
                    .rotationEffect(.degrees(expanded ? 90 : 0))
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(isHovered ? Theme.fillHover : .clear, in: .rect(cornerRadius: Theme.radius))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 4)
        .padding(.vertical, 4)
        .onHover { isHovered = $0 }
    }
}

private struct SwitchHoverRow<Content: View>: View {
    @ViewBuilder let content: () -> Content
    let onTap: () -> Void
    @ViewState private var isHovered = false

    var body: some View {
        content()
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(isHovered ? Theme.fillHover : .clear, in: .rect(cornerRadius: Theme.radius))
            .contentShape(.rect)
            .onTapGesture(perform: onTap)
            .padding(.horizontal, 4)
            .onHover { isHovered = $0 }
    }
}

private struct ProgressBarView: View {
    let fraction: Double?
    let paused: Bool

    var body: some View {
        GeometryReader { proxy in
            let width = max(0, proxy.size.width)
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.14))
                if let fraction {
                    Capsule()
                        .fill(paused ? Theme.yellow : Theme.accent)
                        .frame(width: max(2, width * fraction))
                } else {
                    Capsule()
                        .fill(Theme.accent.opacity(0.6))
                        .frame(width: width * 0.35)
                }
            }
        }
        .frame(height: 2.5)
    }
}
