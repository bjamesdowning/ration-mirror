/**
 * Build-time fingerprint of the published MCP tools/list (v1.13.1 finding 1).
 *
 * `publishedToolsListHash` of the full tools/list with flags off and with
 * every flag on, plus MCP_SERVER_VERSION. get_context `versions.toolsList`
 * and the server card's `toolsList.fingerprint` both carry it.
 *
 * tools-fingerprint.test.ts recomputes it and fails, printing the new value,
 * when a tool, a schema, a description, an annotation or the version changes
 * and this constant does not. Update it in the same commit.
 */
export const TOOLS_LIST_HASH = "d7082750d9964847";
