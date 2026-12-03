import SwiftUI

/// Entrance for the user bubble after Send (#40): a short fade plus a small move
/// up, animated with `MotionPolicy.shortFade`. With Reduce Motion the move is
/// skipped. No shared-element flight from the composer.
enum CopilotMessageEntrance {
    /// Points the user bubble rises while it fades in.
    static let riseDistance: CGFloat = 8

    static func riseOffset(reduceMotion: Bool) -> CGFloat {
        reduceMotion ? 0 : riseDistance
    }

    static func transition(role: String, reduceMotion: Bool) -> AnyTransition {
        guard role == "user" else { return .identity }
        return .asymmetric(
            insertion: .opacity.combined(with: .offset(y: riseOffset(reduceMotion: reduceMotion))),
            removal: .opacity
        )
    }

    /// Changes when a user bubble becomes the newest message (a send) and when it
    /// stops being the newest (the reply starts, or a failed send is taken back).
    /// Loading a saved transcript that ends in a reply does not animate.
    static func animationKey(for messages: [CopilotMessage]) -> String? {
        guard let last = messages.last, last.role == "user" else { return nil }
        return last.id
    }
}
