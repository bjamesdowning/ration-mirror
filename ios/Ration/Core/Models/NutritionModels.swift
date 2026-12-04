import Foundation

// MARK: - Nutrition Goals
// `GET/POST/PATCH/DELETE /api/mobile/v1/nutrition/goals`

struct NutritionGoal: Codable, Sendable, Identifiable, Equatable {
    let id: String
    let dailyEnergyKcal: Double?
    let proteinG: Double?
    let carbsG: Double?
    let fatG: Double?
    let fiberG: Double?
    let effectiveFrom: String
    let effectiveTo: String?
    let consentAt: Date?
    let createdAt: Date
    /// Water goal in ml (nutrition-water). Omitted by the server when unset.
    var waterMl: Double? = nil

    /// True when at least one nutrient target is set (mirrors server `countSetGoalNutrients`).
    var hasAnyTarget: Bool {
        dailyEnergyKcal != nil || proteinG != nil || carbsG != nil || fatG != nil || fiberG != nil
    }
}

/// What a goal save does to the water goal.
enum WaterGoalChange: Equatable, Sendable {
    /// Leave `waterMl` out: the server keeps the current water goal.
    case keep
    case set(Int)
    /// Send `waterMl: null`.
    case clear
}

struct NutritionGoalResponse: Codable, Sendable {
    let goal: NutritionGoal?
    let operationId: String?
    let replayed: Bool?
}

struct NutritionGoalClearResponse: Codable, Sendable {
    let cleared: Bool
    let goal: NutritionGoal?
    let operationId: String?
    let replayed: Bool?

    init(cleared: Bool, goal: NutritionGoal?, operationId: String? = nil, replayed: Bool? = nil) {
        self.cleared = cleared
        self.goal = goal
        self.operationId = operationId
        self.replayed = replayed
    }
}

struct NutritionGoalUpsertRequest: Encodable, Sendable {
    var dailyEnergyKcal: Double?
    var proteinG: Double?
    var carbsG: Double?
    var fatG: Double?
    var fiberG: Double?
    let effectiveFrom: String
    let operationKey: String = UUID().uuidString
    /// nutrition-water only. `.keep` sends nothing, as before.
    var water: WaterGoalChange = .keep
    /// The whole form is being saved: a blank target is sent as `null` so the
    /// server clears it instead of carrying it forward. Used with water.
    var sendsBlankTargetsAsNull = false

    private enum CodingKeys: String, CodingKey {
        case dailyEnergyKcal, proteinG, carbsG, fatG, fiberG, effectiveFrom, operationKey, waterMl
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        for (key, value) in [
            (CodingKeys.dailyEnergyKcal, dailyEnergyKcal),
            (.proteinG, proteinG),
            (.carbsG, carbsG),
            (.fatG, fatG),
            (.fiberG, fiberG),
        ] {
            if let value {
                try container.encode(value, forKey: key)
            } else if sendsBlankTargetsAsNull {
                try container.encodeNil(forKey: key)
            }
        }
        try container.encode(effectiveFrom, forKey: .effectiveFrom)
        try container.encode(operationKey, forKey: .operationKey)
        switch water {
        case .keep:
            break
        case .set(let ml):
            try container.encode(ml, forKey: .waterMl)
        case .clear:
            try container.encodeNil(forKey: .waterMl)
        }
    }
}

enum NutritionConsentPurpose: String, Codable, CaseIterable, Sendable {
    case goals
    case intake
    case agentProcessing = "agent_processing"
}

enum NutritionConsentState: String, Codable, Sendable {
    case active
    case notGranted = "not_granted"
    case withdrawn
    case reconsentRequired = "reconsent_required"
}

struct NutritionConsentStatement: Codable, Sendable, Equatable {
    let purpose: NutritionConsentPurpose
    let policyVersion: String
    let statementVersion: String
    let text: String
    let sha256: String
    let privacyNoticeVersion: String
}

struct NutritionConsentStatus: Codable, Sendable, Identifiable, Equatable {
    var id: NutritionConsentPurpose { purpose }
    let purpose: NutritionConsentPurpose
    let state: NutritionConsentState
    let consentId: String?
    let grantedAt: Date?
    let withdrawnAt: Date?
    let statement: NutritionConsentStatement
}

struct NutritionPrivacyResponse: Codable, Sendable {
    let ok: Bool?
    let consents: [NutritionConsentStatus]
}

// MARK: - Feature enablement (AI Features + Macro Tracking)

struct FeatureEnablementStatusResponse: Codable, Sendable {
    let ok: Bool?
    let aiFeatures: Bool
    let macroTracking: Bool
    let autoDeductConsent: Bool
    let aiConsentAt: String?
    let consents: [NutritionConsentStatus]
}

struct FeatureEnablementSetRequest: Encodable, Sendable {
    let action = "set"
    let aiFeatures: Bool
    let macroTracking: Bool
    let requestId: String

    init(aiFeatures: Bool, macroTracking: Bool, requestId: String = UUID().uuidString) {
        self.aiFeatures = aiFeatures
        self.macroTracking = macroTracking
        self.requestId = requestId
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(action, forKey: .action)
        try container.encode(aiFeatures, forKey: .aiFeatures)
        try container.encode(macroTracking, forKey: .macroTracking)
        try container.encode(requestId, forKey: .requestId)
        if aiFeatures || macroTracking {
            try container.encode(true, forKey: .affirmed)
        }
    }

    enum CodingKeys: String, CodingKey {
        case action, aiFeatures, macroTracking, affirmed, requestId
    }
}

struct FeatureEnablementEnableRequest: Encodable, Sendable {
    let action = "enable"
    let feature: String
    let affirmed = true
    let requestId: String
}

struct FeatureEnablementEraseRequest: Encodable, Sendable {
    let action = "erase"
    let dataset: String
    let requestId: String
}

struct NutritionConsentGrantRequest: Encodable, Sendable {
    let action = "grant"
    let purpose: NutritionConsentPurpose
    let policyVersion: String
    let statementVersion: String
    let statementSha256: String
    let affirmed = true
    let requestId: String
}

struct NutritionConsentWithdrawRequest: Encodable, Sendable {
    let action = "withdraw"
    let purpose: NutritionConsentPurpose
    let requestId: String
}

// MARK: - Nutrition Summary
// `GET /api/mobile/v1/nutrition/summary?from=&to=`

struct NutritionDayTotals: Codable, Sendable, Identifiable, Equatable {
    var id: String { date }
    let date: String
    let energyKcal: Double
    let proteinG: Double
    let carbsG: Double
    let fatG: Double
    /// Known fiber from intake nutrientsJson rollup; omitted when unknown.
    var fiberG: Double? = nil
    let coverageAvg: Double
    let entryCount: Int

    /// Zero-valued placeholder for days with no logged intake (sparse-fill charts).
    static func empty(date: String) -> NutritionDayTotals {
        NutritionDayTotals(
            date: date,
            energyKcal: 0,
            proteinG: 0,
            carbsG: 0,
            fatG: 0,
            fiberG: nil,
            coverageAvg: 0,
            entryCount: 0
        )
    }

    init(
        date: String,
        energyKcal: Double,
        proteinG: Double,
        carbsG: Double,
        fatG: Double,
        fiberG: Double? = nil,
        coverageAvg: Double,
        entryCount: Int
    ) {
        self.date = date
        self.energyKcal = energyKcal
        self.proteinG = proteinG
        self.carbsG = carbsG
        self.fatG = fatG
        self.fiberG = fiberG
        self.coverageAvg = coverageAvg
        self.entryCount = entryCount
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        date = try c.decode(String.self, forKey: .date)
        energyKcal = try c.decodeTolerantDouble(forKey: .energyKcal)
        proteinG = try c.decodeTolerantDouble(forKey: .proteinG)
        carbsG = try c.decodeTolerantDouble(forKey: .carbsG)
        fatG = try c.decodeTolerantDouble(forKey: .fatG)
        fiberG = try c.decodeTolerantOptionalDouble(forKey: .fiberG)
        coverageAvg = try c.decodeTolerantDouble(forKey: .coverageAvg)
        entryCount = try c.decodeTolerantInt(forKey: .entryCount)
    }

    private enum CodingKeys: String, CodingKey {
        case date, energyKcal, proteinG, carbsG, fatG, fiberG, coverageAvg, entryCount
    }
}

struct NutritionSummary: Codable, Sendable, Equatable {
    struct Totals: Codable, Sendable, Equatable {
        let energyKcal: Double
        let proteinG: Double
        let carbsG: Double
        let fatG: Double
        var fiberG: Double? = nil

        init(
            energyKcal: Double,
            proteinG: Double,
            carbsG: Double,
            fatG: Double,
            fiberG: Double? = nil
        ) {
            self.energyKcal = energyKcal
            self.proteinG = proteinG
            self.carbsG = carbsG
            self.fatG = fatG
            self.fiberG = fiberG
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            energyKcal = try c.decodeTolerantDouble(forKey: .energyKcal)
            proteinG = try c.decodeTolerantDouble(forKey: .proteinG)
            carbsG = try c.decodeTolerantDouble(forKey: .carbsG)
            fatG = try c.decodeTolerantDouble(forKey: .fatG)
            fiberG = try c.decodeTolerantOptionalDouble(forKey: .fiberG)
        }

        private enum CodingKeys: String, CodingKey {
            case energyKcal, proteinG, carbsG, fatG, fiberG
        }
    }

    /// Active goal snapshot as of the summary range.
    struct Goal: Codable, Sendable, Equatable {
        let dailyEnergyKcal: Double?
        let proteinG: Double?
        let carbsG: Double?
        let fatG: Double?
        let fiberG: Double?
        let effectiveFrom: String
        let effectiveTo: String?

        /// True when at least one Manifest-relevant target is set.
        var hasAnyManifestTarget: Bool {
            dailyEnergyKcal != nil || proteinG != nil || carbsG != nil || fatG != nil
                || fiberG != nil
        }
    }

    let from: String
    let to: String
    let totals: Totals
    let days: [NutritionDayTotals]
    let goal: Goal?
}

struct MacrosHistoryNote: Codable, Sendable, Identifiable, Equatable {
    let id: String
    let date: String
    let mealName: String?
    let notes: String
    let energyKcal: Double
    let proteinG: Double
    let carbsG: Double
    let fatG: Double
}

struct MacrosHistoryResponse: Codable, Sendable, Equatable {
    let current: NutritionSummary
    let previous: NutritionSummary
    let notes: [MacrosHistoryNote]
}

// MARK: - Cargo / Meal nutrition snapshots
// Nutrition JSON on cargo/meal detail.

struct NutrientValues: Codable, Sendable, Equatable, Hashable {
    var energyKcal: Double?
    var proteinG: Double?
    var fatG: Double?
    /// Wire key is `carbG` (singular) to match server snapshots.
    var carbG: Double?
    var fiberG: Double?
    var sugarG: Double?
    var satFatG: Double?
    var sodiumMg: Double?
    var saltG: Double?

    var hasAnyMacro: Bool {
        energyKcal != nil || proteinG != nil || fatG != nil || carbG != nil
    }

    /// Per-100 g values scaled to a portion of `grams` (web `scaleNutrientsPer100g`).
    func scaledToPortion(grams: Double) -> NutrientValues {
        let factor = grams / 100
        return NutrientValues(
            energyKcal: energyKcal.map { $0 * factor },
            proteinG: proteinG.map { $0 * factor },
            fatG: fatG.map { $0 * factor },
            carbG: carbG.map { $0 * factor },
            fiberG: fiberG.map { $0 * factor },
            sugarG: sugarG.map { $0 * factor },
            satFatG: satFatG.map { $0 * factor },
            sodiumMg: sodiumMg.map { $0 * factor },
            saltG: saltG.map { $0 * factor }
        )
    }

    init(
        energyKcal: Double? = nil,
        proteinG: Double? = nil,
        fatG: Double? = nil,
        carbG: Double? = nil,
        fiberG: Double? = nil,
        sugarG: Double? = nil,
        satFatG: Double? = nil,
        sodiumMg: Double? = nil,
        saltG: Double? = nil
    ) {
        self.energyKcal = energyKcal
        self.proteinG = proteinG
        self.fatG = fatG
        self.carbG = carbG
        self.fiberG = fiberG
        self.sugarG = sugarG
        self.satFatG = satFatG
        self.sodiumMg = sodiumMg
        self.saltG = saltG
    }

    /// Zeroed macros + null micros — matches server `emptyNutrients` / cargo override Zod.
    static func empty() -> NutrientValues {
        NutrientValues(
            energyKcal: 0,
            proteinG: 0,
            fatG: 0,
            carbG: 0,
            fiberG: nil,
            sugarG: nil,
            satFatG: nil,
            sodiumMg: nil,
            saltG: nil
        )
    }

    /// Cargo override Zod requires all macro numbers and explicit null micros.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        energyKcal = try c.decodeTolerantOptionalDouble(forKey: .energyKcal)
        proteinG = try c.decodeTolerantOptionalDouble(forKey: .proteinG)
        fatG = try c.decodeTolerantOptionalDouble(forKey: .fatG)
        carbG = try c.decodeTolerantOptionalDouble(forKey: .carbG)
        fiberG = try c.decodeTolerantOptionalDouble(forKey: .fiberG)
        sugarG = try c.decodeTolerantOptionalDouble(forKey: .sugarG)
        satFatG = try c.decodeTolerantOptionalDouble(forKey: .satFatG)
        sodiumMg = try c.decodeTolerantOptionalDouble(forKey: .sodiumMg)
        saltG = try c.decodeTolerantOptionalDouble(forKey: .saltG)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(energyKcal ?? 0, forKey: .energyKcal)
        try c.encode(proteinG ?? 0, forKey: .proteinG)
        try c.encode(fatG ?? 0, forKey: .fatG)
        try c.encode(carbG ?? 0, forKey: .carbG)
        if let fiberG {
            try c.encode(fiberG, forKey: .fiberG)
        } else {
            try c.encodeNil(forKey: .fiberG)
        }
        if let sugarG {
            try c.encode(sugarG, forKey: .sugarG)
        } else {
            try c.encodeNil(forKey: .sugarG)
        }
        if let satFatG {
            try c.encode(satFatG, forKey: .satFatG)
        } else {
            try c.encodeNil(forKey: .satFatG)
        }
        if let sodiumMg {
            try c.encode(sodiumMg, forKey: .sodiumMg)
        } else {
            try c.encodeNil(forKey: .sodiumMg)
        }
        if let saltG {
            try c.encode(saltG, forKey: .saltG)
        } else {
            try c.encodeNil(forKey: .saltG)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case energyKcal, proteinG, fatG, carbG, fiberG, sugarG, satFatG, sodiumMg, saltG
    }
}

/// Which block the Cargo nutrition editor edits (#34). Create and edit use the same rule.
enum NutritionEditBasis: Equatable, Sendable {
    /// `per100g`: label values per 100 g, or per 100 ml for volume stock.
    case per100g
    /// `perServing` only: the item has a portion and no per-100 g values.
    case portion

    /// Block label for the editor and Cargo detail. Volume units read "Per 100 ml";
    /// the values are still stored as `per100g` (the server converts volume at density).
    func label(unit: String?) -> String {
        switch self {
        case .per100g:
            if let unit, RationUnits.group(for: unit.lowercased()) == .volume { return "Per 100 ml" }
            return "Per 100 g"
        case .portion:
            return "Per serving"
        }
    }
}

/// Cargo item nutrition JSON (`cargo.nutrition`).
struct NutritionSnapshot: Codable, Sendable, Equatable, Hashable {
    var source: String?
    var confidence: Double?
    var verified: Bool?
    var per100g: NutrientValues?
    var perServing: NutrientValues?
    var fdcId: Int?
    var description: String?

    init(
        source: String? = nil,
        confidence: Double? = nil,
        verified: Bool? = nil,
        per100g: NutrientValues? = nil,
        perServing: NutrientValues? = nil,
        fdcId: Int? = nil,
        description: String? = nil
    ) {
        self.source = source
        self.confidence = confidence
        self.verified = verified
        self.per100g = per100g
        self.perServing = perServing
        self.fdcId = fdcId
        self.description = description
    }

    /// Cargo display basis: density first, then household serving — never package.
    var basisLabel: String? {
        if let per100g, per100g.hasAnyMacro { return "Per 100 g" }
        if let perServing, perServing.hasAnyMacro { return "Per serving" }
        return nil
    }

    var nutritionSectionTitle: String {
        if let basisLabel { return "Nutrition · \(basisLabel)" }
        return "Nutrition"
    }

    /// Section title that names the basis for this item's unit ("Per 100 ml" for volume stock).
    func nutritionSectionTitle(unit: String?) -> String {
        guard basisLabel != nil else { return "Nutrition" }
        return "Nutrition · \(editBasis.label(unit: unit))"
    }

    var displayNutrients: NutrientValues? {
        if let per100g, per100g.hasAnyMacro { return per100g }
        if let perServing, perServing.hasAnyMacro { return perServing }
        return per100g ?? perServing
    }

    /// The block the Cargo nutrition editor shows and edits. Matches `displayNutrients`:
    /// per-100 g whenever the item has per-100 g values or nothing yet; the portion block
    /// only when the item has a portion and no per-100 g values.
    var editBasis: NutritionEditBasis {
        if let per100g, per100g.hasAnyMacro { return .per100g }
        if let perServing, perServing.hasAnyMacro { return .portion }
        return .per100g
    }

    var provenanceLabel: String {
        switch source {
        case "usda": return "USDA"
        case "ai_estimate": return "AI Estimate"
        case "user_override": return "Override"
        default: return displayNutrients == nil ? "Blank" : "Nutrition"
        }
    }

    /// Empty override shell used when the user starts typing macros from a blank state.
    /// A blank item is edited per 100 g (or 100 ml), the same basis as an item with
    /// USDA or label values (#34).
    static func blankUserOverride() -> NutritionSnapshot {
        NutritionSnapshot(
            source: "user_override",
            confidence: 1,
            verified: true,
            per100g: .empty(),
            perServing: nil,
            fdcId: nil,
            description: nil
        )
    }

    /// Apply editable macros; always marks provenance as user_override + verified (web parity).
    ///
    /// Edits apply to `editBasis`, the block the editor shows:
    /// - `.per100g`: the typed values are per-100 g values. `per100g` is kept and patched,
    ///   untouched fields keep their per-100 g values, and a household portion (`perServing`
    ///   whose macros agree on one gram weight) keeps its grams and follows the new density.
    ///   A portion that doesn't agree is dropped; the server rebuilds package totals.
    /// - `.portion`: the item has no per-100 g values, so the portion block is edited as before.
    ///
    /// Mirrors web `applyUserOverrideToSnapshot` (`app/lib/nutrition/panel-helpers.ts`).
    func applyingMacros(
        energyKcal: Double? = nil,
        proteinG: Double? = nil,
        fatG: Double? = nil,
        carbG: Double? = nil
    ) -> NutritionSnapshot {
        func patched(_ block: NutrientValues) -> NutrientValues {
            var next = block
            if let energyKcal { next.energyKcal = energyKcal }
            if let proteinG { next.proteinG = proteinG }
            if let fatG { next.fatG = fatG }
            if let carbG { next.carbG = carbG }
            return next
        }

        switch editBasis {
        case .per100g:
            let density = patched(per100g ?? .empty())
            let portionGrams = Self.agreedPortionGrams(per100g: per100g, perServing: perServing)
            return NutritionSnapshot(
                source: "user_override",
                confidence: 1,
                verified: true,
                per100g: density,
                perServing: portionGrams.map { density.scaledToPortion(grams: $0) },
                fdcId: fdcId,
                description: description
            )
        case .portion:
            return NutritionSnapshot(
                source: "user_override",
                confidence: 1,
                verified: true,
                per100g: nil,
                perServing: patched(perServing ?? .empty()),
                fdcId: fdcId,
                description: description
            )
        }
    }

    /// Grams of the household portion when every core macro present on both blocks implies
    /// the same weight (web `agreedGramsPerCountUnit`). Nil when there is no portion, the
    /// blocks disagree, or a positive portion sits beside a zero density.
    static func agreedPortionGrams(per100g: NutrientValues?, perServing: NutrientValues?) -> Double? {
        guard let per100g, let perServing else { return nil }
        let pairs: [(Double?, Double?)] = [
            (per100g.energyKcal, perServing.energyKcal),
            (per100g.proteinG, perServing.proteinG),
            (per100g.carbG, perServing.carbG),
            (per100g.fatG, perServing.fatG),
        ]
        var grams: Double?
        for (density, portion) in pairs {
            guard let density, let portion, density.isFinite, portion.isFinite else { continue }
            if density == 0, portion == 0 { continue }
            guard density > 0, portion > 0 else { return nil }
            let implied = (portion / density) * 100
            guard implied.isFinite, implied > 0 else { return nil }
            guard let reference = grams else {
                grams = implied
                continue
            }
            let tolerance = max(0.5, abs(reference) * 0.01)
            if abs(reference - implied) > tolerance { return nil }
        }
        return grams
    }
    /// Encode nulls for cleared density fields so cargo override Zod accepts the payload.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        source = try c.decodeIfPresent(String.self, forKey: .source)
        confidence = try c.decodeTolerantOptionalDouble(forKey: .confidence)
        if let flag = try? c.decode(Bool.self, forKey: .verified) {
            verified = flag
        } else if let n = try? c.decode(Int.self, forKey: .verified) {
            verified = n != 0
        } else {
            verified = nil
        }
        per100g = try c.decodeIfPresent(NutrientValues.self, forKey: .per100g)
        perServing = try c.decodeIfPresent(NutrientValues.self, forKey: .perServing)
        fdcId = try? c.decodeTolerantOptionalInt(forKey: .fdcId)
        description = try c.decodeIfPresent(String.self, forKey: .description)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encodeIfPresent(confidence, forKey: .confidence)
        try c.encodeIfPresent(verified, forKey: .verified)
        if let per100g {
            try c.encode(per100g, forKey: .per100g)
        } else {
            try c.encodeNil(forKey: .per100g)
        }
        if let perServing {
            try c.encode(perServing, forKey: .perServing)
        } else {
            try c.encodeNil(forKey: .perServing)
        }
        if let fdcId {
            try c.encode(fdcId, forKey: .fdcId)
        } else {
            try c.encodeNil(forKey: .fdcId)
        }
        if let description {
            try c.encode(description, forKey: .description)
        } else {
            try c.encodeNil(forKey: .description)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case source, confidence, verified, per100g, perServing, fdcId, description
    }
}

/// Meal aggregate nutrition JSON (`meal.nutrition`).
struct MealNutritionSnapshot: Codable, Sendable, Equatable, Hashable {
    let perServing: NutrientValues?
    let coverage: Double?
    let computedAt: String?

    var displayNutrients: NutrientValues? { perServing }
}

// MARK: - Nutrition resolve (scan review)

struct NutritionResolveRequest: Encodable, Sendable {
    let names: [String]
    var ingestSource: String?
}

/// `POST /api/mobile/v1/nutrition/resolve` — map of name → snapshot (JSON null = no match).
struct NutritionResolveResponse: Decodable, Sendable {
    let snapshots: [String: NutritionSnapshot?]

    private struct DynamicKey: CodingKey {
        var stringValue: String
        init?(stringValue: String) { self.stringValue = stringValue }
        var intValue: Int? { nil }
        init?(intValue: Int) { nil }
    }

    private enum CodingKeys: String, CodingKey {
        case snapshots
    }

    init(from decoder: Decoder) throws {
        let root = try decoder.container(keyedBy: CodingKeys.self)
        let map = try root.nestedContainer(keyedBy: DynamicKey.self, forKey: .snapshots)
        var result: [String: NutritionSnapshot?] = [:]
        for key in map.allKeys {
            if try map.decodeNil(forKey: key) {
                result[key.stringValue] = .some(nil)
            } else {
                result[key.stringValue] = try map.decode(NutritionSnapshot.self, forKey: key)
            }
        }
        snapshots = result
    }

    /// Test / preview helper.
    init(snapshots: [String: NutritionSnapshot?]) {
        self.snapshots = snapshots
    }
}


