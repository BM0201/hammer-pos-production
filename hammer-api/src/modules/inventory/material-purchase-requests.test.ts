import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionPayload } from "@/types/auth";
import { materialUnitCost, requestMaterialPurchase } from "./material-purchase-requests-service";

test("materialUnitCost: lo pagado entre la cantidad, a 4 decimales", () => {
  assert.equal(materialUnitCost(4700, 10), 470);
  assert.equal(materialUnitCost(100, 3), 33.3333);
});

test("requestMaterialPurchase rechaza cantidad, monto y sucursal ajena antes de tocar la caja", async () => {
  const session = { userId: "u1", globalRoles: [], branchMemberships: [] } as unknown as SessionPayload;
  const base = { branchId: "b1", productId: "p1", quantity: 10, amount: 4700 };
  await assert.rejects(requestMaterialPurchase({ ...base, quantity: 0 }, session), /cantidad/);
  await assert.rejects(requestMaterialPurchase({ ...base, amount: -1 }, session), /cuánto pagaste/);
  await assert.rejects(requestMaterialPurchase(base, session), /FORBIDDEN_BRANCH/);
});
