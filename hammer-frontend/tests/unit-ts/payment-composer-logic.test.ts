/**
 * correccion-destino-y-pantalla-cobro.md §4 — pruebas 1 a 5 de la pantalla
 * de cobro (payment-composer.tsx). Convención del repo: espejo puro de la
 * lógica de decisión de un componente React (mismo patrón que
 * fusion-wizard-logic.test.ts) — sin montar el componente, sin JSDOM. Si
 * cambia la lógica real en payment-composer.tsx, actualizar acá también.
 *
 * La prueba 6 (el efectivo esperado de gaveta sube SOLO por la parte
 * efectivo de un cobro mixto) ya está cubierta en
 * hammer-api/src/modules/cash-session/expected-cash.test.ts — cashTenderTotal
 * sobre un arreglo con CASH+CARD ya confirma exactamente ese comportamiento,
 * y esta pasada no tocó ningún código de backend.
 *
 * La prueba 7 (transferencia con cuenta de destino -> sube el saldo de esa
 * cuenta) ya está cubierta en hammer-api/src/modules/treasury/ledger.test.ts
 * (createTreasuryEntryTx con fake tx) desde prompt-libro-mayor-tesoreria.md
 * — el saldo real ahora sale del libro mayor, no de un aggregate suelto.
 *
 * Ejecutar: npm run test:unit:logic
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cardCharge, quickCashAmounts, quickUsdAmounts, splitUsdPlusCordobas, usdToNio, retentionCharge, withCashCoveringRest } from "@/components/payments/payment-composer";

type TenderMethod = "CASH" | "CARD" | "TRANSFER";
type DraftLine = { id: string; method: TenderMethod; amountRaw: string; receivedRaw: string; referenceNumber: string; bankAccountId: string };
type LineValidation = { amount: number; valid: boolean; needsReference: boolean; needsBankAccount: boolean; insufficientCash: boolean };

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function validateLine(line: DraftLine, accountsAvailable: boolean): LineValidation {
  const amount = Number(line.amountRaw) || 0;
  if (line.method === "CASH") {
    const received = line.receivedRaw.length > 0 ? Number(line.receivedRaw) || 0 : amount;
    const insufficientCash = received < amount;
    return { amount, valid: amount > 0 && !insufficientCash, needsReference: false, needsBankAccount: false, insufficientCash };
  }
  const needsReference = !line.referenceNumber.trim();
  const needsBankAccount = line.method === "TRANSFER" && accountsAvailable && !line.bankAccountId;
  return { amount, valid: amount > 0 && !needsReference && !needsBankAccount, needsReference, needsBankAccount, insufficientCash: false };
}

function summarize(lines: DraftLine[], total: number, accountsAvailable = false) {
  const validations = lines.map((l) => validateLine(l, accountsAvailable));
  const covered = round2(validations.reduce((sum, v) => sum + v.amount, 0));
  const missing = round2(total - covered);
  const exactMatch = Math.abs(missing) < 0.005;
  const allLinesValid = validations.every((v) => v.valid);
  const canConfirm = lines.length > 0 && exactMatch && allLinesValid;
  return { validations, covered, missing, exactMatch, canConfirm };
}

function buildTenders(lines: DraftLine[], accountsAvailable = false) {
  const validations = lines.map((l) => validateLine(l, accountsAvailable));
  return lines.map((line, i) => {
    const v = validations[i];
    if (line.method === "CASH") {
      const received = line.receivedRaw.length > 0 ? Number(line.receivedRaw) || 0 : v.amount;
      return { method: "CASH" as const, amount: v.amount, receivedAmount: round2(received), changeAmount: round2(received - v.amount) };
    }
    return { method: line.method, amount: v.amount, referenceNumber: line.referenceNumber.trim(), bankAccountId: line.bankAccountId || null };
  });
}

function line(partial: Partial<DraftLine> & { method: TenderMethod }): DraftLine {
  return { id: "1", amountRaw: "", receivedRaw: "", referenceNumber: "", bankAccountId: "", ...partial };
}

// ── Test 1: cobro mixto exacto -> MIXED con dos tenders que suman exacto ──

describe("Test 1: C$47,500 con C$17,500 efectivo + C$30,000 transferencia", () => {
  it("cubre exacto, habilita confirmar, y arma dos tenders (method derivado MIXED por el backend al ver 2)", () => {
    const lines = [
      line({ id: "1", method: "CASH", amountRaw: "17500" }),
      line({ id: "2", method: "TRANSFER", amountRaw: "30000", referenceNumber: "88213421" }),
    ];
    const summary = summarize(lines, 47500);
    assert.equal(summary.covered, 47500);
    assert.equal(summary.canConfirm, true);

    const tenders = buildTenders(lines);
    assert.equal(tenders.length, 2);
    // El "method" MIXED lo deriva normalizeTenders en el backend cuando
    // tenders.length > 1 — el frontend no lo calcula, solo manda el arreglo.
    assert.equal(tenders[0].method, "CASH");
    assert.equal(tenders[1].method, "TRANSFER");
    assert.equal(tenders.reduce((s, t) => s + t.amount, 0), 47500);
  });
});

// ── Test 2: un solo medio -> no se fuerza a MIXED ──

describe("Test 2: un solo medio de pago", () => {
  it("un solo tender -> el backend conserva ese method específico, no MIXED", () => {
    const lines = [line({ method: "CARD", amountRaw: "500", referenceNumber: "AUTH123" })];
    const tenders = buildTenders(lines);
    assert.equal(tenders.length, 1);
    assert.equal(tenders[0].method, "CARD");
  });
});

// ── Test 3: falta cubrir -> deshabilitado ──

describe("Test 3: los medios suman menos que el total", () => {
  it("faltante visible, canConfirm = false", () => {
    const lines = [line({ method: "CASH", amountRaw: "40000" })];
    const summary = summarize(lines, 47500);
    assert.equal(summary.missing, 7500);
    assert.equal(summary.canConfirm, false);
  });
});

// ── Test 4: se pasa del total -> también deshabilitado ──

describe("Test 4: los medios suman más que el total", () => {
  it("canConfirm = false aunque 'cubra y sobre' — exige exacto, ni de más ni de menos", () => {
    const lines = [line({ method: "CASH", amountRaw: "50000" })];
    const summary = summarize(lines, 47500);
    assert.equal(summary.missing, -2500);
    assert.equal(summary.canConfirm, false);
  });
});

// ── Test 5: vuelto solo aplica al efectivo ──

describe("Test 5: vuelto solo sobre la línea de efectivo", () => {
  it("una línea de transferencia nunca calcula ni ofrece received/change", () => {
    const transferLine = line({ method: "TRANSFER", amountRaw: "30000", referenceNumber: "REF1" });
    const tenders = buildTenders([transferLine]);
    assert.equal("receivedAmount" in tenders[0], false);
    assert.equal("changeAmount" in tenders[0], false);
  });

  it("una línea de efectivo sí calcula vuelto = recibido - monto", () => {
    const cashLine = line({ method: "CASH", amountRaw: "17500", receivedRaw: "20000" });
    const tenders = buildTenders([cashLine]);
    assert.equal(tenders[0].method, "CASH");
    assert.equal((tenders[0] as { changeAmount: number }).changeAmount, 2500);
  });
});

// ── Validaciones por línea ──

describe("validateLine", () => {
  it("CASH con recibido menor al monto -> inválido (insufficientCash)", () => {
    const v = validateLine(line({ method: "CASH", amountRaw: "100", receivedRaw: "50" }), false);
    assert.equal(v.valid, false);
    assert.equal(v.insufficientCash, true);
  });

  it("CARD/TRANSFER sin referencia -> inválido (needsReference)", () => {
    const v = validateLine(line({ method: "CARD", amountRaw: "100" }), false);
    assert.equal(v.valid, false);
    assert.equal(v.needsReference, true);
  });

  it("monto en cero -> inválido sin importar el método", () => {
    assert.equal(validateLine(line({ method: "CASH", amountRaw: "0" }), false).valid, false);
  });
});

// ── Cuenta de destino para transferencias (§2.2/§3) ─────────────────────────

describe("validateLine: cuenta de destino en transferencias", () => {
  it("sin cuentas cargadas en la sucursal -> no se exige (no se puede pedir un dato que no existe)", () => {
    const v = validateLine(line({ method: "TRANSFER", amountRaw: "100", referenceNumber: "REF1" }), false);
    assert.equal(v.needsBankAccount, false);
    assert.equal(v.valid, true);
  });

  it("con cuentas disponibles y sin elegir -> inválido (needsBankAccount)", () => {
    const v = validateLine(line({ method: "TRANSFER", amountRaw: "100", referenceNumber: "REF1" }), true);
    assert.equal(v.needsBankAccount, true);
    assert.equal(v.valid, false);
  });

  it("con cuentas disponibles y una elegida -> válido", () => {
    const v = validateLine(line({ method: "TRANSFER", amountRaw: "100", referenceNumber: "REF1", bankAccountId: "acc-1" }), true);
    assert.equal(v.needsBankAccount, false);
    assert.equal(v.valid, true);
  });

  it("CASH nunca exige cuenta de destino, aunque haya cuentas disponibles", () => {
    const v = validateLine(line({ method: "CASH", amountRaw: "100" }), true);
    assert.equal(v.needsBankAccount, false);
  });

  it("buildTenders incluye bankAccountId cuando se eligió una cuenta", () => {
    const lines = [line({ method: "TRANSFER", amountRaw: "100", referenceNumber: "REF1", bankAccountId: "acc-1" })];
    const tenders = buildTenders(lines, true);
    assert.equal((tenders[0] as { bankAccountId: string | null }).bankAccountId, "acc-1");
  });
});

/**
 * prompt-correccion-dialogo-cobro.md §2.4/§5 — quickCashAmounts es real
 * (importada de payment-composer.tsx, no reimplementada). Reemplaza el
 * algoritmo de pasos fijos 500/1000/2000: correcto para C$890, absurdo
 * para C$45 (donde ofrecía tres montos que nadie entrega por un clavo). El
 * nuevo: exacto, siguiente múltiplo de 50, billetes (50/100/200/500/1000)
 * que superan el total, y si ninguno alcanza, múltiplos del billete mayor.
 */
describe("Prueba 2 (doc): quickCashAmounts para un total de C$45", () => {
  it("Exacto · 50 · 100 · 200 — ninguno mayor a C$200", () => {
    const amounts = quickCashAmounts(45);
    assert.deepEqual(amounts, [45, 50, 100, 200]);
    assert.ok(amounts.every((a) => a <= 200), "ningún monto rápido debe superar C$200");
  });
});

describe("Prueba 3 (doc): quickCashAmounts para un total de C$890", () => {
  it("Exacto · 900 · 1,000 · 2,000", () => {
    const amounts = quickCashAmounts(890);
    assert.deepEqual(amounts, [890, 900, 1000, 2000]);
  });
});

describe("Prueba 4 (doc): quickCashAmounts para un total de C$1,200", () => {
  it("ningún monto rápido menor al total", () => {
    const amounts = quickCashAmounts(1200);
    assert.ok(amounts.every((a) => a >= 1200), "ningún monto rápido debe ser menor al total");
    assert.equal(amounts[0], 1200, "el primero siempre es el exacto");
  });
});

describe("quickCashAmounts: C$45.50 (tabla del doc)", () => {
  it("Exacto · 50 · 100 · 200", () => {
    const amounts = quickCashAmounts(45.5);
    assert.deepEqual(amounts, [45.5, 50, 100, 200]);
  });
});

describe("quickCashAmounts: casos base", () => {
  it("total ya múltiplo exacto de 1000 -> el billete mayor no se ofrece dos veces, sigue con múltiplos nuevos", () => {
    const amounts = quickCashAmounts(1000);
    assert.deepEqual(amounts, [1000, 2000, 3000, 4000]);
  });

  it("total <= 0 -> sin montos rápidos que ofrecer", () => {
    assert.deepEqual(quickCashAmounts(0), []);
    assert.deepEqual(quickCashAmounts(-5), []);
  });

  it("el primer monto siempre es el total exacto, sin importar la magnitud", () => {
    assert.equal(quickCashAmounts(45)[0], 45);
    assert.equal(quickCashAmounts(890)[0], 890);
    assert.equal(quickCashAmounts(45.5)[0], 45.5);
  });

  it("nunca devuelve más de 4 montos", () => {
    for (const total of [1, 45, 45.5, 890, 1000, 1200, 12345]) {
      assert.ok(quickCashAmounts(total).length <= 4, `total=${total}`);
    }
  });
});

describe("cobro en dólares (misma cuenta que el servidor, usd-tender.ts)", () => {
  it("US$40 a 36.6243 equivale a C$1,464.97", () => {
    assert.equal(usdToNio(40, 36.6243), 1464.97);
  });
  it("redondea .5 hacia arriba sin error de flotante", () => {
    // 0.05 × 36.5 = 1.825 → 1.83 (en flotante 1.825 * 100 da 182.49999…)
    assert.equal(usdToNio(0.05, 36.5), 1.83);
  });
  it("montos rápidos: el mínimo que alcanza y billetes redondos", () => {
    assert.deepEqual(quickUsdAmounts(1335, 36.6243), [37, 40, 50, 100]);
    assert.ok(usdToNio(37, 36.6243) >= 1335);
  });
});

describe("Dólares + córdobas en un mismo cobro (2026-12-09)", () => {
  it("US$100 + C$1,000 pagan C$4,660 exacto: los dólares cubren sin vuelto, los córdobas el resto", () => {
    const usdNio = usdToNio(100, 36.6);
    assert.deepEqual(splitUsdPlusCordobas(4660, usdNio, 1000), { usdCovers: 3660, cashCovers: 1000, cordobas: 1000, received: 4660, change: 0, short: 0 });
  });

  it("si entregan de más, el vuelto en córdobas sale de la parte en córdobas", () => {
    const s = splitUsdPlusCordobas(4000, 3660, 1000);
    assert.equal(s.cashCovers, 340);
    assert.equal(s.change, 660);
    assert.equal(s.cordobas - s.cashCovers, s.change);
  });

  it("si no alcanza, dice cuánto falta", () => {
    assert.equal(splitUsdPlusCordobas(5000, 3660, 1000).short, 340);
  });

  it("si los dólares solos alcanzan, los córdobas no se usan", () => {
    const s = splitUsdPlusCordobas(3000, 3660, 500);
    assert.equal(s.cordobas, 0);
    assert.equal(s.change, 660);
  });
});

// Factura con retención: misma cuenta que el servidor (hammer-api retention.test.ts).
it("retentionCharge: cada producto sube el %, el cliente retiene ese % y paga el resto", () => {
  // Al crédito: retención 2% + recargo del cliente 3% = cada producto +5%; retiene 2% de la factura.
  assert.deepEqual(retentionCharge([{ quantity: 1, unitPrice: 440, discountAmount: 0 }], 0, 2, 3), { invoice: 462, retention: 9.24, toPay: 452.76 });
  // 1 cemento C$440 al 2% → C$448.80; retiene C$8.98; paga C$439.82.
  assert.deepEqual(retentionCharge([{ quantity: "1", unitPrice: "440", discountAmount: "0" }], 0, 2), { invoice: 448.8, retention: 8.98, toPay: 439.82 });
  // 250 ladrillos C$14.50 al 3% → C$14.94 c/u (14.935 sube) = C$3,735; transporte C$200 no sube.
  const r = retentionCharge([{ quantity: 250, unitPrice: 14.5, discountAmount: 0 }], 200, 3);
  assert.equal(r.invoice, 3935);
  assert.equal(r.retention, 118.05);
  assert.equal(r.toPay, 3816.95);
});

it("varias formas: el efectivo cubre lo que dejan dólares, tarjeta y transferencia, en cualquier orden", () => {
  const lines = [
    { method: "CASH", amountRaw: "" },
    { method: "USD", amountRaw: "1831.22" },
    { method: "CARD", amountRaw: "1000" },
    { method: "TRANSFER", amountRaw: "1500" },
  ];
  assert.equal(withCashCoveringRest(lines, 4900)[0].amountRaw, "568.78");
  // Si lo demás ya cubre todo, el efectivo queda en 0 (la pantalla pide quitarlo).
  assert.equal(withCashCoveringRest([{ method: "CARD", amountRaw: "4900" }, { method: "CASH", amountRaw: "" }], 4900)[1].amountRaw, "0");
  // Sin efectivo no cambia nada.
  assert.deepEqual(withCashCoveringRest([{ method: "CARD", amountRaw: "100" }], 4900), [{ method: "CARD", amountRaw: "100" }]);
});

it("auditoría 2026-12-10 #20: cardCharge redondea igual que el servidor (Decimal HALF_UP) en los .25/.75", () => {
  assert.equal(cardCharge(466.25), 494.23); // 466.25 × 0.06 = 27.975 → 27.98
  assert.equal(cardCharge(2.75), 2.92); // 0.165 → 0.17
  assert.equal(cardCharge(440), 466.4);
});

it("auditoría 2026-12-10 #20: retentionCharge con % de 2 decimales coincide con lo que exige el servidor", () => {
  assert.deepEqual(retentionCharge([{ quantity: 1, unitPrice: 1000, discountAmount: 0 }], 0, 1.33), { invoice: 1013.3, retention: 13.48, toPay: 999.82 });
});
