import AppKit
import SwiftUI

public typealias LumexMenuEventCallback = @convention(c) (UnsafePointer<CChar>?) -> Void

@MainActor
final class MenuController: NSObject, NSPopoverDelegate {
    static let shared = MenuController()

    private let store = PanelStore()
    private var statusItem: NSStatusItem?
    private var popover: NSPopover?
    private var eventCallback: LumexMenuEventCallback?
    private var lastHeight: CGFloat = 240
    private var eventMonitor: Any?

    func initialize(iconPath: String, tooltip: String, callback: LumexMenuEventCallback?) -> Bool {
        destroy()
        eventCallback = callback
        store.onSendEvent = { [weak self] json in
            self?.emitRaw(json)
        }

        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        guard let button = item.button else { return false }
        if !iconPath.isEmpty, let image = NSImage(contentsOfFile: iconPath) {
            image.size = NSSize(width: 18, height: 18)
            button.image = image
        }
        button.toolTip = tooltip.isEmpty ? "Lumex" : tooltip
        button.target = self
        button.action = #selector(statusItemClicked(_:))
        button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        statusItem = item

        let pop = NSPopover()
        pop.behavior = .transient
        pop.animates = true
        pop.delegate = self
        pop.appearance = NSAppearance(named: .darkAqua)
        let host = NSHostingController(rootView: SharingPopoverView(
            store: store,
            onPreferredHeightChange: { [weak self] height in
                self?.updatePopoverHeight(height)
            }
        ))
        host.sizingOptions = []
        pop.contentViewController = host
        pop.contentSize = NSSize(width: SharingPopoverView.width, height: lastHeight)
        popover = pop
        return true
    }

    func setStateJSON(_ json: String) {
        store.applyStateJSON(json)
    }

    func resolveAction(requestId: String, resultJSON: String) {
        store.resolveAction(requestId: requestId, resultJSON: resultJSON)
    }

    func setTooltip(_ tooltip: String) {
        statusItem?.button?.toolTip = tooltip.isEmpty ? "Lumex" : tooltip
    }

    func openPopover() {
        guard let popover, let button = statusItem?.button else { return }
        if popover.isShown { return }
        let measured = NSHostingView(rootView: SharingPopoverView(store: store)).fittingSize
        let initial = min(max(ceil(measured.height), SharingPopoverView.minHeight), SharingPopoverView.maxHeight)
        lastHeight = initial
        popover.contentSize = NSSize(width: SharingPopoverView.width, height: initial)
        popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        popover.contentViewController?.view.window?.makeKey()
    }

    func closePopover() {
        if let popover, popover.isShown {
            popover.performClose(nil)
        }
    }

    var isOpen: Bool {
        popover?.isShown ?? false
    }

    func destroy() {
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
            eventMonitor = nil
        }
        closePopover()
        popover?.delegate = nil
        popover = nil
        if let item = statusItem {
            NSStatusBar.system.removeStatusItem(item)
            statusItem = nil
        }
        store.onSendEvent = nil
        eventCallback = nil
    }

    @objc private func statusItemClicked(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else {
            togglePopover()
            return
        }
        let isRightClick = event.type == .rightMouseUp
            || (event.type == .leftMouseUp && event.modifierFlags.contains(.control))
        if isRightClick {
            closePopover()
            emitSimple(type: "right-click")
            return
        }
        togglePopover()
    }

    private func togglePopover() {
        if isOpen {
            closePopover()
        } else {
            openPopover()
        }
    }

    private func updatePopoverHeight(_ height: CGFloat) {
        guard let popover else { return }
        let clamped = min(max(ceil(height), SharingPopoverView.minHeight), SharingPopoverView.maxHeight)
        guard abs(clamped - lastHeight) >= 1 else { return }
        lastHeight = clamped
        let target = NSSize(width: SharingPopoverView.width, height: clamped)
        guard popover.isShown else {
            popover.contentSize = target
            return
        }
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            popover.contentSize = target
        } else {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.22
                ctx.timingFunction = CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
                ctx.allowsImplicitAnimation = true
                popover.contentSize = target
            }
        }
    }

    func popoverDidShow(_ notification: Notification) {
        emitSimple(type: "opened")
    }

    func popoverDidClose(_ notification: Notification) {
        store.resetOnClose()
        emitSimple(type: "closed")
    }

    private func emitSimple(type: String) {
        emitRaw("{\"type\":\"\(type)\"}")
    }

    private func emitRaw(_ json: String) {
        guard let cb = eventCallback else { return }
        json.withCString { ptr in
            cb(ptr)
        }
    }
}

// MARK: - C ABI entry points called from bridge.c

private func runOnMainSync<T: Sendable>(_ work: @MainActor () -> T) -> T {
    if Thread.isMainThread {
        return MainActor.assumeIsolated(work)
    }
    return DispatchQueue.main.sync {
        MainActor.assumeIsolated(work)
    }
}

private func runOnMain(_ work: @escaping @MainActor () -> Void) {
    if Thread.isMainThread {
        MainActor.assumeIsolated(work)
    } else {
        DispatchQueue.main.async {
            MainActor.assumeIsolated(work)
        }
    }
}

@_cdecl("lumex_menu_init")
public func lumex_menu_init(
    _ iconPath: UnsafePointer<CChar>?,
    _ tooltip: UnsafePointer<CChar>?,
    _ callback: LumexMenuEventCallback?
) -> Bool {
    let icon = iconPath.map { String(cString: $0) } ?? ""
    let tip = tooltip.map { String(cString: $0) } ?? "Lumex"
    return runOnMainSync {
        MenuController.shared.initialize(iconPath: icon, tooltip: tip, callback: callback)
    }
}

@_cdecl("lumex_menu_set_state")
public func lumex_menu_set_state(_ stateJson: UnsafePointer<CChar>?) {
    guard let stateJson else { return }
    let json = String(cString: stateJson)
    runOnMain {
        MenuController.shared.setStateJSON(json)
    }
}

@_cdecl("lumex_menu_resolve_action")
public func lumex_menu_resolve_action(
    _ requestId: UnsafePointer<CChar>?,
    _ resultJson: UnsafePointer<CChar>?
) {
    guard let requestId, let resultJson else { return }
    let reqId = String(cString: requestId)
    let json = String(cString: resultJson)
    runOnMain {
        MenuController.shared.resolveAction(requestId: reqId, resultJSON: json)
    }
}

@_cdecl("lumex_menu_set_tooltip")
public func lumex_menu_set_tooltip(_ tooltip: UnsafePointer<CChar>?) {
    let tip = tooltip.map { String(cString: $0) } ?? "Lumex"
    runOnMain {
        MenuController.shared.setTooltip(tip)
    }
}

@_cdecl("lumex_menu_open")
public func lumex_menu_open() {
    runOnMain {
        MenuController.shared.openPopover()
    }
}

@_cdecl("lumex_menu_close")
public func lumex_menu_close() {
    runOnMain {
        MenuController.shared.closePopover()
    }
}

@_cdecl("lumex_menu_is_open")
public func lumex_menu_is_open() -> Bool {
    runOnMainSync {
        MenuController.shared.isOpen
    }
}

@_cdecl("lumex_menu_destroy")
public func lumex_menu_destroy() {
    runOnMainSync {
        MenuController.shared.destroy()
    }
}
