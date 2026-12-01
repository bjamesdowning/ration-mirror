import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { AppLoadContext } from "react-router";
import { Form, redirect } from "react-router";
import { OAuthCard } from "~/components/oauth/OAuthCard";
import { OAuthConsentSummary } from "~/components/oauth/OAuthConsentSummary";
import * as schema from "~/db/schema";
import { getAuth, getSessionForOAuthFlow } from "~/lib/auth.server";
import {
	OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES,
	OAUTH_MCP_SCOPES,
	OAUTH_SCOPE_LABELS,
	type OAuthMcpScope,
} from "~/lib/oauth.constants";
import { invokeOAuth2Consent } from "~/lib/oauth-auth-api.server";
import { markOAuthClientConsented } from "~/lib/oauth-client-prune.server";
import { buildOAuthConsentDisplay } from "~/lib/oauth-consent-display";
import { appendClearOAuthOrgSelectedCookie } from "~/lib/oauth-cookies.server";
import {
	clearOAuthCorrelationCookie,
	getOAuthCorrelationId,
} from "~/lib/oauth-correlation.server";
import {
	buildNativeCallbackHandoffPath,
	shouldUseClientCallbackHandoff,
} from "~/lib/oauth-native-handoff.server";
import {
	buildConsentScopeForSubmit,
	buildOAuthPageUrl,
	decodeOAuthQueryFromForm,
	encodeOAuthQueryForForm,
	getSignedOAuthQuery,
	verifySignedOAuthQuery,
} from "~/lib/oauth-query.server";
import {
	classifyOAuthClientRedirect,
	getSafeAuthRedirectUrl,
	mapOAuthCallbackError,
} from "~/lib/oauth-redirect.server";
import {
	mapUnknownConsentError,
	oauthErrorResponse,
} from "~/lib/oauth-route-errors.server";
import {
	logOAuthFlowEvent,
	oauthUserMessage,
} from "~/lib/oauth-telemetry.server";

const DEFAULT_CHECKED = new Set<string>(OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES);

type ConsentFlowErrorCode = "missing_oauth_query" | "flow_invalid";

export async function loader({
	request,
	context,
}: {
	request: Request;
	context: AppLoadContext;
}) {
	const env = context.cloudflare.env;
	const url = new URL(request.url);
	const correlationId = getOAuthCorrelationId(request);
	const flowError = (errorCode: ConsentFlowErrorCode) => {
		logOAuthFlowEvent({
			step: "consent",
			outcome: "error",
			errorCode,
			correlationId,
		});
		return {
			ok: false as const,
			flowError: oauthUserMessage(errorCode),
			errorCode,
		};
	};

	// #36: everything shown here comes from the verified signed query. A
	// missing, tampered or expired query is an error, never raw URL params.
	const signed = getSignedOAuthQuery(url);
	if (!signed) {
		return flowError("missing_oauth_query");
	}
	const { secret } = await getAuth(env).$context;
	const verified = await verifySignedOAuthQuery(signed, secret);
	if (!verified) {
		return flowError("flow_invalid");
	}

	const session = await getSessionForOAuthFlow(context, request);
	if (!session) {
		throw redirect(buildOAuthPageUrl("/oauth/sign-in", signed));
	}

	if (!url.searchParams.has("oauth_query")) {
		throw redirect(buildOAuthPageUrl("/oauth/consent", signed));
	}

	const clientId = verified.get("client_id");
	const [client] = clientId
		? await drizzle(env.DB, { schema })
				.select({
					skipConsent: schema.oauthClient.skipConsent,
					userId: schema.oauthClient.userId,
					referenceId: schema.oauthClient.referenceId,
					clientDiscoveryId: schema.oauthClient.clientDiscoveryId,
					name: schema.oauthClient.name,
				})
				.from(schema.oauthClient)
				.where(eq(schema.oauthClient.clientId, clientId))
				.limit(1)
		: [];
	const display = client ? buildOAuthConsentDisplay(verified, client) : null;
	if (!display) {
		return flowError("flow_invalid");
	}

	return {
		ok: true as const,
		...display,
		hasRequestedScopes: display.requestedScopes.length > 0,
		oauthQueryB64: encodeOAuthQueryForForm(signed),
		selectOrgHref: buildOAuthPageUrl("/oauth/select-org", signed),
		correlationId,
	};
}

export async function action({
	request,
	context,
}: {
	request: Request;
	context: AppLoadContext;
}) {
	const session = await getSessionForOAuthFlow(context, request);
	const env = context.cloudflare.env;
	const correlationId = getOAuthCorrelationId(request);

	if (!session) {
		return oauthErrorResponse("flow_invalid", {
			step: "consent",
			correlationId,
		});
	}

	const form = await request.formData();
	const accept = form.get("accept") === "true";
	const oauthQueryB64 = form.get("oauth_query_b64");
	const oauthQuery =
		typeof oauthQueryB64 === "string"
			? decodeOAuthQueryFromForm(oauthQueryB64)
			: null;
	const selectedScopes = form
		.getAll("scopes")
		.map(String)
		.filter((s): s is OAuthMcpScope =>
			(OAUTH_MCP_SCOPES as readonly string[]).includes(s),
		);
	const offlineAccessSelected = form.get("offline_access") === "true";

	if (!oauthQuery) {
		return oauthErrorResponse("missing_oauth_query", {
			step: "consent",
			correlationId,
		});
	}

	if (!new URLSearchParams(oauthQuery).get("sig")) {
		return oauthErrorResponse("flow_invalid", {
			step: "consent",
			correlationId,
		});
	}

	const started = Date.now();
	const clientId =
		new URLSearchParams(oauthQuery).get("client_id") ?? undefined;

	try {
		const result = await invokeOAuth2Consent(env, request, {
			accept,
			oauth_query: oauthQuery,
			...(accept
				? {
						scope: buildConsentScopeForSubmit(selectedScopes, oauthQuery, {
							offlineAccessSelected,
						}),
					}
				: {}),
		});

		const redirectUrl = getSafeAuthRedirectUrl(result);
		if (!redirectUrl) {
			return oauthErrorResponse("redirect_missing", {
				step: "consent",
				clientId,
				correlationId,
			});
		}

		const classification = classifyOAuthClientRedirect(redirectUrl);

		if (!accept) {
			const denyHeaders = new Headers();
			appendClearOAuthOrgSelectedCookie(denyHeaders, request);
			return oauthErrorResponse("consent_rejected", {
				step: "consent",
				clientId,
				correlationId,
				headers: denyHeaders,
			});
		}

		if (classification.kind === "error") {
			return oauthErrorResponse(mapOAuthCallbackError(classification.error), {
				step: "consent",
				clientId,
				correlationId,
			});
		}

		if (classification.kind !== "code" && classification.kind !== "internal") {
			return oauthErrorResponse("redirect_missing", {
				step: "consent",
				clientId,
				correlationId,
			});
		}

		if (clientId) {
			// Evidence for the #36 prune: this client has been approved.
			await markOAuthClientConsented(env.DB, clientId);
		}
		logOAuthFlowEvent({
			step: "consent",
			outcome: "success",
			clientId,
			correlationId,
			durationMs: Date.now() - started,
		});
		const redirectHeaders = new Headers();
		clearOAuthCorrelationCookie(redirectHeaders, request);
		appendClearOAuthOrgSelectedCookie(redirectHeaders, request);
		const destination = shouldUseClientCallbackHandoff(redirectUrl)
			? buildNativeCallbackHandoffPath(redirectUrl)
			: redirectUrl;
		throw redirect(destination, { headers: redirectHeaders });
	} catch (error) {
		if (error instanceof Response) {
			throw error;
		}
		return mapUnknownConsentError(error, {
			step: "consent",
			clientId,
			correlationId,
		});
	}
}

export default function OAuthConsentPage({
	loaderData,
	actionData,
}: {
	loaderData: Awaited<ReturnType<typeof loader>>;
	actionData?: { error?: string; errorCode?: string };
}) {
	if (!loaderData.ok) {
		return (
			<OAuthCard title="Authorize AI agent" error={loaderData.flowError}>
				<p className="text-sm text-muted">
					Restart the connection from your AI client.
				</p>
			</OAuthCard>
		);
	}

	return (
		<OAuthCard
			title="Authorize AI agent"
			description={
				<OAuthConsentSummary
					clientId={loaderData.clientId}
					redirectDestination={loaderData.redirectDestination}
					unverified={loaderData.unverified}
					publisherHost={loaderData.publisherHost}
					clientName={loaderData.clientName}
					redirectHostMismatch={loaderData.redirectHostMismatch}
				/>
			}
			error={actionData?.error}
		>
			{actionData?.errorCode === "flow_invalid" ||
			actionData?.errorCode === "missing_oauth_query" ? (
				<p className="mb-4 text-sm text-muted">
					<a
						href={loaderData.selectOrgHref}
						className="text-hyper-green font-medium underline"
					>
						Restart from household selection
					</a>{" "}
					or remove and re-add the MCP server in your AI client.
				</p>
			) : null}

			{!loaderData.hasRequestedScopes ? (
				<p className="text-sm text-muted">
					This authorization request did not include MCP permissions. Restart
					the connection from your AI client.
				</p>
			) : (
				<Form method="post" reloadDocument className="space-y-4">
					<input
						type="hidden"
						name="oauth_query_b64"
						value={loaderData.oauthQueryB64}
					/>
					<fieldset className="space-y-2">
						<legend className="text-sm font-medium text-carbon mb-2">
							Permissions
						</legend>
						{loaderData.requestedScopes.map((scope: OAuthMcpScope) => (
							<label
								key={scope}
								className="flex items-start gap-3 rounded-lg border border-platinum/50 p-3"
							>
								<input
									type="checkbox"
									name="scopes"
									value={scope}
									defaultChecked={DEFAULT_CHECKED.has(scope)}
									className="mt-1 accent-hyper-green"
								/>
								<span className="text-sm text-carbon">
									{OAUTH_SCOPE_LABELS[scope]}
								</span>
							</label>
						))}
						{loaderData.requestsOfflineAccess ? (
							<label className="flex items-start gap-3 rounded-lg border border-platinum/50 p-3">
								<input
									type="checkbox"
									name="offline_access"
									value="true"
									className="mt-1 accent-hyper-green"
								/>
								<span className="text-sm text-carbon">
									Stay signed in (refresh tokens). Leave unchecked for
									one-session access only.
								</span>
							</label>
						) : null}
					</fieldset>

					{loaderData.requestsNutrition ? (
						<p className="rounded-lg border border-amber-200/80 bg-amber-50/80 p-3 text-xs text-carbon">
							Personal nutrition scopes can expose sensitive health-related
							goals and intake. Agents still need first-party consent in Ration
							Privacy settings before reading or writing that data.
						</p>
					) : null}

					<p className="text-xs text-muted">
						By authorizing, you allow this agent to act on your behalf within
						the selected permissions. Revoke access anytime in Hub → Settings →
						Developer → MCP.
					</p>

					<div className="flex gap-3 pt-2">
						<button
							type="submit"
							name="accept"
							value="true"
							className="flex-1 rounded-xl bg-hyper-green py-3 font-mono text-sm font-bold text-on-hyper-green"
						>
							Authorize
						</button>
						<button
							type="submit"
							name="accept"
							value="false"
							className="flex-1 rounded-xl border border-platinum/50 py-3 font-mono text-sm text-carbon"
						>
							Deny
						</button>
					</div>
				</Form>
			)}
		</OAuthCard>
	);
}
