import Foundation

/// Composer text after a Copilot send (#40).
///
/// The composer clears on the tap, before the network. If the send never reaches
/// the socket, the text goes back into the composer, but only when the composer
/// is still empty: a new draft typed while the send was in flight wins. If a send
/// that was not cleared on the tap (the AI consent path) is accepted, the composer
/// is cleared when it still holds that text.
enum CopilotComposerSendPolicy {
    static func draftAfterSend(accepted: Bool, currentDraft: String, sentText: String) -> String {
        let current = currentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if accepted {
            return current == sentText ? "" : currentDraft
        }
        return current.isEmpty ? sentText : currentDraft
    }
}
