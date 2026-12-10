import assert from "node:assert/strict";
import test from "node:test";
import { matchesAllTokens, rankProductMatches, tokenize } from "./product-search";
test("offline igual que el servidor", () => {
  const item = { name: 'BISAGRAS PAR 2"X 2" PRESION PEQUEÑA', sku: "FER-BIS-2P-0006" };
  assert.ok(matchesAllTokens(item, tokenize("bisagras 2x2 pequena")));
  assert.ok(matchesAllTokens({ name: "MODELO ÓPTIMA", sku: "X" }, tokenize("optima")));
  assert.ok(!matchesAllTokens(item, tokenize("tubo")));
  assert.equal(rankProductMatches([{ name: "ANTICORROSIVO ÓPTIMA", sku: "A" }, { name: "ÓPTIMA FAST", sku: "B" }], "optima")[0].sku, "B");
});
