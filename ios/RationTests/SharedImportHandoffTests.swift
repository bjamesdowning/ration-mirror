import XCTest
@testable import Ration

final class SharedImportHandoffTests: XCTestCase {
    override func setUp() {
        super.setUp()
        SharedImportHandoff.clearForTesting()
    }

    override func tearDown() {
        SharedImportHandoff.clearForTesting()
        super.tearDown()
    }

    func testConsumeReturnsURLAndAutoStartThenClears() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://tiktok.com/@x/video/1",
            autoStart: true
        )
        let pending = SharedImportHandoff.consumePending()
        XCTAssertEqual(pending?.url, "https://tiktok.com/@x/video/1")
        XCTAssertEqual(pending?.autoStart, true)
        XCTAssertNil(SharedImportHandoff.consumePending())
    }

    func testConsumeDefaultsAutoStartFalseWhenUnset() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://example.com/recipe",
            autoStart: false
        )
        let pending = SharedImportHandoff.consumePending()
        XCTAssertEqual(pending?.autoStart, false)
    }

    /// Stale means older than the 24-hour share window, not the old 10-minute one.
    func testConsumeIgnoresStalePayload() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://example.com/old",
            autoStart: true,
            at: Date().timeIntervalSince1970 - (SharedImportHandoff.maxAgeSeconds + 60)
        )
        XCTAssertNil(SharedImportHandoff.consumePending())
    }

    func testConsumeReturnsUserTextThenClears() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://www.tiktok.com/@x/video/1",
            autoStart: true,
            userText: "Creamy pasta 200g spaghetti"
        )
        let pending = SharedImportHandoff.consumePending()
        XCTAssertEqual(pending?.userText, "Creamy pasta 200g spaghetti")
        XCTAssertNil(SharedImportHandoff.consumePending()?.userText)
    }

    func testConsumeOmitsEmptyUserText() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://example.com/recipe",
            autoStart: false,
            userText: nil
        )
        XCTAssertNil(SharedImportHandoff.consumePending()?.userText)
    }

    func testClearRemovesPendingWithoutConsume() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://example.com/pending",
            autoStart: true
        )
        SharedImportHandoff.clear()
        XCTAssertNil(SharedImportHandoff.consumePending())
    }

    func testConsumeKeepsAPayloadFromEarlierToday() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://example.com/recipe",
            autoStart: true,
            at: Date().timeIntervalSince1970 - (2 * 60 * 60)
        )
        XCTAssertEqual(
            SharedImportHandoff.consumePending()?.url,
            "https://example.com/recipe"
        )
    }

    func testConsumeDropsAPayloadAfterADay() {
        SharedImportHandoff.writePendingForTesting(
            url: "https://example.com/recipe",
            autoStart: true,
            at: Date().timeIntervalSince1970 - (25 * 60 * 60)
        )
        XCTAssertNil(SharedImportHandoff.consumePending())
    }
}
