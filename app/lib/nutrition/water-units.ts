import type { UnitDisplayMode } from "~/lib/unit-display-mode";

/**
 * Water amounts are stored in whole millilitres. Display follows the person's
 * unit display mode: ml and L for Metric and Original, US fl oz for Imperial
 * and Cooking. The Swift twin is `WaterUnits` in ios/Ration/Features/Fuel and
 * shares these test cases.
 */
export const ML_PER_US_FL_OZ = 29.5735;

/** Most one water log may hold. */
export const WATER_LOG_MAX_ML = 5_000;
/** Most water one Fuel day may hold. */
export const WATER_DAY_MAX_ML = 10_000;

export type WaterUnit = "ml" | "l" | "fl_oz";
export type WaterSystem = "metric" | "us";

export function waterSystemFor(
	mode: UnitDisplayMode | null | undefined,
): WaterSystem {
	return mode === "imperial" || mode === "cooking" ? "us" : "metric";
}

/** Whole millilitres for an amount in `unit`. NaN for a non-finite amount. */
export function toWaterMl(amount: number, unit: WaterUnit): number {
	if (!Number.isFinite(amount)) return Number.NaN;
	switch (unit) {
		case "ml":
			return Math.round(amount);
		case "l":
			return Math.round(amount * 1000);
		case "fl_oz":
			return Math.round(amount * ML_PER_US_FL_OZ);
	}
}

export function mlToFlOz(ml: number): number {
	return ml / ML_PER_US_FL_OZ;
}

/** Default tap amount before the person picks one: 250 ml or 8 fl oz. */
export function defaultWaterTapMl(system: WaterSystem): number {
	return system === "us" ? toWaterMl(8, "fl_oz") : 250;
}

/** Sheet presets in ml. Metric 150/250/330/500 ml; US 5/8/12/16 fl oz. */
export function waterPresetsMl(system: WaterSystem): number[] {
	return system === "us"
		? [5, 8, 12, 16].map((oz) => toWaterMl(oz, "fl_oz"))
		: [150, 250, 330, 500];
}

function trimZero(text: string): string {
	return text.endsWith(".0") ? text.slice(0, -2) : text;
}

function groupThousands(value: number): string {
	return Math.round(value)
		.toString()
		.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Rounds down so a value just under a goal never reads as the goal. */
function oneDecimal(value: number, floor: boolean): string {
	const scaled = floor ? Math.floor(value * 10 + 1e-9) : Math.round(value * 10);
	return trimZero((scaled / 10).toFixed(1));
}

/** One amount: `250 ml`, `1.2 L`, or `8 fl oz`. */
export function formatWaterAmount(ml: number, system: WaterSystem): string {
	const safe = Math.max(0, Math.round(ml));
	if (system === "us") {
		const oz = mlToFlOz(safe);
		return `${oz < 10 ? oneDecimal(oz, false) : groupThousands(oz)} fl oz`;
	}
	if (safe < 1000) return `${safe} ml`;
	return `${oneDecimal(safe / 1000, false)} L`;
}

/**
 * Bar value text: `1.2 / 2.5 L`, `250 / 750 ml`, or `40 / 64 fl oz`. The
 * goal picks the unit. Below the goal the total rounds down; US amounts show
 * one decimal within 1 fl oz of the goal. Without a goal, just the total.
 */
export function formatWaterProgress(
	totalMl: number,
	goalMl: number | null,
	system: WaterSystem,
): string {
	const total = Math.max(0, Math.round(totalMl));
	if (goalMl == null || goalMl <= 0) return formatWaterAmount(total, system);
	const below = total < goalMl;
	if (system === "us") {
		const totalOz = mlToFlOz(total);
		const goalOz = mlToFlOz(goalMl);
		const near = below && goalOz - totalOz < 1;
		const shownTotal = near
			? oneDecimal(totalOz, true)
			: groupThousands(below ? Math.floor(totalOz) : Math.round(totalOz));
		return `${shownTotal} / ${groupThousands(goalOz)} fl oz`;
	}
	if (goalMl < 1000) {
		return `${groupThousands(total)} / ${groupThousands(goalMl)} ml`;
	}
	return `${oneDecimal(total / 1000, below)} / ${oneDecimal(goalMl / 1000, false)} L`;
}

/** Over-goal caption, e.g. `+300 ml`. Null at or under the goal. */
export function formatWaterOverGoal(
	totalMl: number,
	goalMl: number | null,
	system: WaterSystem,
): string | null {
	if (goalMl == null || goalMl <= 0 || totalMl <= goalMl) return null;
	return `+${formatWaterAmount(totalMl - goalMl, system)}`;
}

/** VoiceOver: "Water, 1,200 of 2,500 millilitres". */
export function spokenWaterProgress(
	totalMl: number,
	goalMl: number | null,
	system: WaterSystem,
): string {
	const total = Math.max(0, Math.round(totalMl));
	if (system === "us") {
		const oz = groupThousands(mlToFlOz(total));
		return goalMl != null && goalMl > 0
			? `Water, ${oz} of ${groupThousands(mlToFlOz(goalMl))} fluid ounces`
			: `Water, ${oz} fluid ounces`;
	}
	return goalMl != null && goalMl > 0
		? `Water, ${groupThousands(total)} of ${groupThousands(goalMl)} millilitres`
		: `Water, ${groupThousands(total)} millilitres`;
}
