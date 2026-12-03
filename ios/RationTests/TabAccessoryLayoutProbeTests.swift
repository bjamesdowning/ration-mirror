import SwiftUI
import UIKit
import XCTest
@testable import Ration

/// The iOS 26 tab accessory clips to one bar. The dock is an overlay above that bar,
/// and the scroll view shrinks so Hub text does not sit underneath it.
@MainActor
final class TabAccessoryLayoutProbeTests: XCTestCase {
    func testDockClearsTabBarAndScrollEndsAboveDock() throws {
        let box = FrameBox()
        let host = UIHostingController(rootView: DockClearanceProbe(box: box))
        let window = try makeWindow(root: host)
        let controller = waitForTabBar(in: window)
        let deadline = Date().addingTimeInterval(1.2)
        while Date() < deadline { pump() }

        let scroll = try XCTUnwrap(box.frames["scroll"])
        let dock = try XCTUnwrap(box.frames["dock"])
        let tabBar = controller.tabBar.frame
        let report = """
        tabBar=\(tabBar)
        scroll=\(scroll)
        dock=\(dock)
        """
        XCTAssertLessThanOrEqual(dock.maxY, tabBar.minY + 1, report)
        XCTAssertGreaterThanOrEqual(scroll.maxY, tabBar.minY - 1, report)
        XCTAssertGreaterThan(scroll.maxY, dock.minY + 40, report)
        window.isHidden = true
    }

    func testFocusedComposerDoesNotJumpToTheStatusArea() throws {
        let box = FrameBox()
        let host = UIHostingController(rootView: FocusDockProbe(box: box))
        let window = try makeWindow(root: host)
        _ = waitForTabBar(in: window)
        let settle = Date().addingTimeInterval(1.0)
        while Date() < settle { pump() }

        let field = try XCTUnwrap(findTextField(in: window))
        XCTAssertTrue(field.becomeFirstResponder())
        let keyboardDeadline = Date().addingTimeInterval(3)
        var guide = CGRect.null
        while Date() < keyboardDeadline {
            pump()
            guide = window.keyboardLayoutGuide.layoutFrame
            if guide.height > 80 { break }
        }
        pump()
        let dock = try XCTUnwrap(box.frames["dock"])
        let report = "guide=\(guide) dock=\(dock) window=\(window.bounds)"
        XCTAssertGreaterThan(dock.minY, 160, report)
        if guide.height > 80 {
            XCTAssertLessThanOrEqual(dock.maxY, guide.minY + 16, report)
            XCTAssertGreaterThan(dock.maxY, guide.minY - 24, report)
        }
        window.isHidden = true
    }

    private func findTextField(in view: UIView) -> UITextField? {
        if let field = view as? UITextField { return field }
        for child in view.subviews {
            if let field = findTextField(in: child) { return field }
        }
        return nil
    }

    private func makeWindow(root: UIViewController) throws -> UIWindow {
        let frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let scene = try XCTUnwrap(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        )
        let window = UIWindow(windowScene: scene)
        window.frame = frame
        window.rootViewController = root
        window.makeKeyAndVisible()
        root.beginAppearanceTransition(true, animated: false)
        root.endAppearanceTransition()
        root.view.layoutIfNeeded()
        return window
    }

    private func waitForTabBar(in window: UIWindow) -> UITabBarController {
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            pump()
            if let controller = findTabBar(in: window.rootViewController) { return controller }
        }
        XCTFail("Tab bar did not install")
        return UITabBarController()
    }

    private func findTabBar(in viewController: UIViewController?) -> UITabBarController? {
        guard let viewController else { return nil }
        if let tab = viewController as? UITabBarController { return tab }
        for child in viewController.children {
            if let tab = findTabBar(in: child) { return tab }
        }
        return nil
    }

    private func pump() {
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
    }
}

/// Keeps the marker views and reads their window frames when the test asks.
/// A frame copied in `updateUIView` goes stale: SwiftUI does not call `updateUIView`
/// when only the layout moves (the safe area arriving, the measured tab-bar overlap),
/// so the copy could be from the first pass, before the dock settled.
@MainActor
private final class FrameBox {
    private var views: [String: WeakView] = [:]

    func track(_ name: String, _ view: UIView) {
        views[name] = WeakView(view: view)
    }

    var frames: [String: CGRect] {
        views.compactMapValues { entry in
            guard let view = entry.view, let window = view.window else { return nil }
            window.layoutIfNeeded()
            return view.convert(view.bounds, to: nil)
        }
    }

    private struct WeakView {
        weak var view: UIView?
    }
}

private struct FrameMarker: UIViewRepresentable {
    let name: String
    let box: FrameBox

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        box.track(name, view)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}
}

private struct FocusDockProbe: View {
    let box: FrameBox
    @State private var text = ""
    private let scroll = CopilotScrollContext()

    var body: some View {
        TabView {
            Text("Hub")
                .tabItem { Label("Hub", systemImage: "square.grid.2x2") }
        }
        .overlay(alignment: .bottom) {
            TextField("Ask Ration", text: $text)
                .frame(height: CopilotDockLayout.expandedInputBarHeight)
                .padding(.horizontal, 16)
                .background(FrameMarker(name: "dock", box: box))
                .padding(
                    .bottom,
                    CopilotDockLayout.dockOverlayPadding(
                        tabBarOverlap: CopilotDockLayout.tabBarOverlapFallback,
                        keyboardInset: scroll.keyboardInset
                    )
                )
        }
        .copilotKeyboardObserved(scroll)
    }
}

private struct DockClearanceProbe: View {
    let box: FrameBox
    @State private var overlap = CopilotDockLayout.tabBarOverlapFallback

    var body: some View {
        TabView {
            NavigationStack {
                GeometryReader { geometry in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Meals ready")
                            Text("Weeknight chili")
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, minHeight: geometry.size.height + 1, alignment: .top)
                    }
                    .background(FrameMarker(name: "scroll", box: box))
                    .contentMargins(
                        .bottom,
                        CopilotDockLayout.dockHeight(isExpanded: true, hasTabAction: true),
                        for: .scrollContent
                    )
                }
                .navigationTitle("Hub")
            }
            .tabItem { Label("Hub", systemImage: "square.grid.2x2") }
        }
        .overlay(alignment: .bottom) {
            VStack(spacing: CopilotDockLayout.dockRowSpacing) {
                Text("Scan")
                    .frame(width: CopilotDockLayout.fabSize, height: CopilotDockLayout.fabSize)
                Text("Ask Ration")
                    .frame(maxWidth: .infinity, minHeight: CopilotDockLayout.expandedInputBarHeight)
            }
            .padding(.bottom, CopilotDockLayout.dockBottomPadding)
            .background(FrameMarker(name: "dock", box: box))
            .padding(
                .bottom,
                CopilotDockLayout.dockOverlayPadding(tabBarOverlap: overlap, keyboardInset: 0)
            )
        }
        .background {
            TabBarOverlapReader { measured in
                if abs(overlap - measured) > 0.5 {
                    overlap = measured
                }
            }
        }
    }
}
