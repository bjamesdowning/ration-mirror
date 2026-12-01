import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type FormEvent, useEffect, useState } from "react";
import type { AppLoadContext } from "react-router";
import { Form, redirect } from "react-router";
import { OAuthCard } from "~/components/oauth/OAuthCard";
import { OAuthConsentSummary } from "~/components/oauth/OAuthConsentSummary";
import * as schema from "~/db/schema";
import { getAuth, getSessionForOAuthFlow } from "~/lib/auth.server";
import {
	OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES,
	OAUTH_SCOPE_LABELS,
	type OAuthMcpScope,
} from "~/lib/oauth.constants";
import { postOAuthConsent } from "~/lib/oauth-consent-client";
import { buildOAuthConsentDisplay } from "~/lib/oauth-consent-display";
import { submitOAuthConsent } from "~/lib/oauth-consent-submit.server";
import { getOAuthCorrelationId } from "~/lib/oauth-correlation.server";
import {
	buildOAuthPageUrl,
	encodeOAuthQueryForForm,
	getSignedOAuthQuery,
	verifySignedOAuthQuery,
} from "~/lib/oauth-query.server";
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

/**
 * Native form POST fallback. The page normally submits through
 * /oauth/consent/submit with fetch (see OAuthConsentPage); this keeps a
 * direct POST working for same-origin destinations such as /oauth/return.
 */
export async function action({
	request,
	context,
}: {
	request: Request;
	context: AppLoadContext;
}) {
	const result = await submitOAuthConsent(request, context);
	if (result.kind === "navigate") {
		throw redirect(result.destination, { headers: result.headers });
	}
	return result.response;
}

export default function OAuthConsentPage({
	loaderData,
	actionData,
}: {
	loaderData: Awaited<ReturnType<typeof loader>>;
	actionData?: { error?: string; errorCode?: string };
}) {
	// Buttons stay disabled until hydration so every click goes through
	// fetch: a native POST would 302 cross-origin, which CSP form-action
	// blocks. Raw fetch rather than useFetcher so the response's origin and
	// redirect status can be checked before navigating.
	const [hydrated, setHydrated] = useState(false);
	const [pending, setPending] = useState(false);
	const [submitError, setSubmitError] = useState<{
		error?: string;
		errorCode?: string;
	} | null>(null);
	useEffect(() => {
		setHydrated(true);
	}, []);

	async function handleSubmit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		const submitter = (event.nativeEvent as SubmitEvent).submitter;
		const formData = new FormData(event.currentTarget);
		formData.set(
			"accept",
			submitter instanceof HTMLButtonElement && submitter.value === "true"
				? "true"
				: "false",
		);
		setPending(true);
		setSubmitError(null);
		const outcome = await postOAuthConsent(formData, {
			fetch: window.fetch.bind(window),
			origin: window.location.origin,
		});
		if (outcome.kind === "navigate") {
			window.location.assign(outcome.url);
			return;
		}
		setPending(false);
		setSubmitError(outcome);
	}

	const shownError = submitError ?? actionData;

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
			error={shownError?.error}
		>
			{shownError?.errorCode === "flow_invalid" ||
			shownError?.errorCode === "missing_oauth_query" ? (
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
				<Form
					method="post"
					reloadDocument
					onSubmit={handleSubmit}
					className="space-y-4"
				>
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
							disabled={!hydrated || pending}
							className="flex-1 rounded-xl bg-hyper-green py-3 font-mono text-sm font-bold text-on-hyper-green disabled:opacity-60"
						>
							Authorize
						</button>
						<button
							type="submit"
							name="accept"
							value="false"
							disabled={!hydrated || pending}
							className="flex-1 rounded-xl border border-platinum/50 py-3 font-mono text-sm text-carbon disabled:opacity-60"
						>
							Deny
						</button>
					</div>
				</Form>
			)}
		</OAuthCard>
	);
}
