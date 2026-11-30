/**
 * What an MCP client sees in `tools/list`, and how arguments reach a handler
 * (Phase 5: #17, #18, #21).
 *
 * - Arguments are checked inside the tool (`registerSharedMcpTool`), so a bad
 *   argument comes back as an `invalid_input` tool result naming the field,
 *   not as a JSON-RPC -32602 that many clients never show the model (#17).
 * - `tools/list` is sorted by name, leaves out tools that are switched off for
 *   this caller, and drops JSON Schema noise that does not change meaning (#18,
 *   #21). Hidden tools stay callable, so a client with a cached list still gets
 *   a readable `feature_disabled` result rather than "tool not found".
 */
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { toJSONSchema, type ZodType } from "zod";

/** Decides, per caller, whether a tool is listed. Errors count as "listed". */
export type McpToolListedWhen = () => Promise<boolean>;

type SurfaceEntry = {
	tool: RegisteredTool;
	listedWhen?: McpToolListedWhen;
};

const surfaces = new WeakMap<McpServer, Map<string, SurfaceEntry>>();
const relaxedServers = new WeakSet<object>();

type ValidateToolInput = (
	tool: RegisteredTool,
	args: unknown,
	toolName: string,
) => Promise<unknown>;

/**
 * Let arguments through the SDK's own schema check, so the tool can return a
 * readable `invalid_input` result instead. The SDK's element-count limit still
 * applies. Patched per server instance, not on the SDK prototype.
 */
export function enableHandlerSideInputValidation(server: McpServer): void {
	if (relaxedServers.has(server)) return;
	const target = server as unknown as { validateToolInput?: ValidateToolInput };
	const original = target.validateToolInput;
	// Test doubles have no SDK internals; workers/mcp.ts asserts the real one.
	if (typeof original !== "function") return;
	const bound = original.bind(server);
	target.validateToolInput = async (tool, args, toolName) => {
		await bound({ ...tool, inputSchema: undefined }, args, toolName);
		return args ?? {};
	};
	relaxedServers.add(server);
}

/** Remember a registered tool so `tools/list` can sort and filter it. */
export function trackMcpTool(
	server: McpServer,
	name: string,
	tool: RegisteredTool,
	listedWhen?: McpToolListedWhen,
): void {
	let entries = surfaces.get(server);
	if (!entries) {
		entries = new Map();
		surfaces.set(server, entries);
	}
	entries.set(name, { tool, listedWhen });
}

type JsonValue = unknown;

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/**
 * Remove JSON Schema parts that do not change what is accepted: the draft
 * `$schema` marker, integer bounds equal to the safe-integer range, empty
 * `additionalProperties` / string `propertyNames` (JSON keys are strings),
 * a bare "UUID" description next to `format: "uuid"`, and the long regex
 * that only restates `format: "date-time"`. The tool re-validates every
 * argument, so the listed schema is guidance, not the gate.
 */
export function compactJsonSchema(schema: JsonValue): JsonValue {
	if (Array.isArray(schema)) return schema.map(compactJsonSchema);
	if (!schema || typeof schema !== "object") return schema;
	const out: Record<string, unknown> = {};
	const node = schema as Record<string, unknown>;
	for (const [key, value] of Object.entries(node)) {
		if (key === "$schema") continue;
		if (key === "maximum" && value === MAX_SAFE) continue;
		if (key === "minimum" && value === -MAX_SAFE) continue;
		if (
			key === "additionalProperties" &&
			value &&
			typeof value === "object" &&
			Object.keys(value).length === 0
		) {
			continue;
		}
		if (
			key === "propertyNames" &&
			value &&
			typeof value === "object" &&
			Object.keys(value).length === 1 &&
			(value as Record<string, unknown>).type === "string"
		) {
			continue;
		}
		// Zod's ISO date-time regex (~330 bytes) restates `format: "date-time"`.
		if (key === "pattern" && node.format === "date-time") continue;
		if (key === "description" && value === "UUID" && node.format === "uuid") {
			continue;
		}
		out[key] = compactJsonSchema(value);
	}
	return out;
}

/**
 * Spec defaults: readOnlyHint false, idempotentHint false. Drop them, except
 * readOnlyHint false on destructive tools, which is listed (v1.13.1 finding 3).
 */
function compactAnnotations(
	annotations: RegisteredTool["annotations"],
): RegisteredTool["annotations"] {
	if (!annotations) return undefined;
	const out: Record<string, unknown> = {};
	const readOnly = annotations.readOnlyHint === true;
	const destructive = annotations.destructiveHint === true;
	for (const [key, value] of Object.entries(annotations)) {
		if (value === undefined) continue;
		if (key === "readOnlyHint" && value === false && !destructive) continue;
		if (key === "idempotentHint" && value === false) continue;
		// Destructive/idempotent only mean something for tools that write.
		if (readOnly && (key === "destructiveHint" || key === "idempotentHint")) {
			continue;
		}
		out[key] = value;
	}
	return out as RegisteredTool["annotations"];
}

/**
 * JSON Schema for `tools/list`. Draft-07, exactly as SDK 1.x produced it
 * (`toJsonSchemaCompat` called zod's `toJSONSchema` with `target: "draft-7"`),
 * so the SDK v2 move (#22) does not change a single listed byte. SDK v2's own
 * conversion would emit draft 2020-12; this handler replaces it.
 */
function toListedSchema(
	schema: RegisteredTool["inputSchema"],
	io: "input" | "output",
): Record<string, unknown> | undefined {
	if (!schema) return undefined;
	return compactJsonSchema(
		toJSONSchema(schema as unknown as ZodType, { target: "draft-7", io }),
	) as Record<string, unknown>;
}

async function isListed(entry: SurfaceEntry): Promise<boolean> {
	if (!entry.tool.enabled) return false;
	if (!entry.listedWhen) return true;
	try {
		return await entry.listedWhen();
	} catch {
		return true;
	}
}

/**
 * Replace the SDK's `tools/list` handler with a sorted, caller-filtered,
 * compact one. Call once after every tool is registered.
 */
export async function finalizeMcpToolSurface(server: McpServer): Promise<void> {
	const entries = surfaces.get(server);
	if (!entries) return;
	const listed: Array<[string, SurfaceEntry]> = [];
	for (const [name, entry] of entries) {
		if (await isListed(entry)) listed.push([name, entry]);
	}
	listed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	const tools = listed.map(([name, { tool }]) => {
		const definition: Record<string, unknown> = {
			name,
			title: tool.title,
			description: tool.description,
			inputSchema: toListedSchema(tool.inputSchema, "input") ?? {
				type: "object",
				properties: {},
			},
		};
		const annotations = compactAnnotations(tool.annotations);
		if (annotations) definition.annotations = annotations;
		// `execution.taskSupport: "forbidden"` is the spec default; omit it.
		if (tool._meta) definition._meta = tool._meta;
		const outputSchema = toListedSchema(tool.outputSchema, "output");
		if (outputSchema) definition.outputSchema = outputSchema;
		return definition;
	});
	server.server.setRequestHandler("tools/list", () => ({
		tools: tools as never,
	}));
}
