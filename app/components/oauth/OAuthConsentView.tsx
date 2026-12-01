import type { FormEvent } from "react";
import { Form } from "react-router";
import { OAuthCard } from "~/components/oauth/OAuthCard";
import { OAuthConsentSummary } from "~/components/oauth/OAuthConsentSummary";
import {
	OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES,
	OAUTH_SCOPE_LABELS,
	type OAuthMcpScope,
} from "~/lib/oauth.constants";
import {
	type ConsentSubmitError,
	OAUTH_CONSENT_NOSCRIPT_NOTE,
} from "~/lib/oauth-consent-client";
import type { OAuthConsentLoaderData } from "~/routes/oauth.consent";

const DEFAULT_CHECKED = new Set<string>(OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES);

/** Consent screen markup; state lives in OAuthConsentPage. */
export function OAuthConsentView({
	loaderData,
	error: shownError,
	hydrated,
	pending,
	onSubmit,
}: {
	loaderData: OAuthConsentLoaderData;
	error?: ConsentSubmitError | null;
	hydrated: boolean;
	pending: boolean;
	onSubmit?: (event: FormEvent<HTMLFormElement>) => void;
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
					onSubmit={onSubmit}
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
					<noscript>
						<p className="text-sm text-danger">{OAUTH_CONSENT_NOSCRIPT_NOTE}</p>
					</noscript>
				</Form>
			)}
		</OAuthCard>
	);
}
