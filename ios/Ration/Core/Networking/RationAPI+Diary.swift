import Foundation

struct DiaryMacrosBody: Encodable, Sendable {
    let energyKcal: Double
    let proteinG: Double
    let carbsG: Double
    let fatG: Double
}

struct DiaryTagName: Encodable, Sendable {
    let name: String
    var slug: String? = nil
}

struct DiaryFoodBody: Encodable, Sendable {
    let name: String
    let occurredAt: String
    let amount: Double
    let unit: String
    let macros: DiaryMacrosBody
    let idempotencyKey: String
    let operationKey: String
    var compositionSource: String? = nil
    var fuelTimeZone: String? = nil
    var notes: String? = nil
    var tagNames: [DiaryTagName]? = nil
    var fuelDate: String? = nil

    enum CodingKeys: String, CodingKey {
        case name, occurredAt, amount, unit, macros, idempotencyKey, operationKey, compositionSource, fuelTimeZone, notes, tagNames, fuelDate
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(name, forKey: .name)
        try container.encode(occurredAt, forKey: .occurredAt)
        try container.encode(amount, forKey: .amount)
        try container.encode(unit, forKey: .unit)
        try container.encode(macros, forKey: .macros)
        try container.encode(idempotencyKey, forKey: .idempotencyKey)
        try container.encode(operationKey, forKey: .operationKey)
        try container.encodeIfPresent(compositionSource, forKey: .compositionSource)
        try container.encodeIfPresent(fuelTimeZone, forKey: .fuelTimeZone)
        try container.encodeIfPresent(notes, forKey: .notes)
        try container.encodeIfPresent(tagNames, forKey: .tagNames)
        try container.encodeIfPresent(fuelDate, forKey: .fuelDate)
    }
}

struct DiaryVoidBody: Encodable, Sendable {
    let confirm: Bool
    let operationKey: String
}

struct DiaryWriteResponse: Decodable, Sendable {
    let intakeId: String?
    let operationId: String?
    let undoToken: String?
    let replayed: Bool?
    let credits: Int?
    let voided: Bool?
    let error: String?
    let code: String?

    enum CodingKeys: String, CodingKey {
        case intakeId, operationId, undoToken, replayed, credits, voided, error, code
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        intakeId = try container.decodeIfPresent(String.self, forKey: .intakeId)
        operationId = try container.decodeIfPresent(String.self, forKey: .operationId)
        undoToken = try container.decodeIfPresent(String.self, forKey: .undoToken)
        replayed = try container.decodeIfPresent(Bool.self, forKey: .replayed)
        voided = try container.decodeIfPresent(Bool.self, forKey: .voided)
        error = try container.decodeIfPresent(String.self, forKey: .error)
        code = try container.decodeIfPresent(String.self, forKey: .code)
        if let whole = try? container.decodeIfPresent(Int.self, forKey: .credits) {
            credits = whole
        } else if let fractional = try? container.decodeIfPresent(Double.self, forKey: .credits),
                  fractional.isFinite {
            credits = Int(fractional.rounded())
        } else {
            credits = nil
        }
    }

    /// A write saved only when the body names an intake. An error envelope is not a save.
    var outcome: DiaryWriteOutcome {
        if let intakeId, !intakeId.isEmpty {
            return .saved(intakeId)
        }
        if let error, !error.isEmpty {
            return .rejected(error)
        }
        return .unreadable
    }
}

enum DiaryWriteOutcome: Equatable, Sendable {
    case saved(String)
    case rejected(String)
    case unreadable
}

struct DiaryExportResponse: Decodable, Sendable {
    struct Row: Decodable, Sendable {
        let name: String?
        let voidedAt: String?
        let loggedAmount: Double?
        let loggedUnit: String?
        let servings: Double
        let energyKcal: Double
        let proteinG: Double
        let carbsG: Double
        let fatG: Double
    }

    let intakes: [Row]
}

struct SavedFoodLogBody: Encodable, Sendable {
    let savedFoodId: String
    let occurredAt: String
    let idempotencyKey: String
    let operationKey: String
    var fuelTimeZone: String? = nil

    enum CodingKeys: String, CodingKey {
        case savedFoodId, occurredAt, idempotencyKey, operationKey, fuelTimeZone
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(savedFoodId, forKey: .savedFoodId)
        try container.encode(occurredAt, forKey: .occurredAt)
        try container.encode(idempotencyKey, forKey: .idempotencyKey)
        try container.encode(operationKey, forKey: .operationKey)
        try container.encodeIfPresent(fuelTimeZone, forKey: .fuelTimeZone)
    }
}

struct SaveFoodBody: Encodable, Sendable {
    let name: String
    let amount: Double
    let unit: String
    let macros: DiaryMacrosBody
}

struct SavedFoodRow: Decodable, Identifiable, Sendable {
    let id: String
    let name: String
    let energyKcal: Double
    let proteinG: Double
    let carbsG: Double
    let fatG: Double
    let defaultAmount: Double?
    let defaultUnit: String?

    enum CodingKeys: String, CodingKey {
        case id, name, energyKcal, proteinG, carbsG, fatG, defaultAmount, defaultUnit
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        energyKcal = try Self.number(container, .energyKcal)
        proteinG = try Self.number(container, .proteinG)
        carbsG = try Self.number(container, .carbsG)
        fatG = try Self.number(container, .fatG)
        defaultAmount = Self.optionalNumber(container, .defaultAmount)
        defaultUnit = try container.decodeIfPresent(String.self, forKey: .defaultUnit)
    }

    private static func number(
        _ container: KeyedDecodingContainer<CodingKeys>,
        _ key: CodingKeys
    ) throws -> Double {
        if let value = try? container.decode(Double.self, forKey: key) { return value }
        if let raw = try? container.decode(String.self, forKey: key), let value = Double(raw) {
            return value
        }
        throw DecodingError.dataCorruptedError(
            forKey: key,
            in: container,
            debugDescription: "Expected a number"
        )
    }

    private static func optionalNumber(
        _ container: KeyedDecodingContainer<CodingKeys>,
        _ key: CodingKeys
    ) -> Double? {
        guard container.contains(key) else { return nil }
        if (try? container.decodeNil(forKey: key)) == true { return nil }
        if let value = try? container.decode(Double.self, forKey: key) { return value }
        if let raw = try? container.decode(String.self, forKey: key) { return Double(raw) }
        return nil
    }
}

struct SavedFoodListResponse: Decodable, Sendable {
    let savedFoods: [SavedFoodRow]
}

extension RationAPI {
    func logDiaryFood(_ body: DiaryFoodBody) async throws -> DiaryWriteResponse {
        var stamped = body
        stamped.fuelTimeZone = stamped.fuelTimeZone ?? FuelDeviceZone.candidate
        return try await retryingFuelZone {
            try requireDiaryWrite(try await client.post("nutrition/diary", body: stamped))
        }.signalingDiaryChange()
    }

    func updateDiaryFood(id: String, body: DiaryFoodBody) async throws -> DiaryWriteResponse {
        var stamped = body
        stamped.fuelTimeZone = stamped.fuelTimeZone ?? FuelDeviceZone.candidate
        return try await retryingFuelZone {
            try requireDiaryWrite(try await client.patch("nutrition/diary/\(id)", body: stamped))
        }.signalingDiaryChange()
    }

    func voidDiaryFood(id: String, body: DiaryVoidBody) async throws -> DiaryWriteResponse {
        try requireDiaryWrite(try await client.delete("nutrition/diary/\(id)", body: body))
            .signalingDiaryChange()
    }

    func exportDiaryFood() async throws -> DiaryExportResponse {
        try await client.get("nutrition/diary/export")
    }

    func logSavedFood(_ body: SavedFoodLogBody) async throws -> DiaryWriteResponse {
        var stamped = body
        stamped.fuelTimeZone = stamped.fuelTimeZone ?? FuelDeviceZone.candidate
        return try await retryingFuelZone {
            try requireDiaryWrite(try await client.post("nutrition/diary", body: stamped))
        }.signalingDiaryChange()
    }

    private func retryingFuelZone<T>(_ work: () async throws -> T) async throws -> T {
        do {
            return try await work()
        } catch let error as APIError where error.code == "fuel_timezone_required" {
            guard let zone = FuelDeviceZone.candidate else { throw error }
            _ = try await patchSettings(SettingsPatch(fuelTimeZone: zone))
            return try await work()
        }
    }

    private func requireDiaryWrite(_ response: DiaryWriteResponse) throws -> DiaryWriteResponse {
        switch response.outcome {
        case .saved:
            return response
        case .rejected(let message):
            throw APIError.server(
                status: 200,
                message: message,
                code: response.code,
                errorCode: response.error
            )
        case .unreadable:
            throw APIError.decoding("diary write missing intakeId")
        }
    }

    func listSavedFoods() async throws -> SavedFoodListResponse {
        try await client.get("nutrition/saved-food")
    }

    func saveFood(_ body: SaveFoodBody) async throws -> SavedFoodRow {
        try await client.post("nutrition/saved-food", body: body)
    }

    func lookupFoodBarcode(_ barcode: String) async throws -> FoodBarcodeLookupResponse {
        let body = FoodBarcodeBody(barcode: barcode, fuelTimeZone: FuelDeviceZone.candidate)
        return try await retryingFuelZone {
            try await client.post("nutrition/diary/barcode", body: body)
        }
    }

    func fuelDay(date: String) async throws -> FuelDayResponse {
        try await client.get(
            "nutrition/fuel",
            query: [URLQueryItem(name: "date", value: date)]
        )
    }

    func submitFuelPhoto(_ body: FuelPhotoSubmitBody) async throws -> FuelPhotoQueuedResponse {
        var stamped = body
        stamped.fuelTimeZone = stamped.fuelTimeZone ?? FuelDeviceZone.candidate
        return try await retryingFuelZone {
            try await client.post("nutrition/diary/photo", body: stamped)
        }
    }

    func fuelPhotoStatus(_ requestId: String) async throws -> FuelPhotoStatusResponse {
        try await client.get("nutrition/diary/photo/\(requestId)")
    }

    func confirmFuelPhoto(requestId: String, body: DiaryFoodBody) async throws -> DiaryWriteResponse {
        var stamped = body
        stamped.fuelTimeZone = stamped.fuelTimeZone ?? FuelDeviceZone.candidate
        return try await retryingFuelZone {
            try requireDiaryWrite(
                try await client.post("nutrition/diary/photo/\(requestId)/confirm", body: stamped)
            )
        }.signalingDiaryChange()
    }

    func proposeFoodLog(
        photoRef: String,
        operationKey: String,
        subject: String,
        barcode: String?
    ) async throws -> FoodLogDraftResponse {
        try await client.post(
            "nutrition/diary/propose",
            body: ProposeFoodLogBody(
                operationKey: operationKey,
                photoRef: photoRef,
                subject: subject,
                barcode: barcode
            )
        )
    }

    func setHealthExport(
        enabled: Bool,
        confirm: Bool,
        deviceStatus: String
    ) async throws -> HealthExportStatusResponse {
        try await client.put(
            "nutrition/health-export",
            body: HealthExportPreferenceBody(
                enabled: enabled,
                confirm: confirm,
                deviceStatus: deviceStatus
            )
        )
    }

    /// - Parameters:
    ///   - since: the last `syncedThrough` (less a margin); nil pulls the whole window.
    ///   - scope: `"all"` asks for a delete-only purge of every Ration sample.
    func pendingHealthExport(
        since: String? = nil,
        scope: String? = nil
    ) async throws -> HealthExportPendingResponse {
        var query: [URLQueryItem] = []
        if let since { query.append(URLQueryItem(name: "since", value: since)) }
        if let scope { query.append(URLQueryItem(name: "scope", value: scope)) }
        return try await client.get("nutrition/health-export/pending", query: query)
    }

    /// Tells the server the device finished removing Ration's samples.
    func acknowledgeHealthExportClear() async throws {
        let _: HealthExportClearResponse = try await client.post(
            "nutrition/health-export/clear",
            body: HealthExportClearBody(confirm: true, completed: true)
        )
    }
}

extension RationAPI: HealthExportBackend {
    func healthExportPending(
        since: String?,
        scope: String?
    ) async throws -> HealthExportPendingResponse {
        try await pendingHealthExport(since: since, scope: scope)
    }
}

extension Notification.Name {
    /// Posted after a diary write succeeds, so Apple Health export can catch up.
    static let rationDiaryDidChange = Notification.Name("com.mayutic.ration.diaryDidChange")
}

extension DiaryWriteResponse {
    /// Returns self after telling observers the diary changed.
    @MainActor
    func signalingDiaryChange() -> DiaryWriteResponse {
        NotificationCenter.default.post(name: .rationDiaryDidChange, object: nil)
        return self
    }
}

struct HealthExportClearBody: Encodable, Sendable {
    let confirm: Bool
    let completed: Bool
}

struct HealthExportClearResponse: Decodable, Sendable {
    let clearRequested: Bool?
    let status: String?
}

struct HealthExportPreferenceBody: Encodable, Sendable {
    let enabled: Bool
    let confirm: Bool
    let deviceStatus: String
}

struct HealthExportStatusResponse: Decodable, Sendable {
    let status: String?
    let enabled: Bool?
}

struct HealthExportPendingResponse: Decodable, Sendable {
    struct Sample: Decodable, Sendable {
        let syncIdentifier: String
        let syncVersion: Int
        let quantityType: String
        let value: Double
        let unit: String
        let healthSyncId: String
        let occurredAt: String
        let foodName: String
        /// True for an AI estimate (server 1.11.28+). Missing means not an estimate.
        var estimate: Bool? = nil
    }

    struct Delete: Decodable, Sendable {
        let healthSyncId: String
        let syncIdentifiers: [String]
    }

    struct Excluded: Decodable, Equatable, Sendable {
        var aiEstimate: Int = 0
        var unconfirmed: Int = 0
        var notExportable: Int = 0

        var total: Int { aiEstimate + unconfirmed + notExportable }
    }

    let samples: [Sample]
    let deletes: [Delete]
    var enabled: Bool? = nil
    var clearRequested: Bool? = nil
    /// True when `deletes` is a purge of every Ration sample for this account.
    var purge: Bool? = nil
    /// True when an incremental pull was too large; pull again without `since`.
    var truncated: Bool? = nil
    /// Server time this pull covers up to. Sent back as `since` next time.
    var syncedThrough: String? = nil
    var excluded: Excluded? = nil
}

struct FoodBarcodeBody: Encodable, Sendable {
    let barcode: String
    var fuelTimeZone: String? = nil

    enum CodingKeys: String, CodingKey {
        case barcode, fuelTimeZone
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(barcode, forKey: .barcode)
        try container.encodeIfPresent(fuelTimeZone, forKey: .fuelTimeZone)
    }
}

struct FoodBarcodeLookupResponse: Decodable, Sendable {
    struct Macros: Decodable, Sendable {
        let energyKcal: Double
        let proteinG: Double
        let carbsG: Double
        let fatG: Double
    }

    let found: Bool?
    let name: String?
    let macros: Macros?
}

struct ProposeFoodLogBody: Encodable, Sendable {
    let operationKey: String
    let photoRef: String
    let subject: String
    let barcode: String?

    enum CodingKeys: String, CodingKey {
        case operationKey, photoRef, subject, barcode
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(operationKey, forKey: .operationKey)
        try container.encode(photoRef, forKey: .photoRef)
        try container.encode(subject, forKey: .subject)
        try container.encodeIfPresent(barcode, forKey: .barcode)
    }
}

struct FuelDayResponse: Decodable, Sendable {
    struct Goal: Decodable, Sendable {
        let dailyEnergyKcal: Double?
        let proteinG: Double?
        let carbsG: Double?
        let fatG: Double?
        let fiberG: Double?
        /// Water goal in ml (nutrition-water). Absent with the flag off.
        var waterMl: Double? = nil
    }

    /// The day's water (nutrition-water). Absent with the flag off.
    struct Water: Decodable, Equatable, Sendable {
        let totalMl: Int
        let goalMl: Int?
        let count: Int
    }

    struct Totals: Decodable, Sendable {
        let energyKcal: Double
        let proteinG: Double
        let carbsG: Double
        let fatG: Double
        let fiberG: Double?
    }

    struct Item: Decodable, Identifiable, Sendable {
        let id: String
        let name: String
        let energyKcal: Double
        let proteinG: Double
        let carbsG: Double
        let fatG: Double
        let occurredAt: String
        let slotType: String?
        let notes: String?
        let servings: Double?
        let loggedAmount: Double?
        let loggedUnit: String?
        let entryId: String?
        let tagNames: [String]?
        /// True for an AI estimate (server 1.11.28+). Older servers omit it.
        var estimate: Bool? = nil
    }

    let date: String
    let week: [String]
    let weekStart: String
    let loggedDates: [String]
    var used: Int
    let limit: Int?
    let crew: Bool
    let diaryLayout: String
    let fuelTimeZone: String?
    let goal: Goal?
    let totals: Totals?
    var items: [Item]
    /// Missing on an older Fuel GET. Synthesized Decodable uses decodeIfPresent.
    let consistency: [ConsistencyDay]?
    /// Present only while nutrition-water is on.
    var water: Water? = nil

    struct ConsistencyDay: Decodable, Equatable, Sendable {
        struct MacroGoal: Decodable, Equatable, Sendable {
            let proteinG: Double?
            let carbsG: Double?
            let fatG: Double?
            /// Water goal in ml (nutrition-water).
            var waterMl: Double? = nil
        }

        let date: String
        let logged: Bool
        let proteinG: Double?
        let carbsG: Double?
        let fatG: Double?
        let goal: MacroGoal?
        /// Water drunk that day in ml; nil when nothing was logged (nutrition-water).
        var waterMl: Double? = nil
    }
}

struct FuelPhotoSubmitBody: Encodable, Sendable {
    let operationKey: String
    let contentType: String
    let imageBase64: String
    var fuelTimeZone: String? = nil
    var fuelDate: String? = nil

    enum CodingKeys: String, CodingKey {
        case operationKey, contentType, imageBase64, fuelTimeZone, fuelDate
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(operationKey, forKey: .operationKey)
        try container.encode(contentType, forKey: .contentType)
        try container.encode(imageBase64, forKey: .imageBase64)
        try container.encodeIfPresent(fuelTimeZone, forKey: .fuelTimeZone)
        try container.encodeIfPresent(fuelDate, forKey: .fuelDate)
    }
}

struct FuelPhotoQueuedResponse: Decodable, Sendable {
    let requestId: String
    let status: String
}

struct FuelPhotoStatusResponse: Decodable, Sendable {
    struct Line: Decodable, Sendable {
        let name: String?
        let amount: Double?
        let unit: String?
        let energyKcal: Double?
        let proteinG: Double?
        let carbsG: Double?
        let fatG: Double?
    }

    let requestId: String
    let status: String
    let lines: [Line]?
}

struct FoodLogDraftResponse: Decodable, Sendable {
    struct Line: Decodable, Sendable {
        let name: String
        let energyKcal: Double
        let proteinG: Double
        let carbsG: Double
        let fatG: Double
    }

    let lines: [Line]
}
