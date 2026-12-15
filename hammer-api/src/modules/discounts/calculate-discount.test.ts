import assert from "node:assert/strict";
import test from "node:test";
import { calculateDiscountForProduct } from "@/modules/discounts/service";

const campaign = { type: "PERCENTAGE", value: 15, productIds: null, abcCategories: null, xyzCategories: null };

test("auditoría 2026-12-10 #4: 15% de C$365.50 es 54.83, no 54.824999… (dejaba la orden imposible de cobrar)", () => {
  assert.equal(calculateDiscountForProduct({ id: "p1" }, 365.5, [campaign]), 54.83);
});

test("el descuento nunca supera el precio", () => {
  assert.equal(calculateDiscountForProduct({ id: "p1" }, 10, [{ ...campaign, type: "FIXED", value: 25 }]), 10);
});
