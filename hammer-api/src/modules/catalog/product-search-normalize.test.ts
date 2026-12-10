import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSearchText, rankProductMatches, searchTokens } from "@/modules/catalog/product-search";

test("searchTokens: tildes, plural, pulgadas y comillas", () => {
  assert.deepEqual(searchTokens("óptima"), ["OPTIMA"]);
  assert.deepEqual(searchTokens("clavos 2p"), ["CLAVO", "2"]);
  assert.deepEqual(searchTokens("tapones 1/2\""), ["TAPON", "1/2"]);
  assert.deepEqual(searchTokens("llaves pvc"), ["LLAVE", "PVC"]);
  assert.deepEqual(searchTokens("bisagra 2x2"), ["BISAGRA", "2X2"]);
  assert.deepEqual(searchTokens("pequeña"), ["PEQUENA"]);
  assert.deepEqual(searchTokens("  "), []);
});

test("normalizeSearchText: el nombre se compara igual que lo buscado", () => {
  assert.equal(normalizeSearchText('BISAGRAS PAR 2"X 2" PRESION PEQUEÑA'), "BISAGRAS PAR 2X2 PRESION PEQUENA");
  assert.equal(normalizeSearchText("MODELO ÓPTIMA FAST DRY"), "MODELO OPTIMA FAST DRY");
  assert.equal(normalizeSearchText("MALLA CICLON 16X4 X METRO"), "MALLA CICLON 16X4 X METRO");
  for (const t of searchTokens("bisagras 2x2 pequeña")) assert.ok(normalizeSearchText('BISAGRAS PAR 2"X 2" PRESION PEQUEÑA').includes(t), t);
});

test("rankProductMatches: lo que empieza igual va primero aunque tenga tilde", () => {
  const rows = [{ name: "ANTICORROSIVO ÓPTIMA", sku: "A" }, { name: "ÓPTIMA FAST DRY", sku: "B" }];
  assert.equal(rankProductMatches(rows, "optima")[0].name, "ÓPTIMA FAST DRY");
});
