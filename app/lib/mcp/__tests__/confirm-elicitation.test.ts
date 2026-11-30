/**
 * #22b: every tool with its own `confirm` argument, across the real registry
 * (all flags on), asks through a form only on a 2026-07-28 call whose client
 * declared form elicitation. Legacy calls and modern calls without the
 * capability answer as before, and `confirm:true` always skips the form.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { MCP_SCOPES } from "../scopes";
import { registerTools } from "../tools";

vi.mock("~/lib/rate-limiter.server", () => ({
	checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

type Callback = (
	args: Record<string, unknown>,
	call: unknown,
) => Promise<Record<string, unknown>>;

const MODERN_META = "io.modelcontextprotocol/protocolVersion";
const CAPS_META = "io.modelcontextprotocol/clientCapabilities";

function view(
	capabilities?: Record<string, unknown>,
	inputResponses?: Record<string, unknown>,
) {
	if (!capabilities) return { mcpReq: {} };
	return {
		mcpReq: {
			envelope: { [MODERN_META]: "2026-07-28", [CAPS_META]: capabilities },
			...(inputResponses ? { inputResponses } : {}),
		},
	};
}

const FORM = { elicitation: { form: {} } };

async function registeredCallbacks(): Promise<Map<string, Callback>> {
	const server = new McpServer({ name: "confirm-test", version: "0" });
	const callbacks = new Map<string, Callback>();
	const original = server.registerTool.bind(server);
	vi.spyOn(server, "registerTool").mockImplementation(((
		name: string,
		config: never,
		cb: Callback,
	) => {
		callbacks.set(name, cb);
		return original(name, config, cb as never);
	}) as never);
	await registerTools(server, {
		FLAGS: { getBooleanValue: async () => true },
		RATION_KV: {},
		__mcp: {
			organizationId: "org-1",
			userId: "user-1",
			apiKeyId: "key-1",
			scopes: [...MCP_SCOPES],
			authMethod: "api_key",
		},
	} as never);
	return callbacks;
}

/** The plan's 14 confirm tools (#29 note, section 3). */
const CONFIRM_TOOLS = [
	"clear_active_meals",
	"clear_health_export",
	"clear_manifest_intake",
	"clear_nutrition_goal",
	"clear_nutrition_match",
	"commit_manifest_plan",
	"complete_supply_list",
	"delete_meal",
	"delete_saved_food",
	"import_inventory_csv",
	"remove_cargo_item",
	"save_diary_food_to_kitchen",
	"set_health_export",
	"void_diary_food",
];

describe("confirm tools and form elicitation", () => {
	it("exactly the confirm tools ask on a modern call with form elicitation", async () => {
		const callbacks = await registeredCallbacks();
		const asking: string[] = [];
		for (const [name, cb] of callbacks) {
			const reply = await cb({}, view(FORM));
			if (reply.resultType === "input_required") asking.push(name);
		}
		expect(asking.sort()).toEqual(CONFIRM_TOOLS);
	});

	it.each(CONFIRM_TOOLS)(
		"%s: no form without the capability, on legacy, or with confirm:true",
		async (name) => {
			const cb = (await registeredCallbacks()).get(name);
			if (!cb) throw new Error(`${name} is not registered`);
			for (const call of [
				view(),
				view({}),
				view({ elicitation: { url: {} } }),
			]) {
				const reply = await cb({}, call);
				expect(reply.resultType).not.toBe("input_required");
				expect(reply.isError).toBe(true);
			}
			const legacy = await cb({}, view());
			expect(legacy).not.toHaveProperty("_meta");
			const confirmed = await cb({ confirm: true }, view(FORM));
			expect(confirmed.resultType).not.toBe("input_required");
		},
	);

	it.each(CONFIRM_TOOLS)(
		"%s: decline changes nothing; accept runs the tool",
		async (name) => {
			const cb = (await registeredCallbacks()).get(name);
			if (!cb) throw new Error(`${name} is not registered`);
			const declined = await cb(
				{},
				view(FORM, { confirm: { action: "decline" } }),
			);
			const body = declined.structuredContent as {
				error: { code: string };
				outcome: string;
			};
			expect(body.error.code).toBe("consent_required");
			expect(body.outcome).toBe("no_effect");

			const accepted = await cb(
				{},
				view(FORM, {
					confirm: { action: "accept", content: { confirm: true } },
				}),
			);
			expect(accepted.resultType).not.toBe("input_required");
			const acceptedBody = accepted.structuredContent as {
				error?: { code: string; details?: { field?: string } };
			};
			// Accept reaches the tool: whatever it answers, it is not the confirm
			// refusal or the decline.
			expect(acceptedBody.error?.code).not.toBe("consent_required");
			expect(acceptedBody.error?.details?.field).not.toBe("confirm");
		},
	);
});
