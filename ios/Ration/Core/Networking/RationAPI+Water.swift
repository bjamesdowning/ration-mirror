import Foundation

// MARK: - Water (#43, nutrition-water)
// `GET/POST /api/mobile/v1/nutrition/water`, `DELETE /api/mobile/v1/nutrition/water/:id`

struct WaterLogBody: Encodable, Sendable {
    let amountMl: Int
    let idempotencyKey: String
    var fuelDate: String? = nil
    var fuelTimeZone: String? = nil
}

struct WaterLog: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let fuelDate: String
    let amountMl: Int
    let occurredAt: String
    let source: String?
    let voidedAt: String?
}

struct WaterDay: Decodable, Equatable, Sendable {
    let fuelDate: String
    let totalMl: Int
    let goalMl: Int?
    let count: Int
}

struct WaterWriteResponse: Decodable, Sendable {
    let log: WaterLog
    let replayed: Bool
    let day: WaterDay
}

struct WaterLogsResponse: Decodable, Sendable {
    let day: WaterDay
    let logs: [WaterLog]
}

extension RationAPI {
    /// One tap. Free; never counts toward the Fuel cap. Reusing the key replays.
    func logWater(_ body: WaterLogBody) async throws -> WaterWriteResponse {
        var stamped = body
        stamped.fuelTimeZone = stamped.fuelTimeZone ?? FuelDeviceZone.candidate
        let response: WaterWriteResponse
        do {
            response = try await client.post("nutrition/water", body: stamped)
        } catch let error as APIError where error.code == "fuel_timezone_required" {
            guard let zone = FuelDeviceZone.candidate else { throw error }
            _ = try await patchSettings(SettingsPatch(fuelTimeZone: zone))
            response = try await client.post("nutrition/water", body: stamped)
        }
        Self.signalWaterChange()
        return response
    }

    func waterLogs(date: String) async throws -> WaterLogsResponse {
        var query = [URLQueryItem(name: "date", value: date)]
        if let zone = FuelDeviceZone.candidate {
            query.append(URLQueryItem(name: "fuelTimeZone", value: zone))
        }
        return try await client.get("nutrition/water", query: query)
    }

    /// Undo. A second call for the same log is a no-op.
    func voidWaterLog(id: String) async throws -> WaterWriteResponse {
        let response: WaterWriteResponse = try await client.delete("nutrition/water/\(id)")
        Self.signalWaterChange()
        return response
    }

    /// Water rides the diary-change signal so Apple Health export syncs.
    private static func signalWaterChange() {
        NotificationCenter.default.post(name: .rationDiaryDidChange, object: nil)
    }
}
