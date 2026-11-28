/**
 * Agent-side filter for Galley matches (#14).
 *
 * The shared matcher (`matchMeals`, also used by the web Hub and iOS Galley)
 * scores a Meal with no required ingredients as 100% cookable. That is right
 * for nothing an agent should act on, so `match_meals` and
 * `propose_manifest_plan` split those Meals out here instead of changing the
 * shared engine.
 */

type MatchedMealIngredient = { isOptional?: boolean | null };

type MatchedMeal = {
	meal: { ingredients?: readonly MatchedMealIngredient[] | null };
};

/** True when the Meal has at least one ingredient that is not optional. */
export function mealHasRequiredIngredients(
	ingredients: readonly MatchedMealIngredient[] | null | undefined,
): boolean {
	return (ingredients ?? []).some(
		(ingredient) => ingredient.isOptional !== true,
	);
}

/**
 * Split matches into Meals that can rank (`ranked`, order kept) and Meals with
 * no required ingredients (`needsIngredients`, order kept).
 */
export function splitMealsNeedingIngredients<T extends MatchedMeal>(
	results: readonly T[],
): { ranked: T[]; needsIngredients: T[] } {
	const ranked: T[] = [];
	const needsIngredients: T[] = [];
	for (const result of results) {
		if (mealHasRequiredIngredients(result.meal.ingredients)) {
			ranked.push(result);
		} else {
			needsIngredients.push(result);
		}
	}
	return { ranked, needsIngredients };
}
