import Foundation

protocol MealPlanGenerating {
    func generatePlan(for date: Date, profile: UserProfile) -> DailyPlan
}

final class MealPlanGenerator: MealPlanGenerating {
    private let recipes: [Recipe]
    private let cookingFlowGenerator = CookingFlowGenerator()

    init(recipes: [Recipe] = RecipeDatabase.all) {
        self.recipes = recipes
    }

    func generatePlan(for date: Date, profile: UserProfile) -> DailyPlan {
        let seed = daySeed(from: date)
        let filtered = filterRecipes(profile: profile)

        let breakfasts = filtered.filter { $0.mealType == .breakfast }
        let lunches = filtered.filter { $0.mealType == .lunch }
        let dinners = filtered.filter { $0.mealType == .dinner }

        let pools = [breakfasts, lunches, dinners]
        let multiplier = profile.scalingMultiplier
        let chosen = chooseRecipes(from: pools, seed: seed, multiplier: multiplier)

        let meals = chosen.map { recipe in
            scaledMeal(from: recipe, multiplier: multiplier)
        }

        let flow = cookingFlowGenerator.generateFlow(from: chosen, multiplier: multiplier)

        return DailyPlan(
            date: date,
            meals: meals,
            cookingFlow: flow,
            // The real sum of the steps the user sees, never a capped number.
            totalCookingTimeMinutes: DailyPlan.totalMinutes(of: flow)
        )
    }

    // MARK: - Private

    private func daySeed(from date: Date) -> Int {
        let calendar = Calendar.current
        let day = calendar.ordinality(of: .day, in: .era, for: date) ?? 0
        return day
    }

    private func filterRecipes(profile: UserProfile) -> [Recipe] {
        var filtered = recipes.filter { !$0.containsAllergen(profile.allergies) }

        if !profile.availableIngredients.isEmpty {
            let available = Set(profile.availableIngredients.map { $0.lowercased() })
            let withAvailable = filtered.filter { recipe in
                let recipeIngredients = recipe.ingredientNames
                let overlap = recipeIngredients.intersection(available)
                return !overlap.isEmpty
            }
            if withAvailable.count >= 3 {
                filtered = withAvailable
            }
        }

        return filtered
    }

    private func startIndex(in pool: [Recipe], seed: Int, offset: Int) -> Int {
        abs((seed * 31 + offset * 17) % pool.count)
    }

    /// Minutes one adult spends in the single cooking session for these recipes:
    /// both the combined flow and the meals' own prep times must fit.
    private func sessionMinutes(_ recipes: [Recipe], multiplier: Double) -> Int {
        let flow = cookingFlowGenerator.generateFlow(from: recipes, multiplier: multiplier)
        let prep = recipes.reduce(0) { $0 + $1.prepTimeMinutes }
        return max(DailyPlan.totalMinutes(of: flow), prep)
    }

    /// Picks today's breakfast, lunch and dinner so the whole cooking session fits
    /// `DailyPlan.sessionLimitMinutes`. Starts from the day's seeded picks (so plans
    /// still vary day to day) and changes as few meals as possible to fit.
    private func chooseRecipes(from pools: [[Recipe]], seed: Int, multiplier: Double) -> [Recipe] {
        // A meal type with no recipes (heavy allergy filtering): keep what exists.
        guard pools.allSatisfy({ !$0.isEmpty }) else {
            return pools.enumerated().compactMap { offset, pool in
                pool.isEmpty ? nil : pool[startIndex(in: pool, seed: seed, offset: offset)]
            }
        }

        let limit = DailyPlan.sessionLimitMinutes
        let starts = pools.enumerated().map { startIndex(in: $1, seed: seed, offset: $0) }
        let counts = pools.map(\.count)
        let pick = { (steps: [Int]) -> [Recipe] in
            (0..<3).map { pools[$0][(starts[$0] + steps[$0]) % counts[$0]] }
        }

        var best: (changes: Int, distance: Int, recipes: [Recipe])?
        for a in 0..<counts[0] {
            for b in 0..<counts[1] {
                for c in 0..<counts[2] {
                    let steps = [a, b, c]
                    let changes = steps.filter { $0 != 0 }.count
                    let distance = a + b + c
                    if let current = best, (changes, distance) >= (current.changes, current.distance) {
                        continue
                    }
                    let recipes = pick(steps)
                    let prep = recipes.reduce(0) { $0 + $1.prepTimeMinutes }
                    guard prep <= limit else { continue }
                    if sessionMinutes(recipes, multiplier: multiplier) <= limit {
                        best = (changes, distance, recipes)
                    }
                }
            }
        }

        if let best { return best.recipes }

        // Nothing fits (unusual filters): take the fastest of each meal.
        // The plan then shows its real, longer total rather than claiming 30.
        return pools.map { pool in pool.min { $0.prepTimeMinutes < $1.prepTimeMinutes }! }
    }

    private func scaledMeal(from recipe: Recipe, multiplier: Double) -> Meal {
        let scaledIngredients = recipe.ingredients.map { ingredient in
            MealIngredient(
                name: ingredient.name,
                baseGrams: ingredient.baseGrams * multiplier,
                unit: ingredient.unit
            )
        }

        return Meal(
            type: recipe.mealType,
            title: recipe.title,
            ingredients: scaledIngredients,
            steps: recipe.steps,
            prepTimeMinutes: recipe.prepTimeMinutes
        )
    }
}
