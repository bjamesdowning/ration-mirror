import XCTest
@testable import Ration

final class CopilotMessageEntranceTests: XCTestCase {
    func testUserBubbleRisesUnlessReduceMotionIsOn() {
        XCTAssertEqual(CopilotMessageEntrance.riseOffset(reduceMotion: false), CopilotMessageEntrance.riseDistance)
        XCTAssertGreaterThan(CopilotMessageEntrance.riseDistance, 0)
        XCTAssertEqual(CopilotMessageEntrance.riseOffset(reduceMotion: true), 0)
    }

    func testAnimationKeyFollowsANewestUserBubble() {
        let user = CopilotMessage(id: "u1", role: "user", content: "What is Ration about?")
        XCTAssertEqual(CopilotMessageEntrance.animationKey(for: [user]), "u1")
    }

    func testAnimationKeyIsNilWhenTheNewestMessageIsAReply() {
        let user = CopilotMessage(id: "u1", role: "user", content: "Hi")
        let reply = CopilotMessage(id: "a1", role: "assistant", content: "Hello")
        XCTAssertNil(CopilotMessageEntrance.animationKey(for: [user, reply]))
        XCTAssertNil(CopilotMessageEntrance.animationKey(for: []))
    }
}
