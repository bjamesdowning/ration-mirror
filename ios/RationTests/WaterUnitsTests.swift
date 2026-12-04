import XCTest
@testable import Ration

/// Same cases as `app/lib/nutrition/__tests__/water-units.test.ts`.
final class WaterUnitsTests: XCTestCase {
    func testFollowsUnitDisplayMode() {
        XCTAssertEqual(WaterUnits.system(for: .metric), .metric)
        XCTAssertEqual(WaterUnits.system(for: .original), .metric)
        XCTAssertEqual(WaterUnits.system(for: .imperial), .us)
        XCTAssertEqual(WaterUnits.system(for: .cooking), .us)
    }

    func testConvertsToWholeMillilitres() {
        XCTAssertEqual(WaterUnits.ml(fromFluidOunces: 8), 237)
        XCTAssertEqual(WaterUnits.ml(fromFluidOunces: 16), 473)
        XCTAssertEqual(WaterUnits.ml(fromLitres: 0.5), 500)
        XCTAssertEqual(WaterUnits.ml(fromTyped: "8", system: .us), 237)
        XCTAssertEqual(WaterUnits.ml(fromTyped: "330", system: .metric), 330)
        XCTAssertNil(WaterUnits.ml(fromTyped: "0", system: .metric))
        XCTAssertNil(WaterUnits.ml(fromTyped: "5001", system: .metric))
        XCTAssertNil(WaterUnits.ml(fromTyped: "abc", system: .metric))
    }

    func testDefaultTapAndPresets() {
        XCTAssertEqual(WaterUnits.defaultTapMl(.metric), 250)
        XCTAssertEqual(WaterUnits.defaultTapMl(.us), 237)
        XCTAssertEqual(WaterUnits.presetsMl(.metric), [150, 250, 330, 500])
        XCTAssertEqual(WaterUnits.presetsMl(.us), [148, 237, 355, 473])
    }

    func testFormatsOneAmount() {
        XCTAssertEqual(WaterUnits.format(250, .metric), "250 ml")
        XCTAssertEqual(WaterUnits.format(1000, .metric), "1 L")
        XCTAssertEqual(WaterUnits.format(1250, .metric), "1.3 L")
        XCTAssertEqual(WaterUnits.format(237, .us), "8 fl oz")
        XCTAssertEqual(WaterUnits.format(2366, .us), "80 fl oz")
    }

    func testProgressNeverReadsANearMissAsMet() {
        XCTAssertEqual(WaterUnits.progress(totalMl: 1200, goalMl: 2500, .metric), "1.2 / 2.5 L")
        XCTAssertEqual(WaterUnits.progress(totalMl: 2490, goalMl: 2500, .metric), "2.4 / 2.5 L")
        XCTAssertEqual(WaterUnits.progress(totalMl: 2500, goalMl: 2500, .metric), "2.5 / 2.5 L")
        XCTAssertEqual(WaterUnits.progress(totalMl: 250, goalMl: 750, .metric), "250 / 750 ml")
        XCTAssertEqual(WaterUnits.progress(totalMl: 400, goalMl: nil, .metric), "400 ml")
        XCTAssertEqual(WaterUnits.progress(totalMl: 1183, goalMl: 1893, .us), "40 / 64 fl oz")
        XCTAssertEqual(WaterUnits.progress(totalMl: 1880, goalMl: 1893, .us), "63.5 / 64 fl oz")
    }

    func testOverGoalSpokenAndFraction() {
        XCTAssertEqual(WaterUnits.overGoal(totalMl: 2800, goalMl: 2500, .metric), "+300 ml")
        XCTAssertNil(WaterUnits.overGoal(totalMl: 2500, goalMl: 2500, .metric))
        XCTAssertNil(WaterUnits.overGoal(totalMl: 2800, goalMl: nil, .metric))
        XCTAssertEqual(
            WaterUnits.spoken(totalMl: 1200, goalMl: 2500, .metric),
            "Water, 1,200 of 2,500 millilitres"
        )
        XCTAssertEqual(WaterUnits.spoken(totalMl: 237, goalMl: nil, .us), "Water, 8 fluid ounces")
        XCTAssertEqual(WaterUnits.fraction(totalMl: 3000, goalMl: 2500), 1)
        XCTAssertEqual(WaterUnits.fraction(totalMl: 500, goalMl: nil), 0)
    }

    func testGoalUpsertEncodesWaterKeepSetAndClear() throws {
        func json(_ request: NutritionGoalUpsertRequest) throws -> [String: Any] {
            let data = try JSONEncoder().encode(request)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let keep = try json(NutritionGoalUpsertRequest(proteinG: 120, effectiveFrom: "2026-12-04"))
        XCTAssertNil(keep["waterMl"])
        XCTAssertNil(keep["fatG"])
        var set = NutritionGoalUpsertRequest(effectiveFrom: "2026-12-04")
        set.water = .set(2500)
        set.sendsBlankTargetsAsNull = true
        let setJSON = try json(set)
        XCTAssertEqual(setJSON["waterMl"] as? Int, 2500)
        XCTAssertTrue(setJSON["fatG"] is NSNull)
        var clear = NutritionGoalUpsertRequest(proteinG: 100, effectiveFrom: "2026-12-04")
        clear.water = .clear
        XCTAssertTrue(try json(clear)["waterMl"] is NSNull)
    }
}
