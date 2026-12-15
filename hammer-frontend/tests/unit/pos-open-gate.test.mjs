/**
 * La compuerta "La caja está cerrada" de Vender (branch-pos.tsx) abre la caja
 * con el mismo endpoint que la pantalla Caja: el campo se llama openingAmount
 * (openCashSessionSchema). Con otro nombre el servidor devolvía 400 "Invalid
 * payload" y la tablet solo decía "No se pudo abrir la sesión." (MGA/RIV, 2026-12-11).
 *
 * Ejecutar: npm run test:unit
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(resolve(here, "../../src/components/pos/branch-pos.tsx"), "utf8");

test("Vender abre la caja mandando openingAmount, no openingBalance", () => {
  assert.ok(src.includes("openingAmount: balance"), "debe mandar openingAmount");
  assert.ok(!src.includes("openingBalance: balance"), "openingBalance no existe en openCashSessionSchema");
});

test("Vender propone el sencillo del último cierre, como la pantalla Caja", () => {
  assert.ok(src.includes("/api/cashier/cash-sessions/after-close"), "debe leer lastCashFund");
  assert.ok(!src.includes("caja chica"), "ya no se pide un monto inicial a mano sin proponer el sencillo");
});
