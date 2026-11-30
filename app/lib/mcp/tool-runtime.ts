import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildClaimRecoveryPaths } from "../agent/claim.constants";
import { checkRateLimit } from "../rate-limiter.server";
import { auditMcpWrite } from "./audit";
import type { McpToolContext } from "./auth";
import {
	canElicitConfirm,
	confirmAnswer,
	confirmFormResult,
	isModernCall,
	type McpCallView,
	withLeanServerInfo,
} from "./confirm-elicitation";
import { MCP_TOOL_TIMEOUT_MS } from "./constants";
import {
	err,
	mapErrorToEnvelope,
	rateLimited,
	type ToolEnvelope,
	toolInputError,
	toolReply,
} from "./envelope";
import { recordMcpToolMetric } from "./metrics";
import { projectToolResult } from "./response-profile";
import { McpScopeError, requireScope } from "./scopes";
import { enableHandlerSideInputValidation, trackMcpTool } from "./tool-surface";
import { mcpToolTitle } from "./tool-titles";

export type McpToolsEnv = Cloudflare.Env & { __mcp: McpToolContext };

export type McpRateLimitCategory =
	| "mcp_list"
	| "mcp_search"
	| "mcp_write"
	| "mcp_supply_sync"
	| "mcp_delegated_read"
	| "mcp_delegated_write"
	| null;

/** Org-level categories that also get a per-credential mutation cap. */
const MCP_MUTATION_RATE_LIMIT_CATEGORIES = new Set<string>([
	"mcp_write",
	"mcp_supply_sync",
]);

function resolveOrgRateLimitCategory(
	category: NonNullable<McpRateLimitCategory>,
	preClaim: boolean,
): string {
	if (preClaim && MCP_MUTATION_RATE_LIMIT_CATEGORIES.has(category)) {
		return "mcp_write_preclaim";
	}
	return category;
}

function resolvePerKeyRateLimitCategory(preClaim: boolean): string {
	return preClaim ? "mcp_write_preclaim_per_key" : "mcp_write_per_key";
}

export type MakeToolOptions<TArgs extends Record<string, unknown>, TData> = {
	name: string;
	scopes: Parameters<typeof requireScope>[1];
	rateLimitCategory: McpRateLimitCategory;
	audit: boolean;
	/**
	 * Per-tool wall clock. `null` disables the race (credit/queue jobs).
	 * Defaults to MCP_TOOL_TIMEOUT_MS.
	 */
	timeoutMs?: number | null;
	/**
	 * The idempotency key a timeout_ambiguous reply names. Defaults to
	 * `args.operationKey`; complete_supply_list derives one from itemIds
	 * (Chef 1.12.1 finding 1).
	 */
	operationKeyFor?: (args: TArgs) => string | undefined;
	handler: (ctx: McpToolContext, args: TArgs) => Promise<ToolEnvelope<TData>>;
};

type SharedToolApproval<TArgs> =
	| boolean
	| ((args: TArgs) => boolean | PromiseLike<boolean>);

/**
 * A transport-neutral tool definition shared by MCP and Copilot adapters.
 *
 * The object schema is kept intact for consumers such as the AI SDK, while
 * MCP registration uses its raw shape to preserve the existing wire contract.
 */
export type SharedToolDefinition = {
	name: string;
	description: string;
	inputSchema: z.ZodObject;
	scopes: Parameters<typeof requireScope>[1];
	rateLimitCategory: McpRateLimitCategory;
	audit: boolean;
	needsApproval?: SharedToolApproval<Record<string, unknown>>;
	/** Override default tool timeout; `null` disables (credit/queue jobs). */
	timeoutMs?: number | null;
	/** See MakeToolOptions.operationKeyFor. */
	operationKeyFor?: (args: Record<string, unknown>) => string | undefined;
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	/**
	 * SDK output schema for structuredContent, only where the reply has a
	 * documented shape. Tools without one list no outputSchema (#18).
	 */
	outputSchema?: z.ZodType;
	/**
	 * MCP only: whether `tools/list` shows this tool to the caller (for
	 * example, the feature is off for them). Hidden tools stay callable and
	 * answer `feature_disabled`. Copilot ignores this.
	 */
	mcpListedWhen?: (env: McpToolsEnv) => Promise<boolean>;
	handler: (
		ctx: McpToolContext,
		args: Record<string, unknown>,
	) => Promise<ToolEnvelope<unknown>>;
};

/**
 * The one `confirm` argument every destructive tool takes (v1.13.1 finding
 * 3). Optional in the schema: a 2026-07-28 client that declared form
 * elicitation is asked instead, and every other caller passes `confirm:true`.
 */
export const CONFIRM_ARG_DESCRIPTION =
	"true once the person agreed. Without it nothing changes.";

/** The sentence every destructive tool description ends with. */
export const CONFIRM_DESCRIPTION_SENTENCE =
	"Destructive: needs confirm:true after the person agrees.";

/**
 * The single needs-confirm reply for every destructive tool, on MCP and in
 * Copilot (v1.13.1 finding 3).
 */
export function confirmationRequired(toolName: string): ToolEnvelope<never> {
	return err(
		toolName,
		"confirmation_required",
		"This change needs the person's go-ahead, so nothing was changed.",
		{
			details: { field: "confirm" },
			recoveryHint: `Tell the person what ${toolName} will change, and once they agree call it again with confirm:true.`,
			outcome: "no_effect",
		},
	);
}

/** Preserve schema-derived handler inference when declaring a tool. */
export function defineSharedTool<TInputSchema extends z.ZodObject, TData>(
	definition: Omit<
		SharedToolDefinition,
		"inputSchema" | "handler" | "needsApproval"
	> & {
		inputSchema: TInputSchema;
		needsApproval?: SharedToolApproval<z.output<TInputSchema>>;
		handler: (
			ctx: McpToolContext,
			args: z.output<TInputSchema>,
		) => Promise<ToolEnvelope<TData>>;
	},
): SharedToolDefinition {
	const approval = definition.needsApproval;
	const needsApproval =
		typeof approval === "function"
			? (args: Record<string, unknown>) =>
					approval(definition.inputSchema.parse(args))
			: approval;
	const destructive = definition.destructiveHint === true;

	return {
		...definition,
		// v1.13.1 finding 3: every destructive tool takes the same optional
		// `confirm`, ends its description with the same sentence, and changes
		// nothing without confirm:true. Built here so no tool can skip it.
		description: destructive
			? `${definition.description} ${CONFIRM_DESCRIPTION_SENTENCE}`
			: definition.description,
		inputSchema: destructive
			? definition.inputSchema.extend({
					confirm: z.boolean().optional().describe(CONFIRM_ARG_DESCRIPTION),
				})
			: definition.inputSchema,
		readOnlyHint: destructive ? false : definition.readOnlyHint,
		needsApproval,
		// MCP and AI SDK adapters validate against inputSchema before execution.
		// The generic declaration above keeps the handler coupled to that schema.
		handler: (ctx, args) =>
			destructive && args.confirm !== true
				? Promise.resolve(confirmationRequired(definition.name))
				: definition.handler(ctx, args as z.output<TInputSchema>),
	};
}

/**
 * Run a tool handler through the shared MCP/copilot middleware.
 *
 * This returns the transport-neutral envelope. MCP wraps the envelope with
 * `toolReply`; Copilot returns the same envelope shape to the model.
 */
export async function runTool<TArgs extends Record<string, unknown>, TData>(
	env: McpToolsEnv,
	opts: MakeToolOptions<TArgs, TData>,
	args: TArgs,
): Promise<ToolEnvelope<TData>> {
	const startedAt = Date.now();
	const ctx = env.__mcp;

	try {
		requireScope(ctx, opts.scopes);
	} catch (e) {
		if (e instanceof McpScopeError) {
			return err(opts.name, "insufficient_scope", e.message, {
				details: { required: e.required },
			}) as ToolEnvelope<TData>;
		}
		throw e;
	}

	if (opts.rateLimitCategory) {
		const orgCategory = resolveOrgRateLimitCategory(
			opts.rateLimitCategory,
			ctx.preClaim,
		);
		const orgRl = await checkRateLimit(
			env.RATION_KV,
			orgCategory as Parameters<typeof checkRateLimit>[1],
			ctx.organizationId,
		);
		if (!orgRl.allowed) {
			if (opts.audit) {
				auditMcpWrite(ctx, {
					tool: opts.name,
					outcome: "error",
					errorCode: "rate_limited",
					durationMs: Date.now() - startedAt,
				});
			}
			return rateLimited(
				opts.name,
				orgRl.retryAfter ?? 60,
			) as ToolEnvelope<TData>;
		}

		if (
			opts.rateLimitCategory &&
			MCP_MUTATION_RATE_LIMIT_CATEGORIES.has(opts.rateLimitCategory)
		) {
			const keyCategory = resolvePerKeyRateLimitCategory(ctx.preClaim);
			const keyRl = await checkRateLimit(
				env.RATION_KV,
				keyCategory as Parameters<typeof checkRateLimit>[1],
				ctx.apiKeyId,
			);
			if (!keyRl.allowed) {
				if (opts.audit) {
					auditMcpWrite(ctx, {
						tool: opts.name,
						outcome: "error",
						errorCode: "rate_limited",
						durationMs: Date.now() - startedAt,
					});
				}
				return rateLimited(
					opts.name,
					keyRl.retryAfter ?? 60,
				) as ToolEnvelope<TData>;
			}
		}
	}

	try {
		const timeoutMs =
			opts.timeoutMs === undefined ? MCP_TOOL_TIMEOUT_MS : opts.timeoutMs;
		const handlerPromise = opts.handler(ctx, args);

		let envelope: ToolEnvelope<TData>;
		if (timeoutMs === null) {
			envelope = await handlerPromise;
		} else {
			let timeoutId: ReturnType<typeof setTimeout> | undefined;
			let timedOut = false;
			const isMutation =
				opts.rateLimitCategory != null &&
				MCP_MUTATION_RATE_LIMIT_CATEGORIES.has(opts.rateLimitCategory);
			const operationKeyValue = opts.operationKeyFor
				? opts.operationKeyFor(args)
				: (args as Record<string, unknown>).operationKey;
			const operationKey =
				typeof operationKeyValue === "string" ? operationKeyValue : undefined;
			envelope = await Promise.race([
				handlerPromise,
				new Promise<ToolEnvelope<TData>>((resolve) => {
					timeoutId = setTimeout(() => {
						timedOut = true;
						if (isMutation) {
							resolve(
								err(
									opts.name,
									"timeout_ambiguous",
									`Tool ${opts.name} exceeded ${timeoutMs}ms; the write may still complete.`,
									{
										outcome: "unknown",
										retryable: true,
										retryAfterMs: 1000,
										operationId: operationKey,
										details: {
											code: "timeout_ambiguous",
											operationKey: operationKey ?? null,
										},
										recoveryHint:
											"Retry or query status with the same operationKey. Never mint a new key for this request.",
									},
								) as ToolEnvelope<TData>,
							);
							return;
						}
						resolve(
							err(
								opts.name,
								"timeout",
								`Tool ${opts.name} exceeded ${timeoutMs}ms and was aborted.`,
								{
									outcome: "unknown",
									retryable: true,
									recoveryHint:
										"Retry with a smaller payload, or try again shortly. If this persists, use the native Ration screen for this action.",
								},
							) as ToolEnvelope<TData>,
						);
					}, timeoutMs);
				}),
			]).finally(() => {
				if (timeoutId !== undefined) clearTimeout(timeoutId);
			});
			// Keep the in-flight handler alive after timeout so writes/embeds can finish.
			if (timedOut && ctx.waitUntil) {
				ctx.waitUntil(
					handlerPromise.catch(() => {
						/* logged by handler / mapError paths if rethrown */
					}),
				);
			}
		}
		if (envelope.ok && opts.audit && ctx.preClaim && env.BETTER_AUTH_URL) {
			const origin = env.BETTER_AUTH_URL.replace(/\/$/, "");
			const recovery = buildClaimRecoveryPaths(origin);
			envelope.meta = {
				...envelope.meta,
				claimNudge: {
					claimPage: recovery.claimPage,
					reissueClaimUri: recovery.reissueClaimUri,
					claimRequiredForOwnership: true,
				},
			};
		}
		if (opts.audit) {
			auditMcpWrite(ctx, {
				tool: opts.name,
				outcome: envelope.ok ? "ok" : "error",
				errorCode: envelope.ok ? undefined : envelope.error.code,
				durationMs: Date.now() - startedAt,
			});
		}
		const durationMs = Date.now() - startedAt;
		if (
			!envelope.ok &&
			(envelope.error.code === "timeout" ||
				envelope.error.code === "timeout_ambiguous")
		) {
			recordMcpToolMetric({
				type: "tool_timeout",
				tool: opts.name,
				durationMs,
			});
		} else {
			recordMcpToolMetric({
				type: "tool_complete",
				tool: opts.name,
				ok: envelope.ok,
				durationMs,
				errorCode: envelope.ok ? undefined : envelope.error.code,
			});
		}
		if (envelope.ok) {
			const projected = projectToolResult({
				tool: opts.name,
				profile: ctx.responseProfile ?? "agent",
				data: envelope.data,
				meta: envelope.meta,
				args: args as Record<string, unknown>,
				warnings: envelope.warnings,
			});
			const meta =
				projected.meta && Object.keys(projected.meta).length > 0
					? projected.meta
					: undefined;
			envelope = {
				...envelope,
				data: projected.data as TData,
				...(projected.warnings && projected.warnings.length > 0
					? { warnings: projected.warnings }
					: {}),
				...(meta ? { meta } : {}),
			};
			if (!projected.warnings || projected.warnings.length === 0) {
				delete envelope.warnings;
			}
			if (!meta) delete envelope.meta;
		}
		return envelope;
	} catch (e) {
		const origin = (env.BETTER_AUTH_URL ?? "").replace(/\/$/, "") || undefined;
		const envelope = mapErrorToEnvelope(opts.name, e, {
			preClaim: ctx.preClaim,
			origin,
		});
		if (opts.audit) {
			auditMcpWrite(ctx, {
				tool: opts.name,
				outcome: "error",
				errorCode: envelope.ok ? undefined : envelope.error.code,
				durationMs: Date.now() - startedAt,
			});
		}
		recordMcpToolMetric({
			type: "tool_complete",
			tool: opts.name,
			ok: false,
			durationMs: Date.now() - startedAt,
			errorCode: envelope.ok ? undefined : envelope.error.code,
		});
		return envelope as ToolEnvelope<TData>;
	}
}

/**
 * Wrap a tool handler to enforce scope, rate limit, audit logging, and the
 * standard error envelope. Read-tools and write-tools both go through this.
 */
export function makeTool<TArgs extends Record<string, unknown>, TData>(
	opts: MakeToolOptions<TArgs, TData>,
): (env: McpToolsEnv, args: TArgs) => Promise<ReturnType<typeof toolReply>> {
	return async (env, args) => {
		const envelope = await runTool(env, opts, args);
		return toolReply(opts.name, envelope);
	};
}

/** True when the caller's credential has the tool's scopes. */
function hasScopes(
	ctx: McpToolContext,
	scopes: SharedToolDefinition["scopes"],
): boolean {
	try {
		requireScope(ctx, scopes);
		return true;
	} catch (e) {
		if (e instanceof McpScopeError) return false;
		throw e;
	}
}

/** Register one shared definition with the MCP transport adapter. */
export function registerSharedMcpTool(
	server: McpServer,
	env: McpToolsEnv,
	definition: SharedToolDefinition,
): void {
	enableHandlerSideInputValidation(server);
	const inputSchema = definition.inputSchema;
	const handler = makeTool({
		name: definition.name,
		scopes: definition.scopes,
		rateLimitCategory: definition.rateLimitCategory,
		audit: definition.audit,
		timeoutMs: definition.timeoutMs,
		operationKeyFor: definition.operationKeyFor
			? (args) => {
					const parsed = inputSchema.safeParse(args ?? {});
					return parsed.success
						? definition.operationKeyFor?.(
								parsed.data as Record<string, unknown>,
							)
						: undefined;
				}
			: undefined,
		// #17: the SDK no longer rejects bad arguments with JSON-RPC -32602.
		// They are checked here, after scope and rate limit, and come back as
		// an `invalid_input` tool result that names the field.
		handler: async (ctx, args) => {
			// v1.13.1 finding 3: a destructive call without confirm:true gets
			// the needs-confirm reply first, as the form path asks first.
			if (
				definition.destructiveHint &&
				(args as { confirm?: unknown } | undefined)?.confirm !== true
			) {
				return confirmationRequired(definition.name);
			}
			const parsed = inputSchema.safeParse(args ?? {});
			if (!parsed.success) {
				return toolInputError(definition.name, parsed.error);
			}
			return definition.handler(ctx, parsed.data as Record<string, unknown>);
		},
	});
	const isRead =
		definition.readOnlyHint ??
		(definition.rateLimitCategory === "mcp_list" ||
			definition.rateLimitCategory === "mcp_search" ||
			definition.rateLimitCategory === "mcp_delegated_read");
	const title = mcpToolTitle(definition.name);
	// #22b, v1.13.1 finding 3: every destructive tool asks the person on a
	// 2026-07-28 client that declared form elicitation; everyone else gets
	// confirmation_required until they send confirm:true.
	const asksToConfirm = definition.destructiveHint === true;
	const call = async (args: Record<string, unknown>, view: McpCallView) => {
		if (
			asksToConfirm &&
			args?.confirm !== true &&
			canElicitConfirm(view) &&
			hasScopes(env.__mcp, definition.scopes)
		) {
			const answer = confirmAnswer(view);
			if (answer === "none") {
				return confirmFormResult(
					title ?? definition.name,
					definition.description,
				);
			}
			if (answer === "declined") {
				return toolReply(
					definition.name,
					err(
						definition.name,
						"consent_required",
						"The person declined, so nothing was changed.",
						{
							details: { field: "confirm", elicitation: "declined" },
							recoveryHint:
								"Tell the person nothing changed. Only try again if they ask.",
							outcome: "no_effect",
						},
					),
				);
			}
			return handler(env, { ...args, confirm: true });
		}
		return handler(env, args);
	};
	const registered = server.registerTool(
		definition.name,
		{
			title,
			description: definition.description,
			// A raw shape, as with SDK 1.x: the SDK wraps it in a plain
			// z.object, and that is the object tools/list describes.
			inputSchema: inputSchema.shape,
			outputSchema: definition.outputSchema,
			annotations: {
				readOnlyHint: isRead,
				destructiveHint: definition.destructiveHint ?? false,
				idempotentHint:
					definition.idempotentHint ??
					(definition.audit && !(definition.destructiveHint ?? false)),
				openWorldHint: false,
			},
		},
		async (args, request) => {
			const view = request as unknown as McpCallView;
			const reply = await call(args as Record<string, unknown>, view);
			return isModernCall(view) ? withLeanServerInfo(reply) : reply;
		},
	);
	// Test doubles return nothing from registerTool.
	if (!registered) return;
	const listedWhen = definition.mcpListedWhen;
	trackMcpTool(
		server,
		definition.name,
		registered,
		listedWhen ? () => listedWhen(env) : undefined,
	);
}
