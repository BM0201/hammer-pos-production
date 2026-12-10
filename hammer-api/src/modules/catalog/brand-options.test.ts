import assert from "node:assert/strict";
import test from "node:test";
import { pickLineBrand } from "@/modules/catalog/brand-options";

test("pickLineBrand: una sola marca se pone sola; varias sin escoger = null", () => {
  assert.equal(pickLineBrand(["FERROMAX"]), "FERROMAX");
  assert.equal(pickLineBrand(["CLAVOS MIL", "FERROMAX"]), null);
  assert.equal(pickLineBrand([]), null);
});

test("pickLineBrand: la escogida debe ser del producto (sin importar mayúsculas)", () => {
  assert.equal(pickLineBrand(["CLAVOS MIL", "FERROMAX"], "ferromax"), "FERROMAX");
  assert.throws(() => pickLineBrand(["FERROMAX"], "WEST"), /no está registrada/);
});
