import XCTest
@testable import Ration

/// #34: the Cargo nutrition editor edits the block its label names, on create and on edit.
final class CargoNutritionEditBasisTests: XCTestCase {
    /// USDA whole milk: per 100 g plus a household cup (244 g).
    private func usdaWholeMilkWithCup() -> NutritionSnapshot {
        NutritionSnapshot(
            source: "usda",
            confidence: 1,
            verified: true,
            per100g: NutrientValues(
                energyKcal: 61,
                proteinG: 3.2,
                fatG: 3.3,
                carbG: 4.8,
                fiberG: 0,
                sugarG: 5.1,
                satFatG: 1.9,
                sodiumMg: 43,
                saltG: 0.11
            ),
            perServing: NutrientValues(
                energyKcal: 148.84,
                proteinG: 7.808,
                fatG: 8.052,
                carbG: 11.712,
                fiberG: 0,
                sugarG: 12.444,
                satFatG: 4.636,
                sodiumMg: 104.92,
                saltG: 0.2684
            ),
            fdcId: 746782,
            description: "Milk, whole, 3.25% milkfat"
        )
    }

    /// An item with only a portion block (no per-100 g values), e.g. one counted unit.
    private func portionOnly() -> NutritionSnapshot {
        NutritionSnapshot(
            source: "ai_estimate",
            confidence: 0.6,
            verified: false,
            per100g: nil,
            perServing: NutrientValues(energyKcal: 72, proteinG: 6.3, fatG: 4.8, carbG: 0.4),
            fdcId: nil,
            description: "Egg"
        )
    }

    private func nutritionJSON(_ body: some Encodable) throws -> [String: Any] {
        let data = try JSON.encoder.encode(body)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        return try XCTUnwrap(object["nutrition"] as? [String: Any])
    }

    private func number(_ block: Any?, _ key: String) -> Double? {
        ((block as? [String: Any])?[key] as? NSNumber)?.doubleValue
    }

    // MARK: - Basis and label

    func testBlankItemEditsPer100g() {
        XCTAssertEqual(NutritionSnapshot.blankUserOverride().editBasis, .per100g)
        XCTAssertNil(NutritionSnapshot.blankUserOverride().perServing)
    }

    func testLabelNamesTheEditedBasis() {
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: "g"), "Per 100 g")
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: "kg"), "Per 100 g")
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: "unit"), "Per 100 g")
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: nil), "Per 100 g")
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: "l"), "Per 100 ml")
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: "ml"), "Per 100 ml")
        XCTAssertEqual(NutritionEditBasis.per100g.label(unit: "cup"), "Per 100 ml")
        XCTAssertEqual(NutritionEditBasis.portion.label(unit: "l"), "Per serving")
    }

    func testBasisFollowsTheDisplayedBlock() {
        XCTAssertEqual(usdaWholeMilkWithCup().editBasis, .per100g)
        XCTAssertEqual(portionOnly().editBasis, .portion)
        XCTAssertEqual(
            usdaWholeMilkWithCup().nutritionSectionTitle(unit: "l"),
            "Nutrition · Per 100 ml"
        )
        XCTAssertEqual(portionOnly().nutritionSectionTitle(unit: "unit"), "Nutrition · Per serving")
        XCTAssertEqual(NutritionSnapshot().nutritionSectionTitle(unit: "l"), "Nutrition")
    }

    // MARK: - Acceptance: 64 kcal on a 1 L whole milk item is 64 kcal per 100 g

    func testCreateSendsTypedValueAsPer100g() throws {
        let typed = NutritionSnapshot.blankUserOverride().applyingMacros(energyKcal: 64)
        let body = CreateCargoRequest(
            name: "whole milk",
            quantity: 1,
            unit: "l",
            domain: "food",
            nutrition: typed
        )
        let nutrition = try nutritionJSON(body)
        XCTAssertEqual(nutrition["source"] as? String, "user_override")
        XCTAssertEqual(number(nutrition["per100g"], "energyKcal"), 64)
        // No package-total block: the server can't divide 64 kcal by 1 L any more.
        XCTAssertTrue(nutrition["perServing"] is NSNull)
    }

    func testEditSendsTypedValueAsPer100g() throws {
        let edited = usdaWholeMilkWithCup().applyingMacros(energyKcal: 64)
        let body = UpdateCargoRequest(
            quantity: 1,
            unit: "l",
            nutrition: CargoNutritionPayload.forEdit(current: edited, nutritionEdited: true)
        )
        let nutrition = try nutritionJSON(body)
        XCTAssertEqual(number(nutrition["per100g"], "energyKcal"), 64)
    }

    func testCreateAndEditUseTheSameBasis() {
        let created = NutritionSnapshot.blankUserOverride().applyingMacros(
            energyKcal: 64, proteinG: 3.3, fatG: 3.6, carbG: 4.7
        )
        // Re-opening the saved item and typing again edits the same block.
        let reEdited = created.applyingMacros(energyKcal: 65)
        XCTAssertEqual(created.editBasis, .per100g)
        XCTAssertEqual(reEdited.editBasis, .per100g)
        XCTAssertEqual(reEdited.per100g?.energyKcal, 65)
        XCTAssertEqual(reEdited.per100g?.proteinG, 3.3)
        XCTAssertNil(reEdited.perServing)
    }

    // MARK: - Acceptance: a USDA item with a household cup keeps its per-100 g values

    func testEditingOneMacroKeepsTheOtherPer100gValues() throws {
        let edited = usdaWholeMilkWithCup().applyingMacros(energyKcal: 64)
        let per100g = try XCTUnwrap(edited.per100g)
        XCTAssertEqual(edited.source, "user_override")
        XCTAssertEqual(edited.verified, true)
        XCTAssertEqual(per100g.energyKcal, 64)
        XCTAssertEqual(per100g.proteinG, 3.2)
        XCTAssertEqual(per100g.fatG, 3.3)
        XCTAssertEqual(per100g.carbG, 4.8)
        XCTAssertEqual(per100g.sugarG, 5.1)
        XCTAssertEqual(per100g.sodiumMg, 43)
        XCTAssertEqual(edited.fdcId, 746782)
    }

    func testHouseholdCupKeepsItsGramsAndFollowsTheNewDensity() throws {
        let edited = usdaWholeMilkWithCup().applyingMacros(energyKcal: 64)
        let cup = try XCTUnwrap(edited.perServing)
        XCTAssertEqual(cup.energyKcal ?? 0, 64 * 2.44, accuracy: 0.001)
        XCTAssertEqual(cup.proteinG ?? 0, 7.808, accuracy: 0.001)
        XCTAssertEqual(
            CountUnitMass.storedGramsPerUnit(nutrition: edited) ?? 0,
            244,
            accuracy: 0.01
        )
    }

    func testDisagreeingPortionIsDroppedNotTrusted() {
        var milk = usdaWholeMilkWithCup()
        milk.perServing?.proteinG = 20 // implies a different weight than energy does
        let edited = milk.applyingMacros(energyKcal: 64)
        XCTAssertEqual(edited.per100g?.energyKcal, 64)
        XCTAssertNil(edited.perServing)
    }

    // MARK: - Portion-only items

    func testPortionOnlyItemStillEditsItsPortion() {
        let edited = portionOnly().applyingMacros(energyKcal: 80)
        XCTAssertNil(edited.per100g)
        XCTAssertEqual(edited.perServing?.energyKcal, 80)
        XCTAssertEqual(edited.perServing?.proteinG, 6.3)
    }

    func testAgreedPortionGrams() {
        let per100g = NutrientValues(energyKcal: 100, proteinG: 10, fatG: 0, carbG: 0)
        XCTAssertEqual(
            NutritionSnapshot.agreedPortionGrams(
                per100g: per100g,
                perServing: NutrientValues(energyKcal: 30, proteinG: 3, fatG: 0, carbG: 0)
            ) ?? 0,
            30,
            accuracy: 0.0001
        )
        XCTAssertNil(NutritionSnapshot.agreedPortionGrams(per100g: per100g, perServing: nil))
        // A positive portion beside a zero density is a contradiction, not a weight.
        XCTAssertNil(
            NutritionSnapshot.agreedPortionGrams(
                per100g: per100g,
                perServing: NutrientValues(energyKcal: 30, proteinG: 3, fatG: 2, carbG: 0)
            )
        )
    }
}
