import Foundation

enum SharingSwitchName: String, Codable, CaseIterable, Sendable {
    case browser
    case dlna
    case home
    case away
}

struct SwitchStatus: Codable, Equatable, Sendable {
    var on: Bool
    var busy: Bool
    var error: String?
}

struct SwitchesState: Codable, Equatable, Sendable {
    var browser: SwitchStatus
    var dlna: SwitchStatus

    subscript(name: SharingSwitchName) -> SwitchStatus {
        switch name {
        case .browser: return browser
        case .dlna: return dlna
        case .home, .away: return SwitchStatus(on: false, busy: false)
        }
    }

    static let empty = SwitchesState(
        browser: SwitchStatus(on: false, busy: false),
        dlna: SwitchStatus(on: false, busy: false)
    )
}

struct SharingLimit: Codable, Equatable, Sendable {
    var maxBitrateMbps: Int
    var maxResolution: Int
}

struct SharingHealth: Codable, Equatable, Sendable {
    var driveBitsPerSecond: Double
    var conversions: Int
    var maxConversions: Int
}

struct PendingTv: Codable, Equatable, Identifiable, Sendable {
    var ip: String
    var name: String
    var id: String { ip }
}

struct SharingStream: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var source: String
    var title: String
    var device: String
    var status: String
    var delivery: String
    var resolution: String?
    var hdr: String?
    var posterUrl: String?
    var poster: String?
    var target: String?
    var bitsPerSecond: Double
    var positionSec: Double?
    var durationSec: Double?
    var playbackId: String?
}

struct SharingComputer: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var name: String
    var online: Bool?
}

struct SharingHostInfo: Codable, Equatable, Sendable {
    var name: String
    var online: Bool
    var lastSeenAt: Double?
}

struct SharingTransfer: Codable, Equatable, Identifiable, Sendable {
    var id: String
    var title: String
    var kind: String
    var status: String
    var percent: Double?
    var bytesPerSecond: Double?
    var etaSec: Double?
    var deviceName: String?
}

struct SharingPanelState: Codable, Equatable, Sendable {
    var switches: SwitchesState
    var streams: [SharingStream]
    var bitsPerSecond: Double
    var pending: [PendingTv]
    var limit: SharingLimit?
    var health: SharingHealth?
    var accessMode: String?
    var publicUrl: String?
    var macs: [String]?
    var home: SwitchStatus?
    var away: SwitchStatus?
    var awayKind: String?
    var computers: [SharingComputer]
    var computer: String
    var host: SharingHostInfo?
    var transfers: [SharingTransfer]

    var splitWays: Bool { home != nil && away != nil }

    func switchStatus(_ name: SharingSwitchName) -> SwitchStatus {
        switch name {
        case .home: return home ?? SwitchStatus(on: false, busy: false)
        case .away: return away ?? SwitchStatus(on: false, busy: false)
        case .browser: return switches.browser
        case .dlna: return switches.dlna
        }
    }

    static let empty = SharingPanelState(
        switches: .empty,
        streams: [],
        bitsPerSecond: 0,
        pending: [],
        limit: nil,
        health: nil,
        accessMode: nil,
        publicUrl: nil,
        macs: nil,
        home: nil,
        away: nil,
        awayKind: nil,
        computers: [],
        computer: "",
        host: nil,
        transfers: []
    )
}

struct ActionResult: Codable, Sendable {
    var ok: Bool
    var message: String?
}

enum PanelFormat {
    static func rate(_ bitsPerSecond: Double) -> String {
        let mbps = max(0, bitsPerSecond) / 1_000_000.0
        if mbps <= 0 { return "0 Mbps" }
        if mbps < 1 { return "\(Int((mbps * 1000).rounded())) kbps" }
        if mbps >= 100 { return "\(Int(mbps.rounded())) Mbps" }
        return String(format: "%.1f Mbps", mbps)
    }

    static func bytesPerSecond(_ bps: Double) -> String {
        if bps <= 0 { return "" }
        let mb = bps / (1024.0 * 1024.0)
        if mb >= 1 {
            return mb >= 100 ? "\(Int(mb.rounded())) MB/s" : String(format: "%.1f MB/s", mb)
        }
        return "\(max(1, Int((bps / 1024.0).rounded()))) KB/s"
    }

    static func eta(_ sec: Double) -> String {
        let s = max(0, Int(sec.rounded()))
        if s < 60 { return "\(s)s left" }
        let mins = s / 60
        if mins < 60 { return "\(mins)m left" }
        let hours = mins / 60
        let rem = mins % 60
        return rem > 0 ? "\(hours)h \(rem)m left" : "\(hours)h left"
    }

    static func clock(_ sec: Double) -> String {
        let s = max(0, Int(floor(sec)))
        let h = s / 3600
        let m = (s / 60) % 60
        let r = s % 60
        return String(format: "%d:%02d:%02d", h, m, r)
    }

    static func delivery(_ stream: SharingStream) -> String {
        if stream.delivery == "transcode" {
            if let target = stream.target, !target.isEmpty {
                return "Converted video, \(target)"
            }
            return "Converted video"
        }
        if stream.delivery == "remux" {
            return "Original video, repackaged for this device"
        }
        return "Original file"
    }

    static func hostStatus(_ host: SharingHostInfo) -> String {
        if host.online { return "Online" }
        guard let ts = host.lastSeenAt else { return "Not reachable" }
        let seen = Date(timeIntervalSince1970: ts / 1000.0)
        let cal = Calendar.current
        let timeFmt = DateFormatter()
        timeFmt.timeStyle = .short
        timeFmt.dateStyle = .none
        if cal.isDateInToday(seen) {
            return "Not reachable, last seen \(timeFmt.string(from: seen))"
        }
        let dateFmt = DateFormatter()
        dateFmt.setLocalizedDateFormatFromTemplate("MMM d")
        return "Not reachable, last seen \(dateFmt.string(from: seen)) \(timeFmt.string(from: seen))"
    }

    static func health(_ state: SharingPanelState) -> String? {
        guard let h = state.health else { return nil }
        if state.streams.isEmpty && h.driveBitsPerSecond <= 0 { return nil }
        let conv = h.conversions > 0 ? " · \(h.conversions) of \(h.maxConversions) conversions in use" : ""
        return "Reading from Drive \(rate(h.driveBitsPerSecond))\(conv)"
    }
}
