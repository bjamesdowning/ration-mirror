/**
 * 2026-07-28 per-request helpers for MCP tool calls (#22b).
 *
 * - Confirm tools (an explicit `confirm` argument) ask the person through an
 *   `input_required` elicitation form when the client declared form
 *   elicitation. Without that capability, and on every 2025-era request,
 *   the tool answers as before (`invalid_input` asking for `confirm:true`).
 *   `confirm:true` always skips the form.
 * - Modern `tools/call` results carry a lean serverInfo `_meta`
 *   (`{name, version}`); the full serverInfo stays on `server/discover`.
 *
 * A client that answers "accept" is trusted the same as one that sends
 * `confirm:true` today.
 */
import {
	acceptedContent,
	CLIENT_CAPABILITIES_META_KEY,
	inputRequired,
	inputResponse,
	PROTOCOL_VERSION_META_KEY,
	SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/server";
import { MCP_SERVER_VERSION } from "../version";
import { MCP_SERVER_NAME } from "./guide";

/** The part of the SDK's per-call context these helpers read. */
export type McpCallView = {
	mcpReq?: {
		envelope?: Record<string, unknown>;
		inputResponses?: Record<string, unknown>;
	};
};

/** The key the confirm form uses in `inputRequests` / `inputResponses`. */
export const CONFIRM_INPUT_KEY = "confirm";

/** True when the call carries the 2026-07-28 per-request envelope. */
export function isModernCall(call: McpCallView | undefined): boolean {
	return (
		typeof call?.mcpReq?.envelope?.[PROTOCOL_VERSION_META_KEY] === "string"
	);
}

/**
 * True when a modern client declared form elicitation. An empty
 * `elicitation: {}` means form mode (the spec's backwards-compatible
 * default); `{ url: {} }` alone does not.
 */
export function canElicitConfirm(call: McpCallView | undefined): boolean {
	if (!isModernCall(call)) return false;
	const caps = call?.mcpReq?.envelope?.[CLIENT_CAPABILITIES_META_KEY] as
		| { elicitation?: unknown }
		| undefined;
	const elicitation = caps?.elicitation;
	if (!elicitation || typeof elicitation !== "object") return false;
	return "form" in elicitation || !("url" in elicitation);
}

/** What the retried call says the person answered on the confirm form. */
export function confirmAnswer(
	call: McpCallView | undefined,
): "accepted" | "declined" | "none" {
	const responses = call?.mcpReq?.inputResponses;
	if (inputResponse(responses, CONFIRM_INPUT_KEY).kind === "missing") {
		return "none";
	}
	const content = acceptedContent(responses, CONFIRM_INPUT_KEY);
	return content?.confirm === true ? "accepted" : "declined";
}

/** First sentence of a tool description, for the form message. */
function firstSentence(text: string): string {
	const match = /^.*?[.!?](\s|$)/.exec(text);
	return (match ? match[0] : text).trim();
}

/** The `input_required` result that asks the person to confirm. */
export function confirmFormResult(
	title: string,
	description: string,
): ReturnType<typeof inputRequired> {
	return inputRequired({
		inputRequests: {
			[CONFIRM_INPUT_KEY]: {
				method: "elicitation/create",
				params: {
					mode: "form",
					message: `Ration: ${title}. ${firstSentence(description)} Go ahead?`,
					requestedSchema: {
						type: "object",
						properties: {
							confirm: {
								type: "boolean",
								title: "Confirm",
								description: "Tick to go ahead. Nothing changes otherwise.",
							},
						},
						required: ["confirm"],
					},
				},
			},
		},
	});
}

/** Lean serverInfo `_meta` for modern tools/call results. */
export function withLeanServerInfo<T extends object>(
	result: T,
): T & { _meta: Record<string, unknown> } {
	const existing = (result as { _meta?: Record<string, unknown> })._meta;
	return {
		...result,
		_meta: {
			...existing,
			[SERVER_INFO_META_KEY]: {
				name: MCP_SERVER_NAME,
				version: MCP_SERVER_VERSION,
			},
		},
	};
}
