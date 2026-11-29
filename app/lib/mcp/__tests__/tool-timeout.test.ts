import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_TOOL_TIMEOUT_MS } from "../constants";
import { err, ok } from "../envelope";
import { type McpToolsEnv, runTool } from "../tool-runtime";
import { completeSupplyListOperationKey } from "../tools/supply";

describe("runTool timeout", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("returns structured timeout when handler exceeds MCP_TOOL_TIMEOUT_MS", async () => {
		const env = {
			__mcp: {
				organizationId: "org-1",
				userId: "user-1",
				scopes: ["mcp:read"],
				authMethod: "api_key",
				apiKeyId: "key-1",
				keyName: "test",
				keyPrefix: "rk_",
				preClaim: false,
			},
			RATION_KV: {
				get: vi.fn(),
				put: vi.fn(),
			},
		} as unknown as McpToolsEnv;

		const pending = runTool(
			env,
			{
				name: "slow_tool",
				scopes: ["mcp:read"],
				rateLimitCategory: null,
				audit: false,
				handler: async () => {
					await new Promise((resolve) =>
						setTimeout(resolve, MCP_TOOL_TIMEOUT_MS + 5_000),
					);
					return ok("slow_tool", { done: true });
				},
			},
			{},
		);

		await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS + 1);
		const envelope = await pending;
		expect(envelope.ok).toBe(false);
		if (!envelope.ok) {
			expect(envelope.error.code).toBe("timeout");
			expect(envelope.error.recoveryHint).toBeTruthy();
		}
	});

	it("returns timeout_ambiguous for mutation timeouts", async () => {
		const env = {
			__mcp: {
				organizationId: "org-1",
				userId: "user-1",
				scopes: ["mcp:nutrition:write"],
				authMethod: "api_key",
				apiKeyId: "key-1",
				keyName: "test",
				keyPrefix: "rk_",
				preClaim: false,
			},
			RATION_KV: {
				get: vi.fn().mockResolvedValue(null),
				put: vi.fn(),
			},
		} as unknown as McpToolsEnv;
		const operationKey = "11111111-1111-4111-8111-111111111111";

		const pending = runTool(
			env,
			{
				name: "log_manifest_intake",
				scopes: ["mcp:nutrition:write"],
				rateLimitCategory: "mcp_write",
				audit: false,
				handler: async () => {
					await new Promise((resolve) =>
						setTimeout(resolve, MCP_TOOL_TIMEOUT_MS + 5_000),
					);
					return ok("log_manifest_intake", { done: true });
				},
			},
			{ operationKey },
		);

		await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS + 1);
		const envelope = await pending;
		expect(envelope.ok).toBe(false);
		if (!envelope.ok) {
			expect(envelope.error.code).toBe("timeout_ambiguous");
			expect(envelope.outcome).toBe("unknown");
			expect(envelope.retryable).toBe(true);
			expect(envelope.operationId).toBe(operationKey);
			expect(envelope.error.recoveryHint).toMatch(/same operationKey/i);
		}
	});

	it("names the derived operationKey on a timeout_ambiguous (Chef 1.12.1 F1)", async () => {
		const env = {
			__mcp: {
				organizationId: "org-1",
				userId: "user-1",
				scopes: ["mcp:supply:write"],
				authMethod: "api_key",
				apiKeyId: "key-1",
				keyName: "test",
				keyPrefix: "rk_",
				preClaim: false,
			},
			RATION_KV: {
				get: vi.fn().mockResolvedValue(null),
				put: vi.fn(),
			},
		} as unknown as McpToolsEnv;
		const itemIds = ["22222222-2222-4222-8222-222222222222"];
		const derived = completeSupplyListOperationKey({ itemIds });

		const pending = runTool(
			env,
			{
				name: "complete_supply_list",
				scopes: ["mcp:supply:write"],
				rateLimitCategory: "mcp_write",
				audit: false,
				operationKeyFor: (args) => completeSupplyListOperationKey(args),
				handler: async () => {
					await new Promise((resolve) =>
						setTimeout(resolve, MCP_TOOL_TIMEOUT_MS + 5_000),
					);
					return ok("complete_supply_list", { done: true });
				},
			},
			{ confirm: true, itemIds },
		);

		await vi.advanceTimersByTimeAsync(MCP_TOOL_TIMEOUT_MS + 1);
		const envelope = await pending;
		expect(envelope.ok).toBe(false);
		if (!envelope.ok) {
			expect(envelope.error.code).toBe("timeout_ambiguous");
			expect(envelope.operationId).toBe(derived);
			expect(envelope.error.details).toMatchObject({ operationKey: derived });
		}
		// Same itemIds in any order → same key; different items → different key.
		expect(completeSupplyListOperationKey({ itemIds: [...itemIds] })).toBe(
			derived,
		);
		expect(
			completeSupplyListOperationKey({
				itemIds: ["33333333-3333-4333-8333-333333333333"],
			}),
		).not.toBe(derived);
		expect(completeSupplyListOperationKey({})).toBeUndefined();
	});

	it("returns handler result when it finishes before timeout", async () => {
		const env = {
			__mcp: {
				organizationId: "org-1",
				userId: "user-1",
				scopes: ["mcp:read"],
				authMethod: "api_key",
				apiKeyId: "key-1",
				keyName: "test",
				keyPrefix: "rk_",
				preClaim: false,
			},
			RATION_KV: {
				get: vi.fn(),
				put: vi.fn(),
			},
		} as unknown as McpToolsEnv;

		const pending = runTool(
			env,
			{
				name: "fast_tool",
				scopes: ["mcp:read"],
				rateLimitCategory: null,
				audit: false,
				handler: async () => ok("fast_tool", { value: 1 }),
			},
			{},
		);

		await vi.advanceTimersByTimeAsync(10);
		const envelope = await pending;
		expect(envelope).toEqual(ok("fast_tool", { value: 1 }));
	});
});

describe("timeout error helper", () => {
	it("builds timeout envelope", () => {
		const envelope = err("x", "timeout", "timed out", {
			recoveryHint: "retry",
		});
		expect(envelope.ok).toBe(false);
		if (!envelope.ok) expect(envelope.error.code).toBe("timeout");
	});
});
