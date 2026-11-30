import { AI_CATALOG_MEDIA_TYPE, buildAiCatalog } from "~/lib/agent-readiness";

/** Domain-level AI Catalog (#24): points at the MCP server card. */
export async function loader({ request }: { request: Request }) {
	return Response.json(buildAiCatalog(request), {
		headers: {
			"Content-Type": AI_CATALOG_MEDIA_TYPE,
			"Cache-Control": "public, max-age=3600",
			"Access-Control-Allow-Origin": "*",
		},
	});
}
