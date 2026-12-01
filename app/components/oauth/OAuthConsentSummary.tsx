interface OAuthConsentSummaryProps {
	clientId: string;
	redirectDestination: string;
	unverified: boolean;
}

/**
 * Who is asking and where approval sends the browser. Values render as
 * escaped text; the destination comes from the parsed redirect URI.
 */
export function OAuthConsentSummary({
	clientId,
	redirectDestination,
	unverified,
}: OAuthConsentSummaryProps) {
	return (
		<div className="space-y-3">
			<p>
				{unverified ? (
					<span className="mr-2 inline-block rounded-full border border-platinum bg-platinum/40 px-2 py-0.5 font-mono text-xs font-bold text-carbon">
						Unverified app
					</span>
				) : null}
				<strong className="break-all">{clientId}</strong> is requesting access
				to your Ration kitchen. Only the permissions you select below are
				granted.
			</p>
			{unverified ? (
				<p className="text-xs">
					This app registered itself with Ration. Approve only if you started
					this connection from your AI client.
				</p>
			) : null}
			<p className="rounded-lg border border-platinum/50 p-3 text-carbon">
				After you approve, you'll be sent to{" "}
				<code className="break-all font-mono text-sm font-bold">
					{redirectDestination}
				</code>
			</p>
		</div>
	);
}
