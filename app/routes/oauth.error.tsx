import { OAuthCard } from "~/components/oauth/OAuthCard";
import { LEGAL_ENTITY } from "~/lib/legal-entity.constants";
import { truncateRedirectUriForDisplay } from "~/lib/oauth-authorize-error.server";

export async function loader({ request }: { request: Request }) {
	const params = new URL(request.url).searchParams;
	// Truncate again: the query can be edited by hand.
	const uri = truncateRedirectUriForDisplay(params.get("uri") ?? "");
	return { uri: uri.length > 0 ? uri : null };
}

export default function OAuthErrorPage({
	loaderData,
}: {
	loaderData: Awaited<ReturnType<typeof loader>>;
}) {
	const support = LEGAL_ENTITY.emails.support;
	return (
		<OAuthCard
			title="Connection stopped"
			error="This app asked to return somewhere it didn't register, so Ration stopped the sign-in."
		>
			<div className="space-y-4 text-sm text-carbon">
				{loaderData.uri ? (
					<p>
						Requested return address:{" "}
						<code className="break-all font-mono text-xs">
							{loaderData.uri}
						</code>
					</p>
				) : null}
				<p className="text-muted">
					Remove and re-add the Ration MCP server in your AI client, then try
					again.
				</p>
				<p className="text-muted">
					Still stuck? Email{" "}
					<a
						href={`mailto:${support}`}
						className="text-hyper-green font-medium underline"
					>
						{support}
					</a>
					.
				</p>
			</div>
		</OAuthCard>
	);
}
