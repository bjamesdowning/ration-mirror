import { z } from "zod";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * UUID field for MCP tool schemas.
 * `format: uuid` inline, with no shared `$ref` id: strict MCP clients (ChatGPT)
 * reject `$ref` / `definitions` / `allOf` in tool schemas. No per-field UUID
 * regex in the catalog; the check below validates at runtime.
 */
export const UuidSchema = z
	.string()
	.meta({
		format: "uuid",
		description: "UUID",
	})
	.check((ctx) => {
		const value = typeof ctx.value === "string" ? ctx.value : "";
		if (!UUID_RE.test(value)) {
			ctx.issues.push({
				code: "custom",
				message: "Invalid UUID",
				input: ctx.value,
			});
		}
	});

/** Common units live on the field so clients that hide ration://units can still send them. */
export const UNIT_FIELD_DESCRIPTION =
	"Unit: g, kg, ml, l, unit, or an alias such as grams or cups (see ration://units).";
