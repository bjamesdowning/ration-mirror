import XCTest
@testable import Ration

@MainActor
final class AskCoordinatorTests: XCTestCase {
    func testDraftIsPreservedWithinOrganization() {
        let coordinator = AskCoordinator()
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = "Plan dinner"

        let didChange = coordinator.scopeDraft(to: "org-1")

        XCTAssertEqual(coordinator.draft, "Plan dinner")
        XCTAssertFalse(didChange)
    }

    func testDraftClearsWhenOrganizationChanges() {
        let coordinator = AskCoordinator()
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = "Private org prompt"

        let didChange = coordinator.scopeDraft(to: "org-2")

        XCTAssertEqual(coordinator.draft, "")
        XCTAssertTrue(didChange)
    }

    // MARK: - Commit on tap (#40)

    func testFailedSendRestoresTheTextWhenTheComposerIsStillEmpty() async {
        let socket = CoordinatorTestSocket()
        socket.connectError = CoordinatorTestSocketError()
        let coordinator = AskCoordinator(model: AskViewModel(socket: socket))
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = ""

        let accepted = await send("Plan dinner", via: coordinator)

        XCTAssertFalse(accepted)
        XCTAssertEqual(coordinator.draft, "Plan dinner")
        XCTAssertTrue(coordinator.model.messages.isEmpty)
    }

    func testFailedSendKeepsADraftTypedWhileItWasInFlight() async {
        let socket = CoordinatorTestSocket()
        socket.connectError = CoordinatorTestSocketError()
        let coordinator = AskCoordinator(model: AskViewModel(socket: socket))
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = "Something new"

        let accepted = await send("Plan dinner", via: coordinator)

        XCTAssertFalse(accepted)
        XCTAssertEqual(coordinator.draft, "Something new")
    }

    func testAcceptedSendLeavesTheClearedComposerEmpty() async {
        let coordinator = AskCoordinator(model: AskViewModel(socket: CoordinatorTestSocket()))
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = ""

        let accepted = await send("Plan dinner", via: coordinator)

        XCTAssertTrue(accepted)
        XCTAssertEqual(coordinator.draft, "")
        XCTAssertEqual(coordinator.model.messages.map(\.content), ["Plan dinner"])
    }

    func testAcceptedSendAfterConsentClearsTheTextLeftInTheComposer() async {
        let coordinator = AskCoordinator(model: AskViewModel(socket: CoordinatorTestSocket()))
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = "Plan dinner "

        let accepted = await send("Plan dinner", via: coordinator)

        XCTAssertTrue(accepted)
        XCTAssertEqual(coordinator.draft, "")
    }

    func testOrganizationChangeDoesNotRestoreTheText() async {
        let socket = CoordinatorTestSocket()
        socket.connectError = CoordinatorTestSocketError()
        let coordinator = AskCoordinator(model: AskViewModel(socket: socket))
        coordinator.scopeDraft(to: "org-1")
        coordinator.draft = ""

        let accepted = await send("Private org prompt", via: coordinator, organizationId: "org-2")

        XCTAssertFalse(accepted)
        XCTAssertEqual(coordinator.draft, "")
    }

    private func send(
        _ text: String,
        via coordinator: AskCoordinator,
        organizationId: String = "org-1"
    ) async -> Bool {
        let auth = AuthManager()
        return await coordinator.sendFromSheet(
            text,
            api: RationAPI(client: APIClient(auth: auth)),
            auth: auth,
            organizationId: organizationId,
            snapshots: SnapshotStore()
        )
    }
}

private struct CoordinatorTestSocketError: Error {}

@MainActor
private final class CoordinatorTestSocket: AskSocketClient {
    var conversationId = "coordinator-test-conversation"
    var connectError: Error?

    func events() -> AsyncStream<CopilotStreamEvent> {
        AsyncStream { _ in }
    }

    func connect() async throws {
        if let connectError { throw connectError }
    }

    func send(_ messages: [CopilotMessage], modelPreset: String) async throws -> String {
        "request-1"
    }

    func approve(_ approvalId: String, approved: Bool) async throws {}

    func cancel(requestIds: [String]) async throws {}

    func newConversation() {
        conversationId = "new-coordinator-test-conversation"
    }

    func disconnect() {}
}
