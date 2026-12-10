import assert from "node:assert/strict";
import test from "node:test";
import { composeBrandName, normalizeBrand, stripBrandSuffix } from "@/modules/catalog/brand-name";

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
