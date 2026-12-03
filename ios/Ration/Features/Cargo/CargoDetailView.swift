import SwiftUI

struct CargoDetailView: View {
    @Environment(AppEnvironment.self) private var env
    @Environment(\.currentMainTab) private var currentMainTab
    @Environment(\.dismiss) private var dismiss
    let itemId: String
    @State private var model = CargoDetailViewModel()
    @State private var showingEdit = false
    @State private var showingDeleteConfirm = false
    @State private var showingRestockQuantity = false
    @State private var showingQuickEat = false
    @State private var fuelPresentation = FuelAddPresentation()
    @State private var fuelUndo: ManifestUndoToast?
    @State private var showingPlan = false
    @State private var showingRefreshNutritionConfirm = false
    @State private var connectedMealsSort: ConnectedMealsSort = .alphabetical
    @State private var expandedMealIds: Set<String> = []
    @State private var showAllConnectedMeals = false
    @State private var paywallContext: PaywallContext?
    var body: some View {
        Group {
            if model.isLoading && model.item == nil {
                LoadingView()
            } else if let item = model.item {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        if let errorMessage = model.errorMessage {
                            ErrorBanner(message: errorMessage)
                        }
                        header(item)
                        if !item.tags.isEmpty {
                            tagsSection(item.tags)
                        }
                        NutritionDetailSection(
                            title: item.nutrition?.nutritionSectionTitle(unit: item.unit) ?? "Nutrition",
                            nutrients: item.nutrition?.displayNutrients,
                            provenance: item.nutrition?.provenanceLabel ?? "Blank",
                            matchedDescription: item.nutrition?.description,
                            emptyMessage: "No nutrition data yet. Tap refresh to look up USDA values, or edit macros on this item.",
                            refreshMessage: model.nutritionRefreshMessage,
                            isRefreshing: model.isRefreshingNutrition,
                            onRefresh: env.network.isOnline
                                ? {
                                    if item.nutrition?.source == "user_override" {
                                        showingRefreshNutritionConfirm = true
                                    } else {
                                        Task {
                                            await model.refreshNutrition(api: env.api)
                                            env.notifyCargoDataChanged()
                                        }
                                    }
                                }
                                : nil
                        )
                        connectedMealsSection(cargoItem: item)
                    }
                    .padding(16)
                }
                .scrollDismissesKeyboard(.interactively)
                .copilotDockScrollMargins()
                .copilotScrollTracked(tab: .cargo, isActive: true)
            } else {
                cargoLoadFailureView
            }
        }
        .background(Theme.ceramic)
        .navigationTitle(model.item?.name.capitalized ?? "Cargo")
        .navigationBarTitleDisplayMode(.inline)
        .tabDockAction(tag: .cargo, layer: .detail, isActive: currentMainTab == .cargo) {
            IconFABMenuCore(systemImage: "ellipsis.circle.fill", accessibilityLabel: "Cargo actions") {
                ForEach(cargoOverflowActions, id: \.self) { action in
                    cargoOverflowButton(action)
                }
            }
        }
        .onChange(of: model.item != nil) { _, _ in
            env.tabDock.bumpContentEpoch()
        }
        .onChange(of: model.isSelectedForRestock) { _, _ in
            env.tabDock.bumpContentEpoch()
        }
        .onChange(of: model.isTogglingRestock) { _, _ in
            env.tabDock.bumpContentEpoch()
        }
        .onChange(of: model.isMarkingEmpty) { _, _ in
            env.tabDock.bumpContentEpoch()
        }
        .onChange(of: model.item?.quantity) { _, _ in
            env.tabDock.bumpContentEpoch()
        }
        .task { await model.load(id: itemId, api: env.api) }
        .sheet(isPresented: $showingEdit) {
            if let item = model.item {
                CargoFormView(mode: .edit(item)) {
                    await model.load(id: itemId, api: env.api)
                }
            }
        }
        .sheet(isPresented: $showingRestockQuantity) {
            if let item = model.item {
                CargoRestockQuantitySheet(item: item) { quantity in
                    await model.toggleRestock(quantity: quantity, api: env.api)
                }
            }
        }
        .sheet(isPresented: $showingPlan) {
            if let item = model.item {
                CargoPlanSheet(cargoId: item.id, unit: item.unit) { date, slot, quantity in
                    _ = try await env.api.addCargoLine(cargoId: item.id, date: date, slotType: slot, quantity: quantity)
                    env.notifyManifestDataChanged()
                }
            }
        }
        .sheet(isPresented: $showingQuickEat) {
            if let item = model.item, env.session.clientFlags.isPlanFuelActionsEnabled {
                PlanFuelAmountSheet(
                    title: FuelAmountEntry.title(
                        planFuelActionsEnabled: env.session.clientFlags.isPlanFuelActionsEnabled
                    ),
                    unit: item.unit,
                    start: min(1, item.quantity),
                    energy: { quantity in
                        CargoEatMacroEstimate.scaled(
                            nutrition: item.nutrition,
                            quantity: quantity,
                            unit: item.unit
                        ).energyKcal
                    }
                ) { submission in
                    let attempt = fuelPresentation.submit()
                    let saved = try await env.api.addCargoToFuel(
                        id: item.id,
                        quantity: submission.quantity,
                        operationKey: attempt.operationKey,
                        notes: submission.notes,
                        energyKcal: submission.energyKcal
                    )
                    if let token = saved.undoToken, !token.isEmpty {
                        fuelUndo = ManifestUndoToast(token: token, message: "Serving logged")
                    }
                    env.notifyCargoDataChanged()
                    await model.load(id: itemId, api: env.api)
                }
            } else if let item = model.item {
                CargoQuickEatSheet(item: item) { quantity, notes in
                    await model.quickEat(quantity: quantity, notes: notes, api: env.api)
                } onFinished: { _ in
                    env.notifyCargoDataChanged()
                    Task { await model.load(id: itemId, api: env.api) }
                }
            }
        }
        .sheet(item: $paywallContext) { ctx in
            PaywallView(context: ctx)
        }
        .overlay(alignment: .bottom) {
            if let toast = fuelUndo {
                UndoToast(
                    message: toast.message,
                    onUndo: { Task { await undoFuelLog() } },
                    onDismiss: { fuelUndo = nil }
                )
                .padding(.bottom, 24)
            }
        }
        .confirmationDialog("Delete this cargo item?", isPresented: $showingDeleteConfirm, titleVisibility: .visible) {
            Button("Delete", role: .destructive) {
                Task {
                    if await model.delete(api: env.api) {
                        env.notifyCargoDataChanged()
                        dismiss()
                    }
                }
            }
        }
        .confirmationDialog(
            "Replace manual nutrients?",
            isPresented: $showingRefreshNutritionConfirm,
            titleVisibility: .visible
        ) {
            Button("Refresh") {
                Task {
                    await model.refreshNutrition(api: env.api)
                    env.notifyCargoDataChanged()
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This will look up USDA values for this item name and replace your override.")
        }
    }

    private var cargoOverflowActions: [CargoOverflowAction] {
        CargoOverflowMenu.ordered(
            showsMarkEmpty: (model.item?.quantity ?? 0) > 0,
            planFuelActions: env.session.clientFlags.isPlanFuelActionsEnabled
        )
    }

    private func undoFuelLog() async {
        guard let token = fuelUndo?.token else { return }
        fuelUndo = nil
        do {
            _ = try await env.api.undoAction(token: token)
            Haptics.light()
            env.notifyCargoDataChanged()
            await model.load(id: itemId, api: env.api)
        } catch {
            model.errorMessage = (error as? APIError)?.errorDescription ?? error.localizedDescription
        }
    }

    @ViewBuilder
    private func cargoOverflowButton(_ action: CargoOverflowAction) -> some View {
        switch action {
        case .delete:
            Button(role: .destructive) { showingDeleteConfirm = true } label: {
                Label("Delete", systemImage: "trash")
            }
            .disabled(model.item == nil)
            .destructiveDeleteTint()
        case .edit:
            Button { showingEdit = true } label: {
                Label("Edit", systemImage: "pencil")
            }
            .disabled(model.item == nil)
        case .eat:
            Button {
                if env.session.clientFlags.isPlanFuelActionsEnabled {
                    fuelPresentation.begin()
                }
                showingQuickEat = true
            } label: {
                Label {
                    Text(env.session.clientFlags.isPlanFuelActionsEnabled ? "Add to Fuel" : "Eat")
                } icon: {
                    Image(systemName: env.session.clientFlags.isPlanFuelActionsEnabled ? "flame.fill" : "carrot")
                        .symbolRenderingMode(.monochrome)
                }
            }
            .tint(Theme.warning)
            .disabled(model.item == nil || model.isQuickEating || !env.network.isOnline)
        case .plan:
            Button { showingPlan = true } label: {
                Label("Add to Manifest", systemImage: "calendar")
            }
            .disabled(model.item == nil || !env.network.isOnline)
        case .galley:
            Button {
                Task { await handlePromote() }
            } label: {
                Label(
                    model.isPromoted ? "In Galley" : "Add to Galley",
                    systemImage: model.isPromoted ? "checkmark.circle" : "fork.knife"
                )
            }
            .disabled(model.item == nil || model.isPromoting || model.isPromoted || !env.network.isOnline)
        case .markEmpty:
            Button {
                Task {
                    await model.markEmpty(api: env.api)
                    env.notifyCargoDataChanged()
                }
            } label: {
                Label("Mark Empty", systemImage: "0.circle")
            }
            .disabled(model.isMarkingEmpty || !env.network.isOnline)
        case .supply:
            Button {
                Task { await handleSupplyToggle() }
            } label: {
                Label(
                    model.isSelectedForRestock ? "Remove from Supply" : "Add to Supply",
                    systemImage: model.isSelectedForRestock ? "cart.fill.badge.minus" : "cart.badge.plus"
                )
            }
            .disabled(model.item == nil || model.isTogglingRestock || !env.network.isOnline)
        }
    }

    private func handleSupplyToggle() async {
        if model.isSelectedForRestock {
            await model.toggleRestock(api: env.api)
        } else {
            showingRestockQuantity = true
        }
    }

    private func handlePromote() async {
        let result = await model.promoteToGalley(api: env.api)
        if result == .capacityExceeded {
            paywallContext = PaywallContext(
                trigger: .capacity,
                resource: "meals",
                current: nil,
                limit: TierLimits.freeMaxMeals
            )
        }
        env.notifyCargoDataChanged()
    }
    private var cargoLoadFailureView: some View {
        VStack(spacing: 16) {
            EmptyStateView(
                icon: "shippingbox",
                title: "Couldn't load item",
                message: model.errorMessage ?? "This item may have been deleted or is unavailable."
            )
            Button("Retry") {
                Task { await model.load(id: itemId, api: env.api) }
            }
            .buttonStyle(SecondaryButtonStyle())
        }
        .padding(24)
    }

    private func header(_ item: CargoItem) -> some View {
        GlassCard {
            VStack(alignment: .leading, spacing: 10) {
                Text(item.name.capitalized).rationTitle()
                HStack {
                    Text(item.domain.capitalized).rationCaption()
                    Spacer()
                    DisplayQuantityLabel(
                        quantity: item.quantity,
                        unit: item.unit,
                        baseQuantity: item.baseQuantity,
                        baseUnit: item.baseUnit,
                        ingredientName: item.name
                    )
                    .rationHeadline()
                }
                statusRow(item)
                if let expires = item.expiresAt {
                    Text("Expires \(expires.formatted(date: .abbreviated, time: .omitted))")
                        .rationCaption()
                        .foregroundStyle(item.status == "expired" ? Theme.danger : Theme.muted)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func statusRow(_ item: CargoItem) -> some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusColor(item.status))
                .frame(width: 8, height: 8)
            Text(item.status.capitalized).rationCaption()
        }
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "fresh": Theme.hyperGreen
        case "expiring": Theme.warning
        case "expired": Theme.danger
        default: Theme.muted
        }
    }

    private func tagsSection(_ tags: [Tag]) -> some View {
        GlassCard {
            VStack(alignment: .leading, spacing: 8) {
                Text("Tags").rationHeadline()
                FlowLayout(spacing: 8) {
                    ForEach(tags) { tag in
                        TelemetryTagChip(tag: tag)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func connectedMealsSection(cargoItem: CargoItem) -> some View {
        let sorted = ConnectedMealsPresentation.sort(model.connectedMeals, by: connectedMealsSort)
        let visible = showAllConnectedMeals ? sorted : Array(sorted.prefix(5))
        let hiddenCount = max(0, sorted.count - 5)

        return GlassCard {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    HStack(spacing: 8) {
                        Circle()
                            .fill(Theme.hyperGreen)
                            .frame(width: 8, height: 8)
                        Text("Connected meals")
                            .rationHeadline()
                    }
                    Spacer()
                    Text(ListCountLabel.format(sorted.count))
                        .rationCaption()
                }

                if sorted.isEmpty {
                    Text("No meals use this ingredient yet.")
                        .rationBody()
                        .foregroundStyle(Theme.muted)
                } else {
                    Menu {
                        Picker("Sort", selection: $connectedMealsSort) {
                            Text("Alphabetical").tag(ConnectedMealsSort.alphabetical)
                            Text("Quantity needed").tag(ConnectedMealsSort.quantityNeeded)
                            Text("Connection type").tag(ConnectedMealsSort.connectionType)
                        }
                    } label: {
                        Label("Sort", systemImage: "arrow.up.arrow.down")
                            .rationCaption()
                            .foregroundStyle(Theme.muted)
                    }

                    ForEach(visible) { meal in
                        connectedMealCard(
                            meal,
                            onHand: cargoItem.quantity,
                            onHandUnit: cargoItem.unit
                        )
                    }

                    if hiddenCount > 0 && !showAllConnectedMeals {
                        Button("Show \(hiddenCount) more") {
                            showAllConnectedMeals = true
                        }
                        .font(Typography.caption())
                        .foregroundStyle(Theme.hyperGreen)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func connectedMealCard(
        _ meal: ConnectedCargoMeal,
        onHand: Double,
        onHandUnit: String
    ) -> some View {
        let isExpanded = expandedMealIds.contains(meal.id) || meal.connectedIngredients.count <= 2

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Button {
                    env.openDeepLink(.meal(id: meal.id))
                } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(MealNameDisplay.text(meal.name)).rationBody()
                        if let description = meal.description, !description.isEmpty, isExpanded {
                            Text(description).rationCaption()
                        }
                    }
                }
                .buttonStyle(.plain)
                Spacer()
                if meal.connectedIngredients.count > 2 {
                    Button {
                        if expandedMealIds.contains(meal.id) {
                            expandedMealIds.remove(meal.id)
                        } else {
                            expandedMealIds.insert(meal.id)
                        }
                    } label: {
                        Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                            .font(Typography.caption())
                            .foregroundStyle(Theme.muted)
                            .frame(width: 44, height: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(isExpanded ? "Collapse ingredients" : "Expand ingredients")
                }
            }

            if !meal.tags.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(meal.tags) { tag in
                        TelemetryTagChip(tag: tag)
                    }
                }
            }

            if isExpanded {
                ForEach(meal.connectedIngredients) { ingredient in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(ingredient.ingredientName.capitalized)
                                .rationBody()
                            Spacer()
                            Text(ConnectedMealsPresentation.coverageLabel(
                                needed: ingredient.quantity,
                                onHand: onHand,
                                unit: ingredient.unit,
                                onHandUnit: onHandUnit,
                                ingredientName: ingredient.ingredientName,
                                mode: env.unitDisplayMode.mode
                            ))
                            .rationCaption()
                            .multilineTextAlignment(.trailing)
                        }
                        Text(ConnectedMealsPresentation.connectionTypeLabel(ingredient.connectionType))
                            .rationCaption()
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(10)
                    .background(Theme.platinum.opacity(0.5))
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
            }
        }
        .padding(.vertical, 4)
    }
}
