import XCTest
@testable import Ration

final class CopilotComposerSendPolicyTests: XCTestCase {
    func testUnsentMessageGoesBackIntoAnEmptyComposer() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: false, currentDraft: "", sentText: "Plan dinner"),
            "Plan dinner"
        )
    }

    func testUnsentMessageTreatsWhitespaceAsEmpty() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: false, currentDraft: "  \n", sentText: "Plan dinner"),
            "Plan dinner"
        )
    }

    func testUnsentMessageNeverOverwritesANewDraft() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: false, currentDraft: "Add milk", sentText: "Plan dinner"),
            "Add milk"
        )
    }

    func testUnsentMessageKeepsTheDraftThatWasNeverCleared() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: false, currentDraft: "Plan dinner", sentText: "Plan dinner"),
            "Plan dinner"
        )
    }

    func testAcceptedSendLeavesAClearedComposerEmpty() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: true, currentDraft: "", sentText: "Plan dinner"),
            ""
        )
    }

    func testAcceptedSendClearsTheSentTextLeftByTheConsentPath() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: true, currentDraft: "Plan dinner\n", sentText: "Plan dinner"),
            ""
        )
    }

    func testAcceptedSendKeepsANewDraft() {
        XCTAssertEqual(
            CopilotComposerSendPolicy.draftAfterSend(accepted: true, currentDraft: "Add milk", sentText: "Plan dinner"),
            "Add milk"
        )
    }
}
