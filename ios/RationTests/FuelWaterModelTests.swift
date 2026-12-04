import XCTest
@testable import Ration

/// Water bar state, tap memory, and goal field (#43, nutrition-water).
final class FuelWaterModelTests: XCTestCase {
    func testBarTextAndFraction() {
        let model = FuelWaterModel(totalMl: 1_250, goalMl: 2_500, count: 5, system: .metric)
        XCTAssertTrue(model.hasGoal)
        XCTAssertEqual(model.fraction, 0.5, accuracy: 0.0001)
        XCTAssertEqual(model.valueText, "1.2 / 2.5 L")
        XCTAssertNil(model.overGoalText)
        XCTAssertEqual(model.accessibilityLabel, "Water, 1,250 of 2,500 millilitres")
    }

    func testNoGoalDrawsOutlineAndZeroGoalIsNoGoal() {
        let model = FuelWaterModel(totalMl: 500, goalMl: 0, count: 2, system: .metric)
        XCTAssertFalse(model.hasGoal)
        XCTAssertEqual(model.fraction, 0)
        XCTAssertEqual(model.valueText, "500 ml")
    }

    func testOverGoalCaptionAndCappedFill() {
        let model = FuelWaterModel(totalMl: 2_800, goalMl: 2_500, count: 9, system: .metric)
        XCTAssertEqual(model.fraction, 1)
        XCTAssertEqual(model.overGoalText, "+300 ml")
    }

    func testRefusalMirrorsServerLimits() {
        let model = FuelWaterModel(totalMl: 9_800, goalMl: nil, count: 30, system: .metric)
        XCTAssertNil(model.refusal(adding: 200))
        XCTAssertNotNil(model.refusal(adding: 201))
        XCTAssertNotNil(FuelWaterModel(totalMl: 0, goalMl: nil, count: 0, system: .metric).refusal(adding: 5_001))
        XCTAssertNotNil(FuelWaterModel(totalMl: 0, goalMl: nil, count: 0, system: .metric).refusal(adding: 0))
    }

    func testHapticOnlyWhenCrossingGoal() {
        XCTAssertTrue(FuelWaterModel.crossesGoal(from: 2_400, to: 2_500, goal: 2_500))
        XCTAssertFalse(FuelWaterModel.crossesGoal(from: 2_500, to: 2_750, goal: 2_500))
        XCTAssertFalse(FuelWaterModel.crossesGoal(from: 0, to: 250, goal: nil))
        // Undo back under the goal is not a crossing.
        XCTAssertFalse(FuelWaterModel.crossesGoal(from: 2_600, to: 2_350, goal: 2_500))
    }

    func testTapMemoryDefaultsAndRemembersPerPerson() {
        let defaults = UserDefaults(suiteName: "FuelWaterModelTests")!
        defaults.removePersistentDomain(forName: "FuelWaterModelTests")
        XCTAssertEqual(FuelWaterTapMemory.amount(userId: "a", system: .metric, defaults: defaults), 250)
        XCTAssertEqual(FuelWaterTapMemory.amount(userId: "a", system: .us, defaults: defaults), 237)
        FuelWaterTapMemory.remember(330, userId: "a", defaults: defaults)
        XCTAssertEqual(FuelWaterTapMemory.amount(userId: "a", system: .metric, defaults: defaults), 330)
        XCTAssertEqual(FuelWaterTapMemory.amount(userId: "b", system: .metric, defaults: defaults), 250)
        FuelWaterTapMemory.remember(9_000, userId: "a", defaults: defaults)
        XCTAssertEqual(FuelWaterTapMemory.amount(userId: "a", system: .metric, defaults: defaults), 330)
    }

    func testGoalFieldRoundTrip() {
        XCTAssertEqual(FuelWaterGoalField.text(goalMl: 2_000, system: .metric), "2000")
        XCTAssertEqual(FuelWaterGoalField.text(goalMl: 1_893, system: .us), "64")
        XCTAssertEqual(FuelWaterGoalField.text(goalMl: nil, system: .metric), "")
        XCTAssertEqual(FuelWaterGoalField.parse("64", system: .us), .ml(1_893))
        XCTAssertEqual(FuelWaterGoalField.parse("2500", system: .metric), .ml(2_500))
        XCTAssertEqual(FuelWaterGoalField.parse("  ", system: .metric), .blank)
        XCTAssertEqual(FuelWaterGoalField.parse("10001", system: .metric), .invalid)
        XCTAssertEqual(FuelWaterGoalField.parse("0", system: .metric), .invalid)
        XCTAssertEqual(FuelWaterGoalField.parse("abc", system: .metric), .invalid)
    }
}
