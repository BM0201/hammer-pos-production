import assert from "node:assert/strict";
import test from "node:test";
import { upsertPricingConfigSchema } from "@/modules/pricing/validators";

test("config de precios: el ajuste ABC/XYZ acepta solo algunas clases y rechaza las desconocidas", () => {
  const base = { branchId: "b1", desiredMarginPercent: 20, estimatedMonthlyUnits: 1 };
  assert.equal(upsertPricingConfigSchema.safeParse({ ...base, abcXyzMarginDeltaJson: { AX: 1 } }).success, true);
  assert.equal(upsertPricingConfigSchema.safeParse({ ...base, abcXyzMarginDeltaJson: { ZZ: 1 } }).success, false);
});
