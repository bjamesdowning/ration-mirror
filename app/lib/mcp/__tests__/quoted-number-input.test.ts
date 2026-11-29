import { describe, expect, it } from "vitest";
import { parseMcpCargoNutrition } from "~/lib/mcp/cargo-nutrition-input";

/** 1.11.49 live-check gap 4: "120" was silently coerced to 120. */
describe("quoted numbers in MCP Cargo nutrition", () => {
	it("refuses a quoted required macro and names the field", () => {
		const out = parseMcpCargoNutrition({
			energyKcal: "120",
			proteinG: 3,
			fatG: 1,
			carbG: 20,
		});
		expect(out).toMatchObject({
			kind: "invalid",
			field: "nutrition.energyKcal",
		});
		expect((out as { message: string }).message).toContain(
			'not the string "120"',
		);
	});

	it("refuses a quoted optional nutrient", () => {
		expect(
			parseMcpCargoNutrition({
				energyKcal: 120,
				proteinG: 3,
				fatG: 1,
				carbG: 20,
				sugarG: "4",
			}),
		).toMatchObject({ kind: "invalid", field: "nutrition.sugarG" });
	});

	it("refuses a quoted alias value under the canonical field", () => {
		expect(
			parseMcpCargoNutrition({
				calories: "120",
				proteinG: 3,
				fatG: 1,
				carbG: 20,
			}),
		).toMatchObject({ kind: "invalid", field: "nutrition.energyKcal" });
	});

	it("refuses a quoted gramsPerUnit", () => {
		expect(
			parseMcpCargoNutrition({
				energyKcal: 120,
				proteinG: 3,
				fatG: 1,
				carbG: 20,
				gramsPerUnit: "50",
			}),
		).toMatchObject({ kind: "invalid", field: "nutrition.gramsPerUnit" });
	});

	it("still accepts plain JSON numbers", () => {
		expect(
			parseMcpCargoNutrition({
				energyKcal: 120,
				proteinG: 3,
				fatG: 1,
				carbG: 20,
			}),
		).toMatchObject({ kind: "set", per100g: { energyKcal: 120 } });
	});
});
