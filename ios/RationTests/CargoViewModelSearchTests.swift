import XCTest
@testable import Ration

final class CargoViewModelSearchTests: XCTestCase {
    @MainActor
    override func tearDown() {
        CargoViewModel.searchDebounceNanosecondsForTesting = nil
        super.tearDown()
    }

    @MainActor
    func testEditingSubmittedSearchRestoresLocalInventoryProjection() async throws {
        let organizationId = "org-search-\(UUID().uuidString)"
        let snapshots = SnapshotStore()
        defer { Task { await snapshots.clear(domain: SnapshotDomain.cargo, organizationId: organizationId) } }
        let page = try decodePage()
        await snapshots.save(page, domain: SnapshotDomain.cargo, organizationId: organizationId)

        let auth = AuthManager()
        let api = RationAPI(client: APIClient(auth: auth))
        let model = CargoViewModel()
        await model.reload(
            api: api,
            snapshots: snapshots,
            online: false,
            organizationId: organizationId
        )

        model.filters.search = "salt"
        model.applyClientFilters()
        model.applyRemoteSearchResults([])
        model.filters.search = ""
        model.applyClientFilters()

        guard case let .inventory(items) = model.listContent else {
            return XCTFail("Expected inventory after editing remote search")
        }
        XCTAssertEqual(items.map(\.name), ["salt", "pepper"])
        XCTAssertEqual(model.total, 2)
    }

    @MainActor
    func testRemoteSearchActiveRequiresTwoCharacters() {
        let model = CargoViewModel()
        model.filters.search = "s"
        XCTAssertFalse(model.isRemoteSearchActive)
        model.filters.search = "sa"
        XCTAssertTrue(model.isRemoteSearchActive)
    }

    @MainActor
    func testSingleCharacterSearchUsesClientFilterWithoutSearchingFlag() async throws {
        let organizationId = "org-search-\(UUID().uuidString)"
        let snapshots = SnapshotStore()
        defer { Task { await snapshots.clear(domain: SnapshotDomain.cargo, organizationId: organizationId) } }
        let page = try decodePage()
        await snapshots.save(page, domain: SnapshotDomain.cargo, organizationId: organizationId)

        let auth = AuthManager()
        let api = RationAPI(client: APIClient(auth: auth))
        let model = CargoViewModel()
        await model.reload(
            api: api,
            snapshots: snapshots,
            online: false,
            organizationId: organizationId
        )

        model.filters.search = "s"
        model.handleSearchChange(
            api: api,
            snapshots: snapshots,
            online: true,
            organizationId: organizationId
        )

        XCTAssertFalse(model.isSearching)
        guard case let .inventory(items) = model.listContent else {
            return XCTFail("Expected client-filtered inventory")
        }
        XCTAssertEqual(items.map(\.name), ["salt"])
    }

    /// The remote lookup runs against a stubbed `/search` that holds its reply until the
    /// test releases it, so the flag is read while the request is in flight and again after
    /// the search task finishes. No wall-clock guess about how long the lookup takes.
    @MainActor
    func testDebouncedSearchSetsSearchingFlagDuringRemoteLookup() async throws {
        CargoViewModel.searchDebounceNanosecondsForTesting = 1_000_000
        HeldSearchURLProtocol.reset()
        defer { HeldSearchURLProtocol.release() }
        let organizationId = "org-search-\(UUID().uuidString)"
        let snapshots = SnapshotStore()
        defer { Task { await snapshots.clear(domain: SnapshotDomain.cargo, organizationId: organizationId) } }
        let page = try decodePage()
        await snapshots.save(page, domain: SnapshotDomain.cargo, organizationId: organizationId)

        let session = HeldSearchURLProtocol.makeSession()
        let auth = AuthManager(urlSession: session)
        auth.adopt(TokenPair(accessToken: "access-1", refreshToken: "refresh-1", expiresIn: 3600))
        let api = RationAPI(client: APIClient(auth: auth, session: session))
        let model = CargoViewModel()
        await model.reload(
            api: api,
            snapshots: snapshots,
            online: false,
            organizationId: organizationId
        )

        model.filters.search = "salt"
        model.handleSearchChange(
            api: api,
            snapshots: snapshots,
            online: true,
            organizationId: organizationId
        )
        XCTAssertFalse(model.isSearching, "The debounce has not fired yet")

        let deadline = Date().addingTimeInterval(5)
        while HeldSearchURLProtocol.requestCount == 0, Date() < deadline {
            try await Task.sleep(nanoseconds: 2_000_000)
        }
        XCTAssertEqual(HeldSearchURLProtocol.requestCount, 1, "The remote search never started")
        XCTAssertTrue(model.isSearching, "isSearching should be true while /search is in flight")

        HeldSearchURLProtocol.release()
        await model.waitForSearchForTesting()

        XCTAssertFalse(model.isSearching)
        guard case let .search(results) = model.listContent else {
            return XCTFail("Expected remote search results after the lookup")
        }
        XCTAssertTrue(results.isEmpty)
    }

    private func decodePage() throws -> CargoPage {
        let json = """
        {
          "items": [
            {
              "id": "cargo-salt",
              "organizationId": "org-search",
              "name": "salt",
              "quantity": 1,
              "unit": "box",
              "domain": "food",
              "tags": [],
              "status": "stable",
              "expiresAt": null,
              "createdAt": "2026-01-01T00:00:00Z",
              "updatedAt": "2026-01-01T00:00:00Z"
            },
            {
              "id": "cargo-pepper",
              "organizationId": "org-search",
              "name": "pepper",
              "quantity": 1,
              "unit": "jar",
              "domain": "food",
              "tags": [],
              "status": "stable",
              "expiresAt": null,
              "createdAt": "2026-01-01T00:00:00Z",
              "updatedAt": "2026-01-01T00:00:00Z"
            }
          ],
          "nextCursor": "cursor-2",
          "total": 2,
          "activeCargoIds": []
        }
        """.data(using: .utf8)!
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try decoder.decode(CargoPage.self, from: json)
    }
}

/// Answers `/search` with an empty result, but only after `release()`. Any other request fails.
private final class HeldSearchURLProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var held: [(HeldSearchURLProtocol, Thread)] = []
    private static var released = false
    private static var count = 0

    static var requestCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }

    static func reset() {
        lock.lock()
        held = []
        released = false
        count = 0
        lock.unlock()
    }

    static func release() {
        lock.lock()
        released = true
        let waiting = held
        held = []
        lock.unlock()
        for (pending, thread) in waiting {
            pending.perform(#selector(HeldSearchURLProtocol.finish), on: thread, with: nil, waitUntilDone: false)
        }
    }

    static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [HeldSearchURLProtocol.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard request.url?.path.hasSuffix("/search") == true else {
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        Self.lock.lock()
        Self.count += 1
        let answerNow = Self.released
        if !answerNow {
            Self.held.append((self, Thread.current))
        }
        Self.lock.unlock()
        if answerNow {
            finish()
        }
    }

    override func stopLoading() {
        Self.lock.lock()
        Self.held.removeAll { $0.0 === self }
        Self.lock.unlock()
    }

    @objc private func finish() {
        guard let url = request.url,
              let response = HTTPURLResponse(
                  url: url,
                  statusCode: 200,
                  httpVersion: nil,
                  headerFields: ["Content-Type": "application/json"]
              )
        else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"results":[]}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
