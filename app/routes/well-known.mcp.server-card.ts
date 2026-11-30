import { buildMcpServerCard } from "~/lib/agent-readiness";
import { TOOLS_LIST_HASH } from "~/lib/mcp/tools-list-hash";

export async function loader({ request }: { request: Request }) {
	return Response.json(
		buildMcpServerCard(request, { toolsListFingerprint: TOOLS_LIST_HASH }),
		{
			headers: {
				"Cache-Control": "public, max-age=3600",
				"Access-Control-Allow-Origin": "*",
			},
		},
	);
}
