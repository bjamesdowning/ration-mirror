import Foundation

/// Pure state for the Daily Fuel water bar (nutrition-water, #43). The view
/// draws it; tests drive it without SwiftUI.
struct FuelWaterModel: Equatable, Sendable {
    var totalMl: Int
    var goalMl: Int?
    var count: Int
    var system: WaterUnits.System

    init(totalMl: Int, goalMl: Int?, count: Int, system: WaterUnits.System) {
        self.totalMl = max(0, totalMl)
        self.goalMl = goalMl.flatMap { $0 > 0 ? $0 : nil }
        self.count = max(0, count)
        self.system = system
    }

    init(_ water: FuelDayResponse.Water, system: WaterUnits.System) {
        self.init(totalMl: water.totalMl, goalMl: water.goalMl, count: water.count, system: system)
    }

    var hasGoal: Bool { goalMl != nil }

    /// 0...1 of the goal. Zero without a goal (the bar shows the dashed outline).
    var fraction: Double { WaterUnits.fraction(totalMl: totalMl, goalMl: goalMl) }

    var valueText: String { WaterUnits.progress(totalMl: totalMl, goalMl: goalMl, system) }

    /// `+300 ml` once the day is past the goal.
    var overGoalText: String? { WaterUnits.overGoal(totalMl: totalMl, goalMl: goalMl, system) }

    var accessibilityLabel: String { WaterUnits.spoken(totalMl: totalMl, goalMl: goalMl, system) }

    func addLabel(_ ml: Int) -> String { "Add \(WaterUnits.format(ml, system))" }

    /// Nil when `ml` can be logged now; otherwise the line to show. Mirrors the
    /// server limits (5,000 ml per log, 10,000 ml per Fuel day).
    func refusal(adding ml: Int) -> String? {
        guard ml >= 1, ml <= WaterUnits.logMaxMl else {
            return "One water log can be up to \(WaterUnits.format(WaterUnits.logMaxMl, system))."
        }
        guard totalMl + ml <= WaterUnits.dayMaxMl else {
            return Self.dayLimitMessage(system)
        }
        return nil
    }

    static func dayLimitMessage(_ system: WaterUnits.System) -> String {
        "That would take today over \(WaterUnits.format(WaterUnits.dayMaxMl, system)) of water."
    }

    /// True when a change takes the day from under the goal to at or over it.
    /// The bar plays one light haptic then, never on later taps.
    static func crossesGoal(from before: Int, to after: Int, goal: Int?) -> Bool {
        guard let goal, goal > 0 else { return false }
        return before < goal && after >= goal
    }
}

/// The amount one tap adds: the last amount this person logged on this
/// iPhone, else 250 ml or 8 fl oz. Stored in whole ml, per signed-in person.
enum FuelWaterTapMemory {
    static func key(userId: String?) -> String {
        "ration.fuel.water.lastTapMl.\(userId ?? "anon")"
    }

    static func amount(
        userId: String?,
        system: WaterUnits.System,
        defaults: UserDefaults = .standard
    ) -> Int {
        let stored = defaults.integer(forKey: key(userId: userId))
        guard stored >= 1, stored <= WaterUnits.logMaxMl else {
            return WaterUnits.defaultTapMl(system)
        }
        return stored
    }

    static func remember(_ ml: Int, userId: String?, defaults: UserDefaults = .standard) {
        guard ml >= 1, ml <= WaterUnits.logMaxMl else { return }
        defaults.set(ml, forKey: key(userId: userId))
    }
}

enum FuelWaterGoalField {
    /// The goal field's text for a stored goal: whole ml, or whole US fl oz.
    static func text(goalMl: Double?, system: WaterUnits.System) -> String {
        guard let goalMl, goalMl.isFinite, goalMl > 0 else { return "" }
        let ml = Int(goalMl.rounded())
        if system == .us {
            return String(Int(WaterUnits.fluidOunces(fromMl: ml).rounded()))
        }
        return String(ml)
    }

    enum Parsed: Equatable {
        case blank
        case ml(Int)
        case invalid
    }

    /// Typed goal in the person's units to whole ml (1...10,000).
    static func parse(_ raw: String, system: WaterUnits.System) -> Parsed {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: ",", with: ".")
        guard !trimmed.isEmpty, trimmed != "—" else { return .blank }
        guard let value = Double(trimmed), value.isFinite, value > 0 else { return .invalid }
        let ml = system == .us ? WaterUnits.ml(fromFluidOunces: value) : Int(value.rounded())
        guard ml >= 1, ml <= WaterUnits.goalMaxMl else { return .invalid }
        return .ml(ml)
    }

    static func invalidMessage(_ system: WaterUnits.System) -> String {
        system == .us
            ? "Water goal must be between 1 and \(Int(WaterUnits.fluidOunces(fromMl: WaterUnits.goalMaxMl).rounded(.down))) fl oz."
            : "Water goal must be between 1 and 10,000 ml."
    }
}
