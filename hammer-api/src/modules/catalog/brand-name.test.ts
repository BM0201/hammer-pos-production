import assert from "node:assert/strict";
import test from "node:test";
import { composeBrandName, composeProductName, normalizeBrand, stripBrandSuffix } from "@/modules/catalog/brand-name";

test("normalizeBrand: mayúsculas, sin paréntesis ni espacios de más; vacío = null", () => {
  assert.equal(normalizeBrand("  stanley  tools "), "STANLEY TOOLS");
  assert.equal(normalizeBrand("(covo)"), "COVO");
  assert.equal(normalizeBrand("   "), null);
  assert.equal(normalizeBrand(null), null);
});

test("composeBrandName: agrega la marca al final una sola vez", () => {
  assert.equal(composeBrandName('BISAGRAS PAR 2"X 2"', "stanley"), 'BISAGRAS PAR 2"X 2" (STANLEY)');
  assert.equal(composeBrandName('BISAGRAS PAR 2"X 2" (STANLEY)', "Stanley"), 'BISAGRAS PAR 2"X 2" (STANLEY)');
});

test("composeBrandName: cambiar o quitar la marca reemplaza el paréntesis viejo", () => {
  assert.equal(composeBrandName("BROCHA 2 (COVO)", "EXPERT", "COVO"), "BROCHA 2 (EXPERT)");
  assert.equal(composeBrandName("BROCHA 2 (COVO)", null, "COVO"), "BROCHA 2");
});

test("stripBrandSuffix: no toca paréntesis que no son la marca", () => {
  assert.equal(stripBrandSuffix("BISAGRAS SECURITY 4X4 (PAR)", "SECURITY"), "BISAGRAS SECURITY 4X4 (PAR)");
  assert.equal(composeBrandName("BISAGRAS 4X4 (PAR)", "SECURITY"), "BISAGRAS 4X4 (PAR) (SECURITY)");
});

test("composeProductName: medida antes de la marca, una sola vez", () => {
  assert.equal(composeProductName("ANCLAS NIVELACION", { brand: "zasc", size: "2mm" }), "ANCLAS NIVELACION 2MM (ZASC)");
  assert.equal(composeProductName("ANCLAS NIVELACION 2MM (ZASC)", { brand: "ZASC", size: "2MM" }), "ANCLAS NIVELACION 2MM (ZASC)");
  // Cambiar la medida reemplaza la vieja; quitar marca deja solo la medida.
  assert.equal(composeProductName("ANCLAS NIVELACION 2MM (ZASC)", { brand: "ZASC", size: "1MM" }, { brand: "ZASC", size: "2MM" }), "ANCLAS NIVELACION 1MM (ZASC)");
  assert.equal(composeProductName("ANCLAS NIVELACION 2MM (ZASC)", { brand: null, size: "2MM" }, { brand: "ZASC", size: "2MM" }), "ANCLAS NIVELACION 2MM");
  // Sin medida se comporta como composeBrandName.
  assert.equal(composeProductName("BROCHA 2 (COVO)", { brand: "EXPERT" }, { brand: "COVO" }), "BROCHA 2 (EXPERT)");
});
