import Foundation

/// Swift twin of `app/lib/nutrition/water-units.ts`. Water is stored in whole
/// millilitres. Metric and Original show ml and L; Imperial and Cooking show
/// US fl oz. `WaterUnitsTests` shares its cases with the TypeScript tests.
enum WaterUnits {
    enum System: Equatable, Sendable {
        case metric
        case us
    }

    static let mlPerUSFluidOunce = 29.5735
    /// Most one water log may hold.
    static let logMaxMl = 5_000
    /// Most water one Fuel day may hold.
    static let dayMaxMl = 10_000
    /// Most a water goal may be.
    static let goalMaxMl = 10_000

    static func system(for mode: UnitDisplayMode) -> System {
        switch mode {
        case .imperial, .cooking: .us
        default: .metric
        }
    }

    static func ml(fromFluidOunces ounces: Double) -> Int {
        Int((ounces * mlPerUSFluidOunce).rounded())
    }

    static func ml(fromLitres litres: Double) -> Int {
        Int((litres * 1000).rounded())
    }

    static func fluidOunces(fromMl ml: Int) -> Double {
        Double(ml) / mlPerUSFluidOunce
    }

    /// A typed custom amount in the person's units, as whole ml. Nil when it
    /// is not a number from 1 ml to the per-log limit.
    static func ml(fromTyped raw: String, system: System) -> Int? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: ",", with: ".")
        guard let value = Double(trimmed), value.isFinite, value > 0 else { return nil }
        let ml = system == .us ? ml(fromFluidOunces: value) : Int(value.rounded())
        guard ml >= 1, ml <= logMaxMl else { return nil }
        return ml
    }

    /// Default tap before the person picks one: 250 ml or 8 fl oz.
    static func defaultTapMl(_ system: System) -> Int {
        system == .us ? ml(fromFluidOunces: 8) : 250
    }

    /// Sheet presets in ml. Metric 150/250/330/500 ml; US 5/8/12/16 fl oz.
    static func presetsMl(_ system: System) -> [Int] {
        system == .us ? [5, 8, 12, 16].map { ml(fromFluidOunces: Double($0)) } : [150, 250, 330, 500]
    }

    /// One amount: `250 ml`, `1.3 L`, or `8 fl oz`.
    static func format(_ ml: Int, _ system: System) -> String {
        let safe = max(0, ml)
        if system == .us {
            let ounces = fluidOunces(fromMl: safe)
            return "\(ounces < 10 ? oneDecimal(ounces, floor: false) : grouped(ounces)) fl oz"
        }
        if safe < 1000 { return "\(safe) ml" }
        return "\(oneDecimal(Double(safe) / 1000, floor: false)) L"
    }

    /// Bar value text: `1.2 / 2.5 L`, `250 / 750 ml`, or `40 / 64 fl oz`.
    /// Below the goal the total rounds down, so a near miss never reads as met.
    static func progress(totalMl: Int, goalMl: Int?, _ system: System) -> String {
        let total = max(0, totalMl)
        guard let goalMl, goalMl > 0 else { return format(total, system) }
        let below = total < goalMl
        if system == .us {
            let totalOz = fluidOunces(fromMl: total)
            let goalOz = fluidOunces(fromMl: goalMl)
            let near = below && goalOz - totalOz < 1
            let shown = near
                ? oneDecimal(totalOz, floor: true)
                : grouped(below ? totalOz.rounded(.down) : totalOz)
            return "\(shown) / \(grouped(goalOz)) fl oz"
        }
        if goalMl < 1000 {
            return "\(grouped(Double(total))) / \(grouped(Double(goalMl))) ml"
        }
        return "\(oneDecimal(Double(total) / 1000, floor: below)) / \(oneDecimal(Double(goalMl) / 1000, floor: false)) L"
    }

    /// Over-goal caption, e.g. `+300 ml`. Nil at or under the goal.
    static func overGoal(totalMl: Int, goalMl: Int?, _ system: System) -> String? {
        guard let goalMl, goalMl > 0, totalMl > goalMl else { return nil }
        return "+\(format(totalMl - goalMl, system))"
    }

    /// VoiceOver: "Water, 1,200 of 2,500 millilitres".
    static func spoken(totalMl: Int, goalMl: Int?, _ system: System) -> String {
        let total = max(0, totalMl)
        if system == .us {
            let ounces = grouped(fluidOunces(fromMl: total))
            if let goalMl, goalMl > 0 {
                return "Water, \(ounces) of \(grouped(fluidOunces(fromMl: goalMl))) fluid ounces"
            }
            return "Water, \(ounces) fluid ounces"
        }
        if let goalMl, goalMl > 0 {
            return "Water, \(grouped(Double(total))) of \(grouped(Double(goalMl))) millilitres"
        }
        return "Water, \(grouped(Double(total))) millilitres"
    }

    /// Fill fraction for the bar, 0...1.
    static func fraction(totalMl: Int, goalMl: Int?) -> Double {
        guard let goalMl, goalMl > 0 else { return 0 }
        return min(max(Double(totalMl) / Double(goalMl), 0), 1)
    }

    private static func grouped(_ value: Double) -> String {
        let whole = Int(value.rounded())
        let digits = String(abs(whole))
        var out = ""
        for (index, character) in digits.enumerated() {
            if index > 0, (digits.count - index) % 3 == 0 { out.append(",") }
            out.append(character)
        }
        return whole < 0 ? "-\(out)" : out
    }

    /// One decimal, trailing `.0` dropped. `floor` rounds down.
    private static func oneDecimal(_ value: Double, floor: Bool) -> String {
        let scaled = floor ? (value * 10 + 1e-9).rounded(.down) : (value * 10).rounded()
        let tenths = Int(scaled)
        let whole = tenths / 10
        let rest = tenths % 10
        return rest == 0 ? "\(whole)" : "\(whole).\(rest)"
    }
}
