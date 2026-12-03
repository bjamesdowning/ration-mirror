import SwiftUI

struct CargoFormView: View {
    enum Mode {
        case create
        case edit(CargoItem)
    }

    @Environment(AppEnvironment.self) private var env
    @Environment(\.dismiss) private var dismiss

    let mode: Mode
    var onSaved: () async -> Void = {}

    @State private var name: String
    @State private var quantity: String
    @State private var unit: String
    @State private var domain: String
    @State private var tags: [String]
    @State private var hasExpiry: Bool
    @State private var expiresAt: Date
    @State private var nutrition: NutritionSnapshot?
    /// True only after the user edits a macro field — omit nutrition on save otherwise
    /// so qty/unit changes density-scale server-side (web `nutritionEdited` parity).
    @State private var nutritionEdited = false
    @State private var tagSuggestions: [String] = []
    @State private var isSaving = false
    @State private var errorMessage: String?
    @State private var quantityError: String?
    @State private var pendingMerge: CargoMergeCandidate?
    @State private var showMergePrompt = false
    @State private var paywallContext: PaywallContext?
    @FocusState private var focusedField: Field?

    private enum Field: Hashable {
        case name
    }

    private var isEditing: Bool {
        if case .edit = mode { return true }
        return false
    }

    init(mode: Mode, onSaved: @escaping () async -> Void = {}) {
        self.mode = mode
        self.onSaved = onSaved

        switch mode {
        case .create:
            _name = State(initialValue: "")
            _quantity = State(initialValue: "1")
            _unit = State(initialValue: "unit")
            _domain = State(initialValue: CargoDomain.food.rawValue)
            _tags = State(initialValue: [])
            _hasExpiry = State(initialValue: false)
            _expiresAt = State(initialValue: Date().addingTimeInterval(60 * 60 * 24 * 7))
            _nutrition = State(initialValue: nil)
        case let .edit(item):
            _name = State(initialValue: item.name)
            _quantity = State(initialValue: String(item.quantity))
            _unit = State(initialValue: item.unit)
            _domain = State(initialValue: item.domain)
            _tags = State(initialValue: item.tagSlugs)
            _hasExpiry = State(initialValue: item.expiresAt != nil)
            _expiresAt = State(initialValue: item.expiresAt ?? Date())
            _nutrition = State(initialValue: item.nutrition)
        }
    }

    private var navigationTitle: String {
        switch mode {
        case .create: "Add cargo"
        case .edit: "Edit Cargo"
        }
    }

    private var nutritionPayload: NutritionSnapshot? {
        switch mode {
        case .create:
            return nutrition
        case .edit:
            return CargoNutritionPayload.forEdit(current: nutrition, nutritionEdited: nutritionEdited)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Item") {
                    TextField("Name", text: $name)
                        .focused($focusedField, equals: .name)
                    QuantityStringStepperField(
                        text: $quantity,
                        unit: unit,
                        allowZero: isEditing
                    )
                    UnitPicker(units: RationUnits.cargoEdit, selection: $unit)
                    if let quantityError {
                        Text(quantityError)
                            .font(Typography.caption())
                            .foregroundStyle(Theme.warning)
                            .accessibilityLabel(quantityError)
                    }
                    Picker("Domain", selection: $domain) {
                        ForEach(CargoDomain.allCases, id: \.self) { d in
                            Text(d.label).tag(d.rawValue)
                        }
                    }
                    TagChipEditor(tags: $tags, suggestions: tagSuggestions)
                }

                Section {
                    Toggle("Has expiry date", isOn: $hasExpiry)
                    if hasExpiry {
                        DatePicker("Expires", selection: $expiresAt, displayedComponents: .date)
                    }
                }

                NutritionEditorSection(nutrition: $nutrition, nutritionEdited: $nutritionEdited, unit: unit)

                if let errorMessage {
                    Section { ErrorBanner(message: errorMessage) }
                }
            }
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(isSaving || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .task {
                if let response = try? await env.api.cargoTags() {
                    tagSuggestions = response.tags
                }
            }
            .rationFormKeyboardToolbar { focusedField = nil }
            .sheet(item: $paywallContext) { ctx in
                PaywallView(context: ctx)
            }
            .confirmationDialog(
                CargoMergePrompt.title,
                isPresented: $showMergePrompt,
                titleVisibility: .visible
            ) {
                Button(CargoMergePrompt.addToExistingTitle) {
                    Task { await save(choice: .merge) }
                }
                Button(CargoMergePrompt.createNewTitle) {
                    Task { await save(choice: .createNew) }
                }
                Button("Cancel", role: .cancel) {
                    pendingMerge = nil
                }
            } message: {
                if let pendingMerge {
                    Text(CargoMergePrompt.message(for: pendingMerge))
                }
            }
        }
    }

    @MainActor
    private func save(choice: CargoMergeChoice? = nil) async {
        errorMessage = nil
        quantityError = nil
        let qty: Double
        let allowZero: Bool
        if case .edit = mode {
            allowZero = true
        } else {
            allowZero = false
        }
        switch QuantityValidation.validate(quantity, allowZero: allowZero) {
        case let .valid(value):
            qty = value
        case let .invalid(message):
            quantityError = message
            return
        }
        let candidate = pendingMerge
        if choice == nil {
            pendingMerge = nil
            showMergePrompt = false
        }
        isSaving = true
        defer { isSaving = false }

        do {
            switch mode {
            case .create:
                var body = CreateCargoRequest(
                    name: name,
                    quantity: qty,
                    unit: unit.isEmpty ? "unit" : unit,
                    domain: domain,
                    tags: tags,
                    expiresAt: hasExpiry ? expiresAt : nil,
                    nutrition: nutritionPayload
                )
                switch choice {
                case .merge:
                    guard let candidate else {
                        errorMessage = "Could not merge with an existing item."
                        return
                    }
                    body.mergeChoice = "merge"
                    body.mergeTargetId = candidate.id
                case .createNew:
                    body.mergeChoice = "new"
                case nil:
                    break
                }
                switch try await env.api.createCargo(body) {
                case .saved:
                    pendingMerge = nil
                    showMergePrompt = false
                case let .mergeCandidate(match):
                    pendingMerge = match
                    showMergePrompt = true
                    return
                }
            case let .edit(item):
                _ = try await env.api.updateCargo(
                    id: item.id,
                    UpdateCargoRequest(
                        name: name,
                        quantity: qty,
                        unit: unit,
                        domain: domain,
                        tags: tags,
                        expiresAt: hasExpiry ? .set(expiresAt) : .clear,
                        nutrition: nutritionPayload
                    )
                )
            }
            Haptics.light()
            await onSaved()
            dismiss()
        } catch let error as APIError {
            if case .create = mode,
               let ctx = CapacityUpgrade.context(
                   from: error,
                   isCrewMember: env.session.isCrewMember
               ) {
                paywallContext = ctx
            } else if error.code == "invalid_merge_target" {
                errorMessage = "Could not merge with an existing item."
            } else {
                errorMessage = error.errorDescription
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
