import AppKit
import SwiftUI

/// In the macOS 27 SDK `@State` is a macro whose compiler plugin ships only with Xcode.
/// Going through the type keeps builds working with just the Command Line Tools.
typealias ViewState = SwiftUI.State

/// Lumex tokens (`design.md` and `styles.css`). Translucent fills let Liquid Glass show through.
enum Theme {
    static let background = Color(hex: 0x0b0b0b)
    static let control = Color.white.opacity(0.06)
    static let hover = Color.white.opacity(0.09)
    static let active = Color.white.opacity(0.15)
    static let border = Color.white.opacity(0.13)
    static let separator = Color.white.opacity(0.09)
    static let text = Color(hex: 0xf3f3f3)
    static let text2 = Color(hex: 0xa8a8a8)
    static let muted = Color(hex: 0x808080)
    static let accent = Color(hex: 0xededed)
    static let accentHover = Color(hex: 0xd4d4d4)
    static let onAccent = Color(hex: 0x111111)
    static let green = Color(hex: 0x34d399)
    static let yellow = Color(hex: 0xfbbf24)
    static let red = Color(hex: 0xf87171)

    static let radius: CGFloat = 8
    static let softRadius: CGFloat = 12
    static let fillHover = Color.white.opacity(0.06)
    static let fillActive = Color.white.opacity(0.11)

    static let mono = Font.system(size: 11, design: .monospaced)
    static let monoSmall = Font.system(size: 10.5, design: .monospaced)
    static let body = Font.system(size: 12)
    static let sub = Font.system(size: 11.5)
}

private extension Color {
    init(hex: UInt32) {
        self.init(
            red: Double((hex >> 16) & 0xff) / 255,
            green: Double((hex >> 8) & 0xff) / 255,
            blue: Double(hex & 0xff) / 255
        )
    }
}

extension View {
    /// Native Liquid Glass on macOS 26 and later, translucent fill fallback before that.
    @ViewBuilder
    func glassSurface(
        _ isOn: Bool = true,
        in shape: some Shape = Capsule(),
        interactive: Bool = false,
        fallback: Color = Theme.fillActive
    ) -> some View {
        if #available(macOS 26.0, *) {
            glassEffect(isOn ? .clear.interactive(interactive) : .identity, in: shape)
        } else {
            background(isOn ? fallback : .clear, in: shape)
        }
    }

    /// NSPopover draws its own Liquid Glass on macOS 26+, so darken just enough for crisp text.
    @ViewBuilder
    func popoverSurface() -> some View {
        if #available(macOS 26.0, *) {
            background(Theme.background.opacity(0.45))
        } else {
            background(Theme.background)
        }
    }
}

/// Sliding Liquid Glass capsule behind the active tab or segment.
struct GlassThumb: View {
    var namespace: Namespace.ID
    var id: String = "thumb"

    var body: some View {
        Color.clear
            .glassSurface(interactive: true)
            .matchedGeometryEffect(id: id, in: namespace)
    }
}

extension Animation {
    static func tabSwitch(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.14)
    }

    static func subtle(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .easeInOut(duration: 0.18)
    }
}

struct Separator: View {
    var body: some View {
        Rectangle()
            .fill(Theme.separator)
            .frame(height: 1)
    }
}

struct LumexButtonStyle: ButtonStyle {
    enum Kind { case primary, secondary, quiet, destructive }
    var kind: Kind = .secondary
    var fullWidth = false

    func makeBody(configuration: Configuration) -> some View {
        Chrome(configuration: configuration, kind: kind, fullWidth: fullWidth)
    }

    private struct Chrome: View {
        let configuration: Configuration
        let kind: Kind
        let fullWidth: Bool
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion
        @ViewState private var isHovered = false

        var body: some View {
            let lit = isEnabled && (isHovered || configuration.isPressed)
            configuration.label
                .font(.system(size: 12, weight: kind == .primary || kind == .destructive ? .medium : .regular))
                .lineLimit(1)
                .foregroundStyle(foreground(lit))
                .padding(.horizontal, kind == .quiet ? 7 : 10)
                .frame(maxWidth: fullWidth ? .infinity : nil)
                .frame(height: kind == .primary ? 28 : 24)
                .background(fill(lit), in: .capsule)
                .glassSurface(kind == .secondary, interactive: isEnabled, fallback: Theme.control)
                .contentShape(.capsule)
                .opacity(isEnabled ? 1 : 0.45)
                .scaleEffect(configuration.isPressed && isEnabled && !reduceMotion ? 0.97 : 1)
                .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
                .onHover { isHovered = $0 }
        }

        private func foreground(_ lit: Bool) -> Color {
            switch kind {
            case .primary: return Theme.onAccent
            case .secondary: return Theme.text
            case .quiet: return lit ? Theme.text : Theme.text2
            case .destructive: return Theme.red
            }
        }

        private func fill(_ lit: Bool) -> Color {
            switch kind {
            case .primary: return lit ? Theme.accentHover : Theme.accent
            case .secondary: return lit ? Theme.hover : Theme.control
            case .quiet: return lit ? Theme.fillHover : .clear
            case .destructive: return lit ? Theme.red.opacity(0.16) : .clear
            }
        }
    }
}
