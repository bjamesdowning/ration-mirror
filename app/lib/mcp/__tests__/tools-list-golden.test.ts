import { describe, expect, it } from "vitest";
import { listToolsForEnv } from "../tools-fingerprint";

/**
 * Golden copy of every schema in `tools/list` (Phase 6, #22).
 *
 * The SDK v2 swap must not change what a client sees: names, titles,
 * descriptions, input and output schemas and annotations stay byte for byte
 * the same, with flags off and with every flag on. A deliberate change to a
 * tool updates these files in the same commit (`vitest -u`), so the diff
 * shows exactly what clients will see.
 */
function envWithFlags(on: boolean) {
	return {
		FLAGS: { getBooleanValue: async () => on },
		__mcp: {},
	} as never;
}

describe("tools/list golden schemas", () => {
	it("flags off: unchanged", async () => {
		const tools = await listToolsForEnv(envWithFlags(false));
		await expect(`${JSON.stringify(tools, null, "\t")}\n`).toMatchFileSnapshot(
			"./__golden__/tools-list.flags-off.json",
		);
	});

	it("all flags on: unchanged", async () => {
		const tools = await listToolsForEnv(envWithFlags(true));
		await expect(`${JSON.stringify(tools, null, "\t")}\n`).toMatchFileSnapshot(
			"./__golden__/tools-list.flags-on.json",
		);
	});
});

describe("complete_supply_list operationKey (carry-over item 1)", () => {
	// Chef saw operationKey accepted but not published. On main 7513afab it is
	// already in the listed schema, so this guards it rather than fixing it.
	it.each([false, true])("is a listed optional UUID (flags %s)", async (on) => {
		const tools = (await listToolsForEnv(envWithFlags(on))) as Array<{
			name: string;
			inputSchema: {
				properties?: Record<string, { type?: string; format?: string }>;
				required?: string[];
			};
		}>;
		const tool = tools.find((t) => t.name === "complete_supply_list");
		expect(tool?.inputSchema.properties?.operationKey).toMatchObject({
			type: "string",
			format: "uuid",
		});
		expect(tool?.inputSchema.required ?? []).not.toContain("operationKey");
	});
});
