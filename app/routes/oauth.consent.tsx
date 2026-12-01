import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type FormEvent, useEffect, useState } from "react";
import type { AppLoadContext } from "react-router";
import { redirect } from "react-router";
import { OAuthConsentView } from "~/components/oauth/OAuthConsentView";
import * as schema from "~/db/schema";
import { getAuth, getSessionForOAuthFlow } from "~/lib/auth.server";
import {
	type ConsentSubmitError,
	submitConsentAndNavigate,
} from "~/lib/oauth-consent-client";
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

type ConsentFlowErrorCode = "missing_oauth_query" | "flow_invalid";

export type OAuthConsentLoaderData = Awaited<ReturnType<typeof loader>>;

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
	loaderData: OAuthConsentLoaderData;
	actionData?: ConsentSubmitError;
}) {
	// Buttons stay disabled until hydration so every click goes through
	// fetch: a native POST would 302 cross-origin, which CSP form-action
	// blocks. Raw fetch rather than useFetcher so the response's origin and
	// redirect status can be checked before navigating.
	const [hydrated, setHydrated] = useState(false);
	const [pending, setPending] = useState(false);
	const [submitError, setSubmitError] = useState<ConsentSubmitError | null>(
		null,
	);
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
		const error = await submitConsentAndNavigate(formData, {
			fetch: window.fetch.bind(window),
			origin: window.location.origin,
			navigate: (url) => window.location.assign(url),
		});
		if (error) {
			// Re-enable Authorize/Deny so the user can retry after fixing
			// the cause (for example an extension stripping headers).
			setPending(false);
			setSubmitError(error);
		}
	}

	return (
		<OAuthConsentView
			loaderData={loaderData}
			error={submitError ?? actionData}
			hydrated={hydrated}
			pending={pending}
			onSubmit={handleSubmit}
		/>
	);
}
