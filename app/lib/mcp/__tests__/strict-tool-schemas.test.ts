/**
 * ChatGPT-strict tool schemas (#33). Walks the real `tools/list` reply from the
 * MCP server (same SDK conversion clients see) and fails on constructs strict
 * clients reject: `$ref`, `$defs`, `definitions`, `allOf`, and any `anyOf` /
 * `oneOf` in an input schema that is not exactly `[primitive, null]`.
 * Output schemas get the same `$ref` / `$defs` / `definitions` / `allOf` ban;
 * their only unions are nullable envelopes (`[object, null]`).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { registerTools } from "../tools";

const PRIMITIVES = new Set(["string", "number", "integer", "boolean"]);
const BANNED_KEYS = ["$ref", "$defs", "definitions", "allOf"] as const;

type Mode = "input" | "output";

function findStrictSchemaViolations(
	node: unknown,
	path: string,
	mode: Mode,
	out: string[] = [],
): string[] {
	if (Array.isArray(node)) {
		node.forEach((child, i) => {
			findStrictSchemaViolations(child, `${path}[${i}]`, mode, out);
		});
		return out;
	}
	if (!node || typeof node !== "object") return out;
	const record = node as Record<string, unknown>;
	for (const key of BANNED_KEYS) {
		if (key in record) out.push(`${path}.${key}`);
	}
	for (const key of ["anyOf", "oneOf"] as const) {
		if (!(key in record)) continue;
		const branches = (record[key] ?? []) as Array<Record<string, unknown>>;
		const hasNull = branches.some((b) => b?.type === "null");
		const others = branches.filter((b) => b?.type !== "null");
		const ok =
			branches.length === 2 &&
			hasNull &&
			others.length === 1 &&
			(mode === "output" || PRIMITIVES.has(String(others[0]?.type)));
		if (!ok) out.push(`${path}.${key}`);
	}
	for (const [key, value] of Object.entries(record)) {
		findStrictSchemaViolations(value, `${path}.${key}`, mode, out);
	}
	return out;
}

async function listTools() {
	const server = new McpServer({ name: "strict-schema-test", version: "0" });
	const env = {
		FLAGS: { getBooleanValue: async () => true },
		__mcp: {},
	} as never;
	await registerTools(server, env);
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const client = new Client({ name: "strict-schema-client", version: "0" });
	await client.connect(clientSide);
	const { tools } = await client.listTools();
	await client.close();
	return tools;
}

describe("tools/list is ChatGPT-strict", () => {
	it("has no $ref/$defs/definitions/allOf and only [primitive, null] anyOf in input schemas", async () => {
		const tools = await listTools();
		expect(tools.length).toBeGreaterThan(50);
		const violations = tools.flatMap((tool) =>
			findStrictSchemaViolations(tool.inputSchema, tool.name, "input"),
		);
		expect(violations).toEqual([]);
	});

	it("has no $ref/$defs/definitions/allOf in output schemas", async () => {
		const tools = await listTools();
		const violations = tools.flatMap((tool) =>
			findStrictSchemaViolations(tool.outputSchema, tool.name, "output"),
		);
		expect(violations).toEqual([]);
	});

	it("publishes a flat per-100 g Cargo nutrition object", async () => {
		const tools = await listTools();
		for (const name of ["add_cargo_item", "update_cargo_item"]) {
			const tool = tools.find((t) => t.name === name);
			const schema = tool?.inputSchema as
				| { properties?: Record<string, { properties?: object }> }
				| undefined;
			const nutrition = schema?.properties?.nutrition;
			const keys = Object.keys(nutrition?.properties ?? {});
			expect(keys).toEqual(
				expect.arrayContaining([
					"energyKcal",
					"proteinG",
					"fatG",
					"carbsG",
					"fiberG",
					"sugarG",
					"satFatG",
					"sodiumMg",
					"saltG",
				]),
			);
			expect(keys).not.toContain("perServing");
			expect(keys).not.toContain("per100g");
		}
	});

	it("the walker flags what it should", () => {
		expect(
			findStrictSchemaViolations(
				{
					properties: { a: { anyOf: [{ type: "object" }, { type: "null" }] } },
				},
				"t",
				"input",
			),
		).toEqual(["t.properties.a.anyOf"]);
		expect(
			findStrictSchemaViolations(
				{
					properties: { a: { anyOf: [{ type: "string" }, { type: "null" }] } },
				},
				"t",
				"input",
			),
		).toEqual([]);
		expect(
			findStrictSchemaViolations({ definitions: {}, allOf: [] }, "t", "input"),
		).toEqual(["t.definitions", "t.allOf"]);
	});
});
