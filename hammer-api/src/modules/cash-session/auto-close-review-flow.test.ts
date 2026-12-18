import assert from "node:assert/strict";
import test from "node:test";
import { CashSessionStatus } from "@prisma/client";
import { resolveAutoCloseReview } from "@/modules/cash-session/review-policy";
import { isCommandCenterCompletedStatus, isCommandCenterPendingStatus } from "@/modules/dashboard/command-center-policy";

test("auto-close creates a pending review status", () => {
  assert.equal(isCommandCenterPendingStatus(CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW), true);
  assert.equal(isCommandCenterCompletedStatus(CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW), false);
});

test("2026-12-18: sin conteo no hay revisión (ya no existe Confirmar OK que copiaba lo esperado)", () => {
  assert.throws(() => resolveAutoCloseReview({ expectedCash: 1250.75 }), /COUNTED_AMOUNT_REQUIRED/);
  assert.throws(() => resolveAutoCloseReview({ expectedCash: 1250.75, countedCashAmount: 1250.75 }), /NOTE_REQUIRED/);
});

test("contar lo mismo que lo esperado deja la caja cuadrada y AUTO_CLOSED", () => {
  const review = resolveAutoCloseReview({ expectedCash: 1250.75, countedCashAmount: 1250.75, note: "Contado en la mañana" });

  assert.equal(review.status, CashSessionStatus.AUTO_CLOSED);
  assert.equal(review.countedCash, 1250.75);
  assert.equal(review.difference, 0);
  assert.equal(review.requiresReview, false);
});

test("register difference calculates counted minus expected and leaves AUTO_CLOSED", () => {
  const review = resolveAutoCloseReview({ expectedCash: 1000, countedCashAmount: 970, note: "Faltante contado" });

  assert.equal(review.status, CashSessionStatus.AUTO_CLOSED);
  assert.equal(review.countedCash, 970);
  assert.equal(review.difference, -30);
  assert.equal(review.requiresReview, false);
});

test("command center no longer shows reviewed auto-close as pending", () => {
  const review = resolveAutoCloseReview({ expectedCash: 500, countedCashAmount: 500, note: "Contado en la mañana" });

  assert.equal(isCommandCenterPendingStatus(review.status), false);
  assert.equal(isCommandCenterCompletedStatus(review.status), true);
});

test("operational day close can proceed after pending auto-close review is resolved", () => {
  assert.equal(isCommandCenterPendingStatus(CashSessionStatus.AUTO_CLOSED), false);
  assert.equal(isCommandCenterCompletedStatus(CashSessionStatus.AUTO_CLOSED), true);
});

test("auditoría 2026-12-10 #19: si la caja tenía dólares, la revisión exige contarlos", () => {
  assert.throws(
    () => resolveAutoCloseReview({ expectedCash: 1000, countedCashAmount: 1000, note: "Conteo de la mañana", expectedUsd: 100 }),
    /hay que contar también los dólares/,
  );
});

test("auditoría 2026-12-10 #19: los dólares faltantes entran a la diferencia en C$ con la tasa", () => {
  const review = resolveAutoCloseReview({ expectedCash: 1000, countedCashAmount: 1000, note: "Conteo de la mañana", expectedUsd: 100, countedUsdAmount: 80, usdRate: 36.5 });
  assert.equal(review.countedUsd, 80);
  assert.equal(review.difference, -730);
});

test("auditoría 2026-12-10 #19: dólares contados completos → la diferencia es 0", () => {
  const review = resolveAutoCloseReview({ expectedCash: 500, countedCashAmount: 500, note: "Contado en la mañana", expectedUsd: 40, countedUsdAmount: 40, usdRate: 36.5 });
  assert.equal(review.countedUsd, 40);
  assert.equal(review.difference, 0);
});
