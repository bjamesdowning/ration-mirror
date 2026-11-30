/**
 * v1.13.1 finding 3: one confirm contract for every destructive tool.
 *
 * The destructive tools are read from the real registry (all flags on and
 * all flags off), not from a hand list, so a new destructive tool cannot
 * skip the contract:
 * - annotations destructiveHint true, readOnlyHint false (also listed);
 * - the same optional `confirm` argument and the same description sentence;
 * - without confirm:true: `confirmation_required`, details.field "confirm",
 *   a recoveryHint, outcome no_effect, and the tool does not run;
 * - on a 2026-07-28 call whose client declared form elicitation: an
 *   `input_required` form; decline is `consent_required`, accept runs it.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { MCP_SCOPES } from "../scopes";
import {
	CONFIRM_ARG_DESCRIPTION,
	CONFIRM_DESCRIPTION_SENTENCE,
} from "../tool-runtime";
import { registerTools } from "../tools";
import { listToolsForEnv } from "../tools-fingerprint";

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

type Registered = {
	cb: Callback;
	config: {
		description?: string;
		inputSchema?: Record<string, { safeParse: (v: unknown) => unknown }>;
		annotations?: Record<string, unknown>;
	};
};

async function registered(flagsOn = true): Promise<Map<string, Registered>> {
	const server = new McpServer({ name: "confirm-test", version: "0" });
	const tools = new Map<string, Registered>();
	const original = server.registerTool.bind(server);
	vi.spyOn(server, "registerTool").mockImplementation(((
		name: string,
		config: Registered["config"],
		cb: Callback,
	) => {
		tools.set(name, { cb, config });
		return original(name, config as never, cb as never);
	}) as never);
	await registerTools(server, {
		FLAGS: { getBooleanValue: async () => flagsOn },
		RATION_KV: {},
		__mcp: {
			organizationId: "org-1",
			userId: "user-1",
			apiKeyId: "key-1",
			scopes: [...MCP_SCOPES],
			authMethod: "api_key",
		},
	} as never);
	return tools;
}

function destructiveNames(tools: Map<string, Registered>): string[] {
	return [...tools]
		.filter(([, t]) => t.config.annotations?.destructiveHint === true)
		.map(([name]) => name)
		.sort();
}

type Body = {
	error?: {
		code: string;
		details?: { field?: string };
		recoveryHint?: string;
	};
	outcome?: string;
};

const all = await registered(true);
const DESTRUCTIVE = destructiveNames(all);

describe("destructive tool confirm contract (v1.13.1 finding 3)", () => {
	it("finds the destructive tools in the registry", () => {
		// A floor, not the list: the list comes from the registry.
		for (const name of [
			"delete_meal",
			"remove_cargo_item",
			"remove_meal_plan_entry",
			"remove_supply_item",
			"void_diary_food",
			"clear_active_meals",
			"apply_inventory_remove",
		]) {
			expect(DESTRUCTIVE).toContain(name);
		}
	});

	it("every delete, remove, void or clear tool is destructive", () => {
		const named = [...all.keys()].filter((n) =>
			/^(delete|remove|void|clear)_/.test(n),
		);
		expect(named.length).toBeGreaterThan(8);
		expect(named.filter((n) => !DESTRUCTIVE.includes(n))).toEqual([]);
	});

	it("the flags-off registry follows the same rule", async () => {
		const off = await registered(false);
		for (const name of destructiveNames(off)) {
			expect(DESTRUCTIVE).toContain(name);
		}
	});

	it("only destructive tools take confirm or ask with a form", async () => {
		const asking: string[] = [];
		const withConfirm: string[] = [];
		for (const [name, t] of all) {
			if (t.config.inputSchema && "confirm" in t.config.inputSchema) {
				withConfirm.push(name);
			}
			const reply = await t.cb({}, view(FORM));
			if (reply.resultType === "input_required") asking.push(name);
		}
		expect(asking.sort()).toEqual(DESTRUCTIVE);
		expect(withConfirm.sort()).toEqual(DESTRUCTIVE);
	});

	it.each(DESTRUCTIVE)("%s: annotations and wording", (name) => {
		const { config } = all.get(name) as Registered;
		expect(config.annotations).toMatchObject({
			destructiveHint: true,
			readOnlyHint: false,
		});
		expect(config.description?.endsWith(CONFIRM_DESCRIPTION_SENTENCE)).toBe(
			true,
		);
		// Said once, by the shared sentence.
		expect(config.description?.split("confirm:true").length).toBe(2);
	});

	it.each([false, true])(
		"tools/list shows the contract (flags %s)",
		async (on) => {
			const listed = (await listToolsForEnv({
				FLAGS: { getBooleanValue: async () => on },
				__mcp: {},
			} as never)) as Array<{
				name: string;
				annotations?: Record<string, unknown>;
				inputSchema: {
					properties?: Record<string, Record<string, unknown>>;
					required?: string[];
				};
			}>;
			for (const tool of listed.filter((t) => DESTRUCTIVE.includes(t.name))) {
				expect(tool.annotations).toMatchObject({
					destructiveHint: true,
					readOnlyHint: false,
				});
				expect(tool.inputSchema.properties?.confirm).toEqual({
					type: "boolean",
					description: CONFIRM_ARG_DESCRIPTION,
				});
				expect(tool.inputSchema.required ?? []).not.toContain("confirm");
			}
		},
	);

	it.each(DESTRUCTIVE)(
		"%s: one needs-confirm reply without confirm:true",
		async (name) => {
			const { cb } = all.get(name) as Registered;
			for (const [args, call] of [
				[{}, view()],
				[{ confirm: false }, view()],
				[{}, view({})],
				[{}, view({ elicitation: { url: {} } })],
				[{ confirm: false }, view(FORM, { confirm: { action: "decline" } })],
			] as const) {
				const reply = await cb({ ...args }, call);
				expect(reply.resultType).not.toBe("input_required");
				expect(reply.isError).toBe(true);
				const body = reply.structuredContent as Body;
				if (body.error?.code === "consent_required") continue;
				expect(body.error?.code).toBe("confirmation_required");
				expect(body.error?.details?.field).toBe("confirm");
				expect(body.error?.recoveryHint).toContain("confirm:true");
				expect(body.outcome).toBe("no_effect");
			}
			const legacy = await cb({}, view());
			expect(legacy).not.toHaveProperty("_meta");
			const confirmed = await cb({ confirm: true }, view(FORM));
			expect(confirmed.resultType).not.toBe("input_required");
			expect((confirmed.structuredContent as Body).error?.code).not.toBe(
				"confirmation_required",
			);
		},
	);

	it.each(DESTRUCTIVE)(
		"%s: form decline changes nothing; accept runs the tool",
		async (name) => {
			const { cb } = all.get(name) as Registered;
			const declined = await cb(
				{},
				view(FORM, { confirm: { action: "decline" } }),
			);
			const body = declined.structuredContent as Body;
			expect(body.error?.code).toBe("consent_required");
			expect(body.outcome).toBe("no_effect");

			const accepted = await cb(
				{},
				view(FORM, {
					confirm: { action: "accept", content: { confirm: true } },
				}),
			);
			expect(accepted.resultType).not.toBe("input_required");
			const acceptedBody = accepted.structuredContent as Body;
			// Accept reaches the tool: whatever it answers, it is not the confirm
			// refusal or the decline.
			expect(acceptedBody.error?.code).not.toBe("consent_required");
			expect(acceptedBody.error?.code).not.toBe("confirmation_required");
		},
	);
});
