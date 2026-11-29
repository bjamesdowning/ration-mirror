import { describe, expect, it } from "vitest";
import {
	convertDockQuantitySameFamily,
	dockUnitsSameFamily,
	refuseDockFuzzyMerge,
} from "~/lib/supply-dock-match";

describe("refuseDockFuzzyMerge (#9 golden pairs)", () => {
	it("refuses oat milk into an unrelated cheese, even with a shared prefix", () => {
		expect(
			refuseDockFuzzyMerge(
				{ name: "QA Oat milk", unit: "l" },
				{ name: "QA Cheddar cheese", unit: "g" },
			),
		).toBe("name_disagrees");
	});

	it("refuses oat milk into dairy milk (food-changing word)", () => {
		expect(
			refuseDockFuzzyMerge(
				{ name: "Milk", unit: "l" },
				{ name: "Oat milk", unit: "l" },
			),
		).toBe("name_disagrees");
		expect(
			refuseDockFuzzyMerge(
				{ name: "Oat milk", unit: "l" },
				{ name: "Milk", unit: "l" },
			),
		).toBe("name_disagrees");
	});

	it("refuses a litre-to-gram fuzzy match even when the names agree", () => {
		expect(
			refuseDockFuzzyMerge(
				{ name: "Milk", unit: "l" },
				{ name: "Whole milk", unit: "g" },
			),
		).toBe("unit_family");
	});

	it("allows an agreeing name in the same unit family", () => {
		expect(
			refuseDockFuzzyMerge(
				{ name: "Milk", unit: "ml" },
				{ name: "Whole milk", unit: "l" },
			),
		).toBeNull();
		expect(
			refuseDockFuzzyMerge(
				{ name: "Eggs", unit: "unit" },
				{ name: "Large eggs", unit: "unit" },
			),
		).toBeNull();
	});

	it("refuses a different head noun (rice vs rice vinegar)", () => {
		expect(
			refuseDockFuzzyMerge(
				{ name: "Rice", unit: "g" },
				{ name: "Rice vinegar", unit: "ml" },
			),
		).toBe("name_disagrees");
	});
});

describe("dock unit family", () => {
	it("keeps mass with mass and volume with volume", () => {
		expect(dockUnitsSameFamily("g", "kg")).toBe(true);
		expect(dockUnitsSameFamily("oz", "g")).toBe(true);
		expect(dockUnitsSameFamily("ml", "l")).toBe(true);
		expect(dockUnitsSameFamily("l", "g")).toBe(false);
		expect(dockUnitsSameFamily("ml", "kg")).toBe(false);
	});

	it("converts within a family and never through density", () => {
		expect(convertDockQuantitySameFamily(500, "ml", "l")).toBeCloseTo(0.5);
		expect(convertDockQuantitySameFamily(1, "kg", "g")).toBe(1000);
		expect(convertDockQuantitySameFamily(1, "l", "g")).toBeNull();
	});
});
