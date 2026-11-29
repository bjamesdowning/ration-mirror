import { buildMcpServerCard } from "~/lib/agent-readiness";

async function toolsListFingerprint(env: Cloudflare.Env | undefined) {
	if (!env) return null;
	try {
		const { anonymousToolsListFingerprint } = await import(
			"~/lib/mcp/tools-fingerprint"
		);
		return await anonymousToolsListFingerprint(env);
	} catch {
		return null;
	}
}

export async function loader({
	request,
	context,
}: {
	request: Request;
	context?: { cloudflare?: { env?: Cloudflare.Env } };
}) {
	const fingerprint = await toolsListFingerprint(context?.cloudflare?.env);
	return Response.json(
		buildMcpServerCard(request, { toolsListFingerprint: fingerprint }),
		{
			headers: {
				"Cache-Control": "public, max-age=3600",
				"Access-Control-Allow-Origin": "*",
			},
		},
	);
}
