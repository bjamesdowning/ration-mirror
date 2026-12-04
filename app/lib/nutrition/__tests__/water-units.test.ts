import { describe, expect, it } from "vitest";
import {
	defaultWaterTapMl,
	formatWaterAmount,
	formatWaterOverGoal,
	formatWaterProgress,
	spokenWaterProgress,
	toWaterMl,
	waterPresetsMl,
	waterSystemFor,
} from "../water-units";

/** Shared with the Swift twin (`WaterUnitsTests`). Keep the cases in step. */
describe("water units", () => {
	it("follows the unit display mode", () => {
		expect(waterSystemFor("metric")).toBe("metric");
		expect(waterSystemFor("original")).toBe("metric");
		expect(waterSystemFor(null)).toBe("metric");
		expect(waterSystemFor("imperial")).toBe("us");
		expect(waterSystemFor("cooking")).toBe("us");
	});

	it("converts to whole ml", () => {
		expect(toWaterMl(250, "ml")).toBe(250);
		expect(toWaterMl(0.5, "l")).toBe(500);
		expect(toWaterMl(8, "fl_oz")).toBe(237);
		expect(toWaterMl(16, "fl_oz")).toBe(473);
		expect(toWaterMl(1.25, "l")).toBe(1250);
		expect(Number.isNaN(toWaterMl(Number.NaN, "ml"))).toBe(true);
	});

	it("taps 250 ml or 8 fl oz by default, with four presets", () => {
		expect(defaultWaterTapMl("metric")).toBe(250);
		expect(defaultWaterTapMl("us")).toBe(237);
		expect(waterPresetsMl("metric")).toEqual([150, 250, 330, 500]);
		expect(waterPresetsMl("us")).toEqual([148, 237, 355, 473]);
	});

	it("formats one amount", () => {
		expect(formatWaterAmount(250, "metric")).toBe("250 ml");
		expect(formatWaterAmount(1000, "metric")).toBe("1 L");
		expect(formatWaterAmount(1250, "metric")).toBe("1.3 L");
		expect(formatWaterAmount(237, "us")).toBe("8 fl oz");
		expect(formatWaterAmount(2366, "us")).toBe("80 fl oz");
	});

	it("formats progress without reading a near miss as the goal", () => {
		expect(formatWaterProgress(1200, 2500, "metric")).toBe("1.2 / 2.5 L");
		expect(formatWaterProgress(2490, 2500, "metric")).toBe("2.4 / 2.5 L");
		expect(formatWaterProgress(2500, 2500, "metric")).toBe("2.5 / 2.5 L");
		expect(formatWaterProgress(250, 750, "metric")).toBe("250 / 750 ml");
		expect(formatWaterProgress(400, null, "metric")).toBe("400 ml");
		expect(formatWaterProgress(1183, 1893, "us")).toBe("40 / 64 fl oz");
		expect(formatWaterProgress(1880, 1893, "us")).toBe("63.5 / 64 fl oz");
	});

	it("shows the amount over the goal and a spoken label", () => {
		expect(formatWaterOverGoal(2800, 2500, "metric")).toBe("+300 ml");
		expect(formatWaterOverGoal(2500, 2500, "metric")).toBeNull();
		expect(formatWaterOverGoal(2800, null, "metric")).toBeNull();
		expect(spokenWaterProgress(1200, 2500, "metric")).toBe(
			"Water, 1,200 of 2,500 millilitres",
		);
		expect(spokenWaterProgress(237, null, "us")).toBe("Water, 8 fluid ounces");
	});
});
