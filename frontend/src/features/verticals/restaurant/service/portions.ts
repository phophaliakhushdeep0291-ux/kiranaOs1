import type { DishVariationInput } from "./restaurant-api";

export function halfAndFullPortions(dishPrice: number): DishVariationInput[] {
  // The pair almost every Indian menu uses, priced off the dish so the owner
  // adjusts two numbers rather than inventing both. Full opens the cart: it is
  // the price already printed against the dish.
  return [
    { name: "Half", price: Math.round(dishPrice * 0.6), portionFactor: 0.5, isDefault: false },
    { name: "Full", price: dishPrice, portionFactor: 1, isDefault: true },
  ];
}
