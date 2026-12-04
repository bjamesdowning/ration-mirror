import SwiftUI

/// Daily Fuel water bar (nutrition-water, #43). A tap adds the last amount;
/// a long press or the plus badge opens the water sheet. Hyper-Green fill on
/// the platinum track; no goal draws a dashed outline. Free for everyone.
struct FuelWaterBar: View {
    let model: FuelWaterModel
    let tapMl: Int
    let isEnabled: Bool
    var onTap: () -> Void
    var onOpenSheet: () -> Void
    var onOpenGoals: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    static let width: CGFloat = 36
    static let height: CGFloat = 148

    var body: some View {
        VStack(spacing: 6) {
            bar
                .overlay(alignment: .topTrailing) { badge }
            Text(model.valueText)
                .font(Typography.caption())
                .foregroundStyle(Theme.carbon)
                .multilineTextAlignment(.center)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
                .frame(width: 76)
                .accessibilityHidden(true)
            if let over = model.overGoalText {
                Text(over)
                    .font(Typography.caption())
                    .foregroundStyle(Theme.hyperGreen)
                    .accessibilityHidden(true)
            } else if !model.hasGoal {
                Button("Set water goal", action: onOpenGoals)
                    .font(Typography.caption())
                    .foregroundStyle(Theme.hyperGreen)
                    .multilineTextAlignment(.center)
                    .frame(minWidth: 76, maxWidth: 76, minHeight: 44)
            }
        }
        .frame(width: 76)
    }

    private var bar: some View {
        ZStack(alignment: .bottom) {
            Capsule().fill(Theme.platinum)
            if model.hasGoal {
                Capsule()
                    .fill(Theme.hyperGreen)
                    .frame(height: fillHeight)
            } else {
                Capsule()
                    .strokeBorder(Theme.muted, style: StrokeStyle(lineWidth: 1.5, dash: [4, 3]))
            }
        }
        .frame(width: Self.width, height: Self.height)
        .clipShape(Capsule())
        .animation(reduceMotion ? nil : .easeOut(duration: 0.3), value: model.totalMl)
        .opacity(isEnabled ? 1 : 0.5)
        .contentShape(Capsule())
        .onTapGesture {
            if isEnabled { onTap() }
        }
        .onLongPressGesture(minimumDuration: 0.45) { onOpenSheet() }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(model.accessibilityLabel)
        .accessibilityValue(model.overGoalText.map { "\($0) over goal" } ?? "")
        .accessibilityHint(isEnabled ? "Double tap to add \(WaterUnits.format(tapMl, model.system))." : "Offline.")
        .accessibilityAddTraits(.isButton)
        .accessibilityAction {
            if isEnabled { onTap() }
        }
        .accessibilityAction(named: "More water options") { onOpenSheet() }
        .accessibilityIdentifier("fuel.water.bar")
    }

    /// A small fill still shows as a full-width cap, never a sliver.
    private var fillHeight: CGFloat {
        let fraction = model.fraction
        guard fraction > 0 else { return 0 }
        return max(Self.height * fraction, Self.width)
    }

    private var badge: some View {
        Button(action: onOpenSheet) {
            Image(systemName: "plus")
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(Theme.carbon)
                .frame(width: 22, height: 22)
                .background(Circle().fill(Theme.ceramic))
                .overlay(Circle().stroke(Theme.platinum, lineWidth: 1))
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .offset(x: 18, y: -18)
        .accessibilityLabel("Water options")
        .accessibilityIdentifier("fuel.water.more")
    }
}

/// "Added 250 ml · Undo" for about five seconds after a tap.
struct FuelWaterUndo: View {
    let text: String
    var onUndo: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            Text(text).rationCaption()
            Spacer(minLength: 8)
            Button("Undo", action: onUndo)
                .font(Typography.caption())
                .foregroundStyle(Theme.hyperGreen)
                .frame(minWidth: 44, minHeight: 44)
                .accessibilityIdentifier("fuel.water.undo")
        }
        .accessibilityElement(children: .combine)
    }
}

/// Presets, a custom amount, and the day's water logs (swipe to delete).
struct WaterSheet: View {
    let fuelDate: String
    let system: WaterUnits.System
    let isOnline: Bool
    /// Logs `ml` the same way a tap does. Returns true when it saved.
    var onLog: (Int) async -> Bool
    /// Voids one log. Returns true when it went through.
    var onVoid: (WaterLog) async -> Bool
    var onOpenGoals: () -> Void

    @Environment(AppEnvironment.self) private var env
    @Environment(\.dismiss) private var dismiss
    @State private var logs: [WaterLog] = []
    @State private var loading = true
    @State private var busy = false
    @State private var custom = ""
    @State private var error: String?
    @FocusState private var customFocused: Bool

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 8) {
                        ForEach(WaterUnits.presetsMl(system), id: \.self) { ml in
                            Button(WaterUnits.format(ml, system)) {
                                Task { await log(ml) }
                            }
                            .buttonStyle(.bordered)
                            .tint(Theme.hyperGreen)
                            .frame(maxWidth: .infinity, minHeight: 44)
                            .accessibilityLabel("Add \(WaterUnits.format(ml, system))")
                        }
                    }
                    HStack {
                        TextField(system == .us ? "Custom fl oz" : "Custom ml", text: $custom)
                            .keyboardType(.decimalPad)
                            .focused($customFocused)
                            .frame(minHeight: 44)
                        Button("Add") {
                            guard let ml = WaterUnits.ml(fromTyped: custom, system: system) else {
                                error = "Enter an amount up to \(WaterUnits.format(WaterUnits.logMaxMl, system))."
                                return
                            }
                            Task {
                                if await log(ml) { custom = "" }
                            }
                        }
                        .disabled(custom.trimmingCharacters(in: .whitespaces).isEmpty)
                        .frame(minWidth: 44, minHeight: 44)
                    }
                } header: {
                    Text("Add water")
                } footer: {
                    if !isOnline {
                        Text("You're offline. Water logs stay off until the connection returns.")
                    }
                }
                .disabled(!isOnline || busy)

                if let error {
                    Section { Text(error).rationCaption() }
                }

                Section {
                    if loading {
                        ProgressView()
                    } else if logs.isEmpty {
                        Text("No water logged on this day.").rationCaption()
                    } else {
                        ForEach(logs) { log in
                            HStack {
                                Text(Self.time(log.occurredAt)).rationBody()
                                Spacer()
                                Text(WaterUnits.format(log.amountMl, system)).rationBody()
                            }
                            .frame(minHeight: 44)
                            .accessibilityElement(children: .combine)
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button("Delete", role: .destructive) {
                                    Task { await voidLog(log) }
                                }
                                .disabled(!isOnline)
                            }
                        }
                    }
                } header: {
                    Text("Logged")
                }

                Section {
                    Button("Water goal") {
                        dismiss()
                        onOpenGoals()
                    }
                    .foregroundStyle(Theme.hyperGreen)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Theme.ceramic)
            .navigationTitle("Water")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await reload() }
        }
    }

    @discardableResult
    private func log(_ ml: Int) async -> Bool {
        busy = true
        defer { busy = false }
        error = nil
        let saved = await onLog(ml)
        if saved { await reload() }
        return saved
    }

    private func voidLog(_ log: WaterLog) async {
        logs.removeAll { $0.id == log.id }
        if !(await onVoid(log)) {
            error = "That water log was not deleted."
        }
        await reload()
    }

    private func reload() async {
        defer { loading = false }
        do {
            let response = try await env.api.waterLogs(date: fuelDate)
            logs = response.logs.filter { $0.voidedAt == nil }
        } catch {
            if logs.isEmpty {
                self.error = (error as? APIError)?.errorDescription ?? "Water logs did not load."
            }
        }
    }

    static func time(_ iso: String) -> String {
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let plain = ISO8601DateFormatter()
        guard let date = fractional.date(from: iso) ?? plain.date(from: iso) else { return "" }
        return date.formatted(date: .omitted, time: .shortened)
    }
}
