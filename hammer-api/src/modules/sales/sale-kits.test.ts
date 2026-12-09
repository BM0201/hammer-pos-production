import test from "node:test";
import assert from "node:assert/strict";
import { getSaleKits, saleKitUnitsAvailable, SALE_KIT_RECIPE_TYPE } from "./sale-kits";

// SACO DE ARENA = 2 LATA DE ARENA + 1 SACOS (dueño, 2026-12-09).
const saco = { productId: "saco-arena", components: [{ productId: "lata", perUnit: 2 }, { productId: "sacos", perUnit: 1 }] };

test("el saco alcanza según la parte que menos rinde", () => {
  assert.equal(saleKitUnitsAvailable(saco, new Map([["lata", 520], ["sacos", 165]])), 165);
  assert.equal(saleKitUnitsAvailable(saco, new Map([["lata", 7], ["sacos", 165]])), 3);
});

test("sin sacos vacíos no hay saco de arena", () => {
  assert.equal(saleKitUnitsAvailable(saco, new Map([["lata", 520], ["sacos", 0]])), 0);
  assert.equal(saleKitUnitsAvailable(saco, new Map([["lata", 520]])), 0);
});

test("la receta se lee por unidad, solo de venta rápida, y no se contiene a sí misma", async () => {
  let where: any;
  const db = {
    productionRecipe: {
      findMany: async (args: any) => {
        where = args.where;
        return [
          { finishedProductId: "saco-arena", expectedQuantity: 10, inputs: [{ inputProductId: "lata", quantity: 20 }, { inputProductId: "sacos", quantity: 10 }, { inputProductId: "saco-arena", quantity: 1 }] },
          { finishedProductId: "vacia", expectedQuantity: 1, inputs: [] },
        ];
      },
    },
  } as any;
  const kits = await getSaleKits(["saco-arena", "vacia"], db);
  assert.equal(where.recipeType, SALE_KIT_RECIPE_TYPE);
  assert.deepEqual(kits.get("saco-arena")?.components, saco.components);
  assert.equal(kits.has("vacia"), false);
});
