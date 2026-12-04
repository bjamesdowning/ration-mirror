import { data } from "react-router";
import { z } from "zod";
import { FuelTimeZoneSchema } from "~/lib/schemas/fuel";
import { UuidSchema } from "~/lib/schemas/uuid";
import { isCalendarDate } from "./fuel-date";
import type {
	NutritionFlagContext,
	NutritionPrincipal,
} from "./service.server";
import {
	listWaterLogs,
	logWater,
	voidWaterLog,
	WaterDailyLimitError,
} from "./water.server";
import { WATER_LOG_MAX_ML } from "./water-units";

const FuelDateSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/)
	.refine(isCalendarDate, "Must be a real date");

/** POST body for one water tap. Amounts are whole millilitres. */
export const WaterLogWriteSchema = z
	.object({
		amountMl: z.number().int().min(1).max(WATER_LOG_MAX_ML),
		idempotencyKey: UuidSchema,
		fuelDate: FuelDateSchema.optional(),
		occurredAt: z.string().datetime({ offset: true }).optional(),
		fuelTimeZone: FuelTimeZoneSchema.optional(),
	})
	.strict();

async function readBody(request: Request): Promise<unknown> {
	try {
		return await request.json();
	} catch {
		throw data({ code: "invalid_request" }, { status: 400 });
	}
}

/** The day limit is a 409 the app explains; it carries what is left. */
function mapWaterError(error: unknown): never {
	if (error instanceof WaterDailyLimitError) {
		throw data(
			{
				error: error.message,
				code: error.code,
				limitMl: error.limitMl,
				remainingMl: error.remainingMl,
			},
			{ status: error.status },
		);
	}
	throw error;
}

export async function postWaterLog(
	request: Request,
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
) {
	const parsed = WaterLogWriteSchema.safeParse(await readBody(request));
	if (!parsed.success) {
		throw data({ code: "invalid_request" }, { status: 400 });
	}
	try {
		return await logWater(env, principal, flags, {
			amountMl: parsed.data.amountMl,
			idempotencyKey: parsed.data.idempotencyKey,
			fuelDate: parsed.data.fuelDate,
			occurredAt: parsed.data.occurredAt
				? new Date(parsed.data.occurredAt)
				: undefined,
			fuelTimeZone: parsed.data.fuelTimeZone,
		});
	} catch (error) {
		mapWaterError(error);
	}
}

export async function getWaterLogs(
	request: Request,
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
) {
	const params = new URL(request.url).searchParams;
	const date = params.get("date") ?? undefined;
	const zone = params.get("fuelTimeZone") ?? undefined;
	if (date !== undefined && !FuelDateSchema.safeParse(date).success) {
		throw data({ code: "invalid_request" }, { status: 400 });
	}
	if (zone !== undefined && !FuelTimeZoneSchema.safeParse(zone).success) {
		throw data({ code: "invalid_request" }, { status: 400 });
	}
	return listWaterLogs(env, principal, flags, {
		fuelDate: date,
		fuelTimeZone: zone,
	});
}

export async function deleteWaterLog(
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
	id: string,
) {
	return voidWaterLog(env, principal, flags, { id });
}
