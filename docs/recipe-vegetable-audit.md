# Recipe vegetable, protein, and iron audit

Audit date: 2027-01-01. Protein is the recorded per-serving macro. Iron and vitamin C are per serving from `dailyNutrition` at four servings, the same calculation the recipe pages use. A blank iron cell means at least one ingredient row has no iron observation. Vegetable grams are edible nutrition-row grams of vegetables in the four-serving batch, divided by four.

## Decisions in this change

- Delete: every published pork recipe, the chaffle, and five duplicate salmon dinners. Salmon stays as the household lemon-salmon dinner and creamy Tuscan salmon.
- Upgrade or rewrite: vegetable-poor chicken, beef, shrimp, and cod recipes, plus pork bacon and sausage swapped to turkey bacon and chicken sausage.
- New: lamb, beef, and cod skillets with spinach and other vegetables cooked into the pan.
- Sides: existing `sides` arrays were left unchanged. New recipes list keto vegetable sides. Non-keto lentils are a shared-table direction, cooked in a separate pot and added only to non-keto bowls, because `sides` are keto accompaniments and `familyOptions` are the existing starch model.

## Protein mix

Published recipes after this change: 113.

- chicken: 61
- beef: 19
- shrimp: 13
- fish: 7
- turkey: 5
- vegetarian: 4
- seafood: 2
- plant-forward: 1
- lamb: 1

Chicken remains the primary protein. White fish (cod and tilapia) stays in the mix. Lamb and beef add iron-rich red meat. Salmon is limited to two dinners. Pork is gone from the published set.

Distinct plant-food names counted loosely from ingredient names: 132. Gaps that remain: few fermented foods, no chia, limited kale, and many publisher recipes still under 100 g vegetables per serving. Those recipes are listed below as later upgrade batches.

## Published recipes

| Recipe | Verdict | Protein g | Iron mg | Vitamin C mg | Veg g/serving | Note |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| Lemon salmon and asparagus (`lemon-salmon-and-asparagus`) | keep | 39.0 | 3.51 | 16.6 | 114 | Kept as one of the two salmon dinners. |
| Smoky chicken thighs and broccoli (`smoky-chicken-thighs-and-broccoli`) | keep | 37.9 | 2.47 | 102.7 | 114 | Already vegetable-forward enough for this batch. |
| Pesto cod and zucchini (`pesto-cod-and-zucchini`) | keep | 33.9 | 1.83 | 33.6 | 170 | Already vegetable-forward enough for this batch. |
| Spinach, feta, and hemp frittata (`spinach-feta-and-hemp-frittata`) | keep | 30.3 | 6.10 | 9.2 | 149 | Already vegetable-forward enough for this batch. |
| Keto zuppa toscana (`keto-zuppa-toscana`) | upgrade | 21.8 | — | — | 247 | Vegetables, protein, or pork swap in this change. |
| Shawarma chicken bowls (`shawarma-chicken-bowls`) | keep | 39.7 | 3.45 | 60.4 | 187 | Already vegetable-forward enough for this batch. |
| Sheet-pan chicken fajitas (`sheet-pan-chicken-fajitas`) | keep | 37.5 | 3.06 | 104.5 | 126 | Already vegetable-forward enough for this batch. |
| Salsa verde shredded chicken (`salsa-verde-shredded-chicken`) | keep | 38.6 | 2.95 | 51.9 | 114 | Already vegetable-forward enough for this batch. |
| Greek turkey patties (`greek-turkey-patties`) | keep | 39.9 | 3.21 | 5.2 | 111 | Already vegetable-forward enough for this batch. |
| Lemon chicken and green beans (`lemon-chicken-potatoes-and-green-beans`) | keep | 36.6 | 2.65 | 17.1 | 114 | Already vegetable-forward enough for this batch. |
| Pan-fried Greek turkey patties (`pan-fried-greek-turkey-patties`) | keep | 39.9 | 3.21 | 5.2 | 111 | Already vegetable-forward enough for this batch. |
| Avocado-lime smoothie (`avocado-lime-smoothie`) | later upgrade | 12.8 | 0.67 | 7.2 | 50 | Still under 100 g vegetables per serving; next batch. |
| Strawberry-avocado smoothie (`strawberry-avocado-smoothie`) | later upgrade | 12.6 | 0.71 | 27.2 | 0 | Still under 100 g vegetables per serving; next batch. |
| Strawberry-hemp smoothie (`strawberry-hemp-smoothie`) | later upgrade | 16.7 | 1.34 | 25.9 | 0 | Still under 100 g vegetables per serving; next batch. |
| Cucumber-spinach-lime smoothie (`cucumber-spinach-lime-smoothie`) | later upgrade | 12.7 | 0.99 | 8.5 | 90 | Still under 100 g vegetables per serving; next batch. |
| One-pan keto green chili chicken (`one-pan-keto-green-chili-chicken`) | upgrade | 49.1 | 5.23 | 84.2 | 210 | Vegetables, protein, or pork swap in this change. |
| Honey Mustard Chicken Sheet Pan Dinner (keto + low carb) (`source-honey-mustard-chicken-sheet-pan-dinner-keto-low-carb`) | keep | 42.1 | — | — | 132 | Already vegetable-forward enough for this batch. |
| One Pan Cheesy Fajita Chicken (keto + low carb) (`source-one-pan-cheesy-fajita-chicken-keto-low-carb`) | later upgrade | 47.2 | 1.48 | 57.6 | 65 | Still under 100 g vegetables per serving; next batch. |
| Keto Jalapeño Chicken (`source-keto-jalapen-o-chicken`) | later upgrade | 46.8 | 1.26 | 10.1 | 27 | Still under 100 g vegetables per serving; next batch. |
| Keto Broccoli Cheddar Chicken (`source-keto-broccoli-cheddar-chicken`) | keep | 40.8 | 1.69 | 101.9 | 114 | Already vegetable-forward enough for this batch. |
| Sesame Chicken Keto Stir Fry (`source-sesame-chicken-keto-stir-fry`) | later upgrade | 41.1 | — | — | 52 | Still under 100 g vegetables per serving; next batch. |
| One Pan Mushroom Chicken (keto + low carb) (`source-one-pan-mushroom-chicken-keto-low-carb`) | later upgrade | 31.7 | 0.94 | 1.5 | 57 | Still under 100 g vegetables per serving; next batch. |
| Keto Slow Cooker Zesty Ranch Chicken (`source-keto-slow-cooker-zesty-ranch-chicken`) | upgrade | 30.1 | 3.58 | — | 132 | Vegetables, protein, or pork swap in this change. |
| Skillet Creamy Lemon Chicken with Cauliflower (`source-skillet-creamy-lemon-chicken-with-cauliflower`) | keep | 28.5 | 1.18 | 56.4 | 107 | Already vegetable-forward enough for this batch. |
| Creamy Buffalo Chicken Cauliflower Casserole (`source-creamy-buffalo-chicken-cauliflower-casserole`) | later upgrade | 48.2 | 1.97 | 48.3 | 89 | Still under 100 g vegetables per serving; next batch. |
| Keto Butter Chicken (Family Favorite) (`source-keto-butter-chicken-family-favorite`) | upgrade | 39.7 | 5.61 | 74.0 | 189 | Vegetables, protein, or pork swap in this change. |
| Greek Chicken Marinade Sheet Pan Dinner (`source-greek-chicken-marinade-sheet-pan-dinner`) | keep | 35.9 | 2.53 | 129.8 | 195 | Already vegetable-forward enough for this batch. |
| Easy Creamy Chicken Marsala Recipe (`source-easy-creamy-chicken-marsala-recipe`) | upgrade | 33.8 | 4.35 | 36.8 | 201 | Vegetables, protein, or pork swap in this change. |
| Chicken Taco Casserole (`source-chicken-taco-casserole`) | upgrade | 39.5 | 4.30 | 71.6 | 231 | Vegetables, protein, or pork swap in this change. |
| Cheesy Chicken Zucchini Boats Recipe (`source-cheesy-chicken-zucchini-boats-recipe`) | upgrade | 37.8 | — | — | 216 | Vegetables, protein, or pork swap in this change. |
| Asparagus Stuffed Chicken (low carb + keto) (`source-asparagus-stuffed-chicken-low-carb-keto`) | later upgrade | 47.0 | 2.19 | 3.2 | 48 | Still under 100 g vegetables per serving; next batch. |
| Crockpot Shredded Chicken (`source-crockpot-shredded-chicken`) | upgrade | 43.5 | 4.15 | 71.6 | 199 | Vegetables, protein, or pork swap in this change. |
| Cheesy Chicken Enchilada Soup (`source-cheesy-chicken-enchilada-soup`) | later upgrade | 33.8 | 1.07 | 22.0 | 69 | Still under 100 g vegetables per serving; next batch. |
| Bacon Wrapped Chicken with Avocado Salsa (`source-bacon-wrapped-chicken-with-avocado-salsa`) | upgrade | 58.7 | 5.48 | — | 160 | Vegetables, protein, or pork swap in this change. |
| Jalapeño Popper Stuffed Chicken Breast (`source-jalapen-o-popper-stuffed-chicken-breast`) | upgrade | 48.9 | 3.96 | — | 119 | Vegetables, protein, or pork swap in this change. |
| Perfect Roast Chicken (`source-perfect-roast-chicken`) | later upgrade | 43.2 | 3.46 | 15.8 | 28 | Still under 100 g vegetables per serving; next batch. |
| Jalapeno Popper Chicken Skillet (keto + low carb) (`source-jalapeno-popper-chicken-skillet-keto-low-carb`) | upgrade | 49.0 | 5.15 | 77.5 | 196 | Vegetables, protein, or pork swap in this change. |
| Cajun Chicken Sausage and Cabbage Skillet (`source-cajun-chicken-sausage-and-cabbage-skillet`) | upgrade | 39.9 | — | 90.8 | 203 | Vegetables, protein, or pork swap in this change. |
| Spinach Artichoke Stuffed Chicken (low carb + keto) (`source-spinach-artichoke-stuffed-chicken-low-carb-keto`) | later upgrade | 43.7 | 1.57 | 2.9 | 8 | Still under 100 g vegetables per serving; next batch. |
| Broccoli and Cheese Stuffed Chicken Breasts (`source-broccoli-and-cheese-stuffed-chicken-breasts`) | later upgrade | 42.9 | 0.88 | 15.3 | 17 | Still under 100 g vegetables per serving; next batch. |
| Chicken Cheesesteak Skillet (`source-chicken-cheesesteak-skillet`) | keep | 35.5 | 1.34 | 50.5 | 120 | Already vegetable-forward enough for this batch. |
| Keto Asian Chicken Lettuce Wraps (`source-keto-asian-chicken-lettuce-wraps`) | later upgrade | 30.3 | — | — | 57 | Still under 100 g vegetables per serving; next batch. |
| Cabbage Casserole with Ground Beef (`source-cabbage-casserole-with-ground-beef`) | keep | 20.9 | 2.62 | 22.7 | 104 | Already vegetable-forward enough for this batch. |
| Keto Cheeseburger Casserole Skillet (`source-keto-cheeseburger-casserole-skillet`) | upgrade | 40.1 | 6.75 | — | 209 | Vegetables, protein, or pork swap in this change. |
| Steak and Eggs (keto + low carb) (`source-steak-and-eggs-keto-low-carb`) | upgrade | 50.2 | 9.11 | 35.0 | 114 | Vegetables, protein, or pork swap in this change. |
| Steak Rolls (`source-steak-rolls`) | later upgrade | 38.0 | 3.27 | 24.6 | 66 | Still under 100 g vegetables per serving; next batch. |
| Keto Beef Stroganoff (`source-keto-beef-stroganoff`) | later upgrade | 30.7 | 3.32 | — | 50 | Still under 100 g vegetables per serving; next batch. |
| The BEST Keto Chili Recipe (`source-the-best-keto-chili-recipe`) | later upgrade | 26.6 | 4.76 | 25.7 | 52 | Still under 100 g vegetables per serving; next batch. |
| Low Carb Taco Casserole (`source-low-carb-taco-casserole`) | keep | 31.4 | 4.03 | 41.5 | 141 | Already vegetable-forward enough for this batch. |
| One Pan Keto Philly Cheesesteak (`source-one-pan-keto-philly-cheesesteak`) | later upgrade | 22.8 | 1.80 | 50.0 | 66 | Still under 100 g vegetables per serving; next batch. |
| Grilled Shrimp Skewers (`source-grilled-shrimp-skewers`) | upgrade | 25.6 | 1.29 | 75.9 | 75 | Vegetables, protein, or pork swap in this change. |
| Lemon Garlic Shrimp and Broccolini Sheet Pan Meal (`source-lemon-garlic-shrimp-and-broccolini-sheet-pan-meal`) | later upgrade | 17.8 | 0.94 | 75.1 | 75 | Still under 100 g vegetables per serving; next batch. |
| Cilantro Lime Shrimp and Cauliflower Rice (keto + low carb) (`source-cilantro-lime-shrimp-and-cauliflower-rice-keto-low-carb`) | later upgrade | 17.7 | 1.03 | 47.6 | 85 | Still under 100 g vegetables per serving; next batch. |
| Lobster Bisque (low carb + keto) (`source-lobster-bisque-low-carb-keto`) | later upgrade | 17.8 | 0.74 | 6.1 | 45 | Still under 100 g vegetables per serving; next batch. |
| Keto Shrimp and Broccoli Recipe (`source-keto-shrimp-and-broccoli-recipe`) | later upgrade | 18.6 | — | — | 75 | Still under 100 g vegetables per serving; next batch. |
| Keto Parmesan Tilapia and Asparagus for One (`source-keto-parmesan-tilapia-and-asparagus-for-one`) | keep | 32.4 | 3.72 | 17.3 | 130 | Already vegetable-forward enough for this batch. |
| Keto Cajun Shrimp (`source-keto-cajun-shrimp`) | later upgrade | 16.2 | 0.58 | 0.5 | 0 | Still under 100 g vegetables per serving; next batch. |
| Creamy Chicken Breast in Spinach Parmesan Sauce (`source-creamy-chicken-breast-in-spinach-parmesan-sauce`) | later upgrade | 36.7 | 1.71 | 27.4 | 67 | Still under 100 g vegetables per serving; next batch. |
| One Pan Shrimp and Asparagus (`source-one-pan-shrimp-and-asparagus`) | keep | 27.6 | 4.46 | 17.4 | 170 | Already vegetable-forward enough for this batch. |
| Blackened Shrimp and Asparagus Skillet (20 Minutes) (`source-blackened-shrimp-and-asparagus-skillet-20-minutes`) | keep | 19.9 | 4.89 | 15.4 | 170 | Already vegetable-forward enough for this batch. |
| Lemon Garlic Butter Chicken and Green Beans Skillet (`source-lemon-garlic-butter-chicken-and-green-beans-skillet`) | keep | 23.7 | 3.41 | 38.1 | 151 | Already vegetable-forward enough for this batch. |
| Garlic Butter Chicken Bites with Lemon Asparagus (`source-garlic-butter-chicken-bites-with-lemon-asparagus`) | keep | 37.3 | 3.46 | 20.0 | 113 | Already vegetable-forward enough for this batch. |
| Creamy Tuscan Salmon Recipe (`source-creamy-tuscan-salmon-recipe`) | later upgrade | 43.5 | 2.18 | 35.1 | 60 | Kept as one of the two salmon dinners. |
| Lemon Garlic Steak and Broccoli Skillet (`source-lemon-garlic-steak-and-broccoli-skillet`) | keep | 40.7 | 6.17 | 144.2 | 150 | Already vegetable-forward enough for this batch. |
| Garlic Butter Steak Bites with Lemon Zucchini Noodles (`source-garlic-butter-steak-bites-with-lemon-zucchini-noodles`) | keep | 32.5 | 4.64 | 43.3 | 196 | Already vegetable-forward enough for this batch. |
| 15-Minute Lemon Garlic Butter Steak with Zucchini Noodles (`source-15-minute-lemon-garlic-butter-steak-with-zucchini-noodles`) | keep | 41.9 | 4.38 | 53.6 | 196 | Already vegetable-forward enough for this batch. |
| Garlic Butter Shrimp and Broccoli Skillet (`source-garlic-butter-shrimp-and-broccoli-skillet`) | keep | 28.7 | 2.18 | 159.6 | 170 | Already vegetable-forward enough for this batch. |
| Sheet Pan Shrimp Fajitas (`source-sheet-pan-shrimp-fajitas`) | later upgrade | 16.2 | 0.99 | 41.9 | 39 | Still under 100 g vegetables per serving; next batch. |
| Garlic Butter Cod with Lemon Asparagus Skillet (`source-garlic-butter-cod-with-lemon-asparagus-skillet`) | keep | 33.3 | 3.35 | 21.5 | 113 | Already vegetable-forward enough for this batch. |
| Asado Chicken Breast with Sauteed Lemon Zucchini (`source-asado-chicken-breast-with-sauteed-lemon-zucchini`) | later upgrade | 78.8 | 3.15 | 25.5 | 98 | Still under 100 g vegetables per serving; next batch. |
| Garlic Butter Chicken Bites with Zucchini Noodles (`source-garlic-butter-chicken-bites-with-zucchini-noodles`) | keep | 37.2 | 1.95 | 50.1 | 197 | Already vegetable-forward enough for this batch. |
| Lemon Garlic Butter Baked Cod Fillets (`source-lemon-garlic-butter-baked-cod-fillets`) | upgrade | 35.5 | 4.48 | 78.9 | 189 | Vegetables, protein, or pork swap in this change. |
| Lemon Garlic Butter Shrimp with Zucchini Noodles (`source-lemon-garlic-butter-shrimp-with-zucchini-noodles`) | keep | 18.4 | 1.42 | 43.8 | 196 | Already vegetable-forward enough for this batch. |
| Creamy Cajun Shrimp with Sausage (`source-creamy-cajun-shrimp-with-sausage`) | upgrade | 36.9 | — | 114.6 | 86 | Vegetables, protein, or pork swap in this change. |
| Garlic Butter Shrimp with Lemon Parmesan Cauliflower Rice (`source-garlic-butter-shrimp-with-lemon-parmesan-cauliflower-rice`) | keep | 30.8 | 1.51 | 81.7 | 154 | Already vegetable-forward enough for this batch. |
| Cheesy Garlic Burgers with Lemon Butter Zucchini Noodles (`source-cheesy-garlic-burgers-with-lemon-butter-zucchini-noodles`) | keep | 38.0 | 4.91 | 50.0 | 196 | Already vegetable-forward enough for this batch. |
| Garlic Butter Ground Turkey with Cauliflower (`source-garlic-butter-ground-turkey-with-cauliflower`) | later upgrade | 24.8 | 2.22 | 42.1 | 63 | Still under 100 g vegetables per serving; next batch. |
| Garlic Butter Chicken with Cauliflower Rice (`source-garlic-butter-chicken-with-cauliflower-rice`) | keep | 37.8 | 1.76 | 83.0 | 167 | Already vegetable-forward enough for this batch. |
| Lemon Garlic Butter Steak with Spinach (`source-lemon-garlic-butter-steak-with-spinach`) | keep | 93.7 | 15.01 | 101.1 | 284 | Already vegetable-forward enough for this batch. |
| Cowboy Butter Chicken with Zucchini Noodles (15-Minute) (`source-cowboy-butter-chicken-with-zucchini-noodles-15-minute`) | keep | 36.5 | 1.66 | 42.9 | 147 | Already vegetable-forward enough for this batch. |
| Creamy Garlic Pesto Chicken (`source-creamy-garlic-pesto-chicken`) | keep | 39.0 | 1.85 | 130.3 | 117 | Already vegetable-forward enough for this batch. |
| Garlic Herb Butter Chicken Thighs with Asparagus (`source-garlic-herb-butter-chicken-thighs-with-asparagus`) | keep | 19.7 | 3.52 | 18.4 | 113 | Already vegetable-forward enough for this batch. |
| Easy Chicken Fajitas (`source-easy-chicken-fajitas`) | keep | 37.0 | 2.64 | 118.7 | 117 | Already vegetable-forward enough for this batch. |
| Creamy Fajita Chicken Breasts Skillet (`source-creamy-fajita-chicken-breasts-skillet`) | later upgrade | 46.4 | 1.85 | 80.0 | 87 | Still under 100 g vegetables per serving; next batch. |
| Cheesy Turkey Meatballs with Cauliflower Rice (`source-cheesy-turkey-meatballs-with-cauliflower-rice`) | later upgrade | 40.1 | 3.14 | 59.8 | 80 | Still under 100 g vegetables per serving; next batch. |
| Tomato Spinach Chicken Skillet (Low Carb - Keto) (`source-tomato-spinach-chicken-skillet-low-carb-keto`) | keep | 54.1 | 2.37 | 32.6 | 194 | Already vegetable-forward enough for this batch. |
| Paprika Chicken Thighs with Lemon Zucchini Skillet (`source-paprika-chicken-thighs-with-lemon-zucchini-skillet`) | keep | 22.6 | 2.07 | 35.0 | 163 | Already vegetable-forward enough for this batch. |
| Lemon Garlic Butter Chicken and Zucchini Noodles Skillet (`source-lemon-garlic-butter-chicken-and-zucchini-noodles-skillet`) | keep | 18.0 | 2.15 | 50.2 | 196 | Already vegetable-forward enough for this batch. |
| 10-Minute Sheet Pan Steak with Lemon Zucchini (`source-10-minute-sheet-pan-steak-with-lemon-zucchini`) | keep | 39.0 | 5.62 | 36.4 | 147 | Already vegetable-forward enough for this batch. |
| Creamy Garlic Shrimp with Spinach (10-Minute) (`source-creamy-garlic-shrimp-with-spinach-10-minute`) | later upgrade | 26.9 | 1.71 | 12.5 | 36 | Still under 100 g vegetables per serving; next batch. |
| Lemon Garlic Butter Chicken Tenders Recipe (`source-lemon-garlic-butter-chicken-tenders-recipe`) | keep | 54.1 | 2.80 | 28.6 | 114 | Already vegetable-forward enough for this batch. |
| Parmesan Chicken Casserole and Cauliflower Steaks (`source-parmesan-chicken-casserole-and-cauliflower-steaks`) | later upgrade | 30.5 | 1.33 | 49.6 | 98 | Still under 100 g vegetables per serving; next batch. |
| Creamy Ground Beef and Cauliflower Rice Casserole (`source-creamy-ground-beef-and-cauliflower-rice-casserole`) | keep | 33.7 | 3.41 | 41.4 | 131 | Already vegetable-forward enough for this batch. |
| 15-Minute Broccoli Chicken in Cream Cheese Sundried Tomato Sauce (`source-15-minute-broccoli-chicken-in-cream-cheese-sundried-tomato-sauce`) | later upgrade | 32.9 | 1.67 | 43.9 | 53 | Still under 100 g vegetables per serving; next batch. |
| Chicken Burrito Bowls with Cauliflower (`source-chicken-burrito-bowls-with-cauliflower`) | keep | 37.6 | 3.00 | 79.6 | 221 | Already vegetable-forward enough for this batch. |
| Garlic Butter Turkey Meatballs with Zucchini Noodles (`source-garlic-butter-turkey-meatballs-with-zucchini-noodles`) | upgrade | 27.5 | 2.52 | 41.2 | 198 | Vegetables, protein, or pork swap in this change. |
| Egg Roll Bowls with Chicken and Cabbage (`source-egg-roll-bowls-with-chicken-and-cabbage`) | upgrade | 22.7 | 2.03 | 42.1 | 135 | Vegetables, protein, or pork swap in this change. |
| Mexican Cauliflower Rice with Cheesy Steak Roll-Ups (`source-mexican-cauliflower-rice-with-cheesy-steak-roll-ups`) | keep | 35.0 | 3.96 | 125.7 | 198 | Already vegetable-forward enough for this batch. |
| Buttery Garlic Herb Chicken and Lemon Parmesan Cauliflower Rice (`source-buttery-garlic-herb-chicken-and-lemon-parmesan-cauliflower-rice`) | later upgrade | 26.7 | 1.89 | 45.1 | 85 | Still under 100 g vegetables per serving; next batch. |
| Garlic Butter Steak and Green Beans (`source-garlic-butter-steak-and-green-beans`) | keep | 39.0 | 5.51 | 39.5 | 152 | Already vegetable-forward enough for this batch. |
| Taco Chicken Tenders with Lemon Garlic Butter Zucchini Noodles (`source-taco-chicken-tenders-with-lemon-garlic-butter-zucchini-noodles`) | keep | 54.1 | 2.13 | 48.0 | 196 | Already vegetable-forward enough for this batch. |
| One-Pan Lemon Butter Chicken with Asparagus (`source-one-pan-lemon-butter-chicken-with-asparagus`) | keep | 56.6 | 4.26 | — | 113 | Already vegetable-forward enough for this batch. |
| Beef and Cauliflower Rice Burrito Bowl (`source-beef-and-cauliflower-rice-burrito-bowl`) | keep | 42.1 | 5.18 | 121.0 | 276 | Already vegetable-forward enough for this batch. |
| Stuffed Chicken Breast with Mozzarella and Spinach (`source-stuffed-chicken-breast-with-mozzarella-and-spinach`) | keep | 54.9 | 3.21 | 38.9 | 271 | Already vegetable-forward enough for this batch. |
| Creamy Chicken with Bacon and Spinach (`source-creamy-chicken-with-bacon-and-spinach`) | upgrade | 56.2 | 5.46 | — | 206 | Vegetables, protein, or pork swap in this change. |
| Sheet Pan Garlic Butter Chicken and Asparagus (`source-sheet-pan-garlic-butter-chicken-and-asparagus`) | later upgrade | 26.8 | 2.64 | 16.4 | 56 | Still under 100 g vegetables per serving; next batch. |
| Grilled Bruschetta Chicken (`source-grilled-bruschetta-chicken`) | keep | 24.7 | 1.48 | 17.9 | 128 | Already vegetable-forward enough for this batch. |
| Garlic Lemon Chicken Breasts with Green Beans (`source-garlic-lemon-chicken-breasts-with-green-beans`) | upgrade | 47.3 | 5.41 | — | 227 | Vegetables, protein, or pork swap in this change. |
| Keto crack chicken (slow cooker) (`source-keto-crack-chicken-slow-cooker`) | upgrade | 35.3 | 3.85 | — | 114 | Vegetables, protein, or pork swap in this change. |
| Keto fried calamari (`keto-fried-calamari`) | later upgrade | 33.6 | 2.45 | 18.9 | 0 | Still under 100 g vegetables per serving; next batch. |
| Lamb, spinach, and cauliflower skillet (`lamb-spinach-cauliflower-skillet`) | new | 35.6 | 6.23 | 89.5 | 227 | New skillet; vegetables cook into the pan; lentils only for non-keto bowls. |
| Beef, mushroom, broccoli, and spinach skillet (`beef-mushroom-broccoli-spinach-skillet`) | new | 44.6 | 8.11 | 137.5 | 297 | New skillet; vegetables cook into the pan; lentils only for non-keto bowls. |
| Cod, spinach, and cauliflower skillet (`cod-spinach-cauliflower-skillet`) | new | 37.7 | 4.24 | 91.2 | 227 | New skillet; vegetables cook into the pan; lentils only for non-keto bowls. |

## Deleted recipes

| Recipe | Slug | Reason |
| --- | --- | --- |
| Keto Italian Meatballs | `source-keto-italian-meatballs` | Pork recipe removed; the household cooks with no pork. |
| Cabbage with Sausage Foil Packs | `source-cabbage-with-sausage-foil-packs` | Pork recipe removed; the household cooks with no pork. |
| Zuppa Toscana | `source-zuppa-toscana` | Pork recipe removed; the household cooks with no pork. |
| Roasted Brussel Sprouts and Kielbasa | `source-roasted-brussel-sprouts-and-kielbasa` | Pork recipe removed; the household cooks with no pork. |
| Pan Seared Pork Chops with Creamy Pan Gravy and Garlicky Green Beans | `source-pan-seared-pork-chops-with-creamy-pan-gravy-and-garlicky-green-beans` | Pork recipe removed; the household cooks with no pork. |
| Keto Sausage Veggie Sheet Pan Dinner | `source-keto-sausage-veggie-sheet-pan-dinner` | Pork recipe removed; the household cooks with no pork. |
| Cheesy Sausage Soup | `source-cheesy-sausage-soup` | Pork recipe removed; the household cooks with no pork. |
| Sausage Broccoli Cheddar Sheet Pan | `source-sausage-broccoli-cheddar-sheet-pan` | Pork recipe removed; the household cooks with no pork. |
| Fried Cabbage with Bacon (keto + low carb) | `source-fried-cabbage-with-bacon-keto-low-carb` | Pork recipe removed; the household cooks with no pork. |
| Keto Lasagna Recipe (low carb + one pan) | `source-keto-lasagna-recipe-low-carb-one-pan` | Pork recipe removed; the household cooks with no pork. |
| Sausage Sheet Pan Dinner | `source-sausage-sheet-pan-dinner` | Pork recipe removed; the household cooks with no pork. |
| Keto Sesame Pork and Green Beans | `source-keto-sesame-pork-and-green-beans` | Pork recipe removed; the household cooks with no pork. |
| Garlic Butter Pork Bites with Lemon Green Beans | `source-garlic-butter-pork-bites-with-lemon-green-beans` | Pork recipe removed; the household cooks with no pork. |
| Easy Cajun Pork Chops with Lemon Garlic Zucchini | `source-easy-cajun-pork-chops-with-lemon-garlic-zucchini` | Pork recipe removed; the household cooks with no pork. |
| Fried Cabbage with Sausage | `source-fried-cabbage-with-sausage` | Pork recipe removed; the household cooks with no pork. |
| Garlic Butter Sausages and Broccoli Skillet | `source-garlic-butter-sausages-and-broccoli-skillet` | Pork recipe removed; the household cooks with no pork. |
| Garlic Butter Pork with Lemon Asparagus | `source-garlic-butter-pork-with-lemon-asparagus` | Pork recipe removed; the household cooks with no pork. |
| Italian Sausage with Cilantro Lime Cauliflower Rice | `source-italian-sausage-with-cilantro-lime-cauliflower-rice` | Pork recipe removed; the household cooks with no pork. |
| 10-Minute Pizza Zucchini Noodles with Marinara Sauce & Pepperoni | `source-10-minute-pizza-zucchini-noodles-with-marinara-sauce-pepperoni` | Pork recipe removed; the household cooks with no pork. |
| Garlic Butter Sausages with Lemon Green Beans | `source-garlic-butter-sausages-with-lemon-green-beans` | Pork recipe removed; the household cooks with no pork. |
| Sausage Taco Cauliflower Rice Skillet | `source-sausage-taco-cauliflower-rice-skillet` | Pork recipe removed; the household cooks with no pork. |
| Garlic Butter Herb Pork Chops with Zucchini | `source-garlic-butter-herb-pork-chops-with-zucchini` | Pork recipe removed; the household cooks with no pork. |
| Italian Sausage and Peppers Skillet | `source-italian-sausage-and-peppers-skillet` | Pork recipe removed; the household cooks with no pork. |
| Sausage, Pepper and Cauliflower Fried Rice | `source-sausage-pepper-and-cauliflower-fried-rice` | Pork recipe removed; the household cooks with no pork. |
| Basic Keto Chaffle Recipe | `source-basic-keto-chaffle-recipe` | Not a dinner; about 8 g protein and no vegetables. |
| Grilled Salmon Kabobs with Greek Marinade | `source-grilled-salmon-kabobs-with-greek-marinade` | Duplicate salmon dinner; salmon stays occasional. |
| Sheet Pan Butter Dill Salmon with Asparagus | `source-sheet-pan-butter-dill-salmon-with-asparagus` | Duplicate salmon dinner; salmon stays occasional. |
| Salmon with Jalapeño Lime Butter (keto + low carb) | `source-salmon-with-jalapen-o-lime-butter-keto-low-carb` | Duplicate salmon dinner; salmon stays occasional. |
| Garlic Butter Salmon with Lemon Asparagus | `source-garlic-butter-salmon-with-lemon-asparagus` | Duplicate salmon dinner; salmon stays occasional. |
| Lemon Garlic Butter Salmon with Zucchini Noodles | `source-lemon-garlic-butter-salmon-with-zucchini-noodles` | Duplicate salmon dinner; salmon stays occasional. |

## Next batches

Publisher recipes still under about 100 g vegetables per serving, and recipes whose iron is unreported, stay for a later upgrade. Household recipes that already clear the vegetable bar were left as written except zuppa toscana, which gained spinach, cauliflower, and more sausage.
