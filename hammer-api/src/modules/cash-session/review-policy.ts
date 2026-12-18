import { CashSessionStatus } from "@prisma/client";
import { cashCloseDifference } from "@/modules/cash-session/expected-cash";

export type AutoCloseReviewInput = {
  expectedCash: number;
  countedCashAmount?: number;
  note?: string | null;
  expectedUsd?: number;
  countedUsdAmount?: number | null;
  usdRate?: number | null;
};

/**
 * Revisión de una caja cerrada sola: siempre con lo contado de verdad y una nota.
 * Ya no existe "Confirmar OK" (2026-12-18): copiaba lo esperado como contado y la
 * caja salía cuadrada sin que nadie contara el dinero.
 */
export function resolveAutoCloseReview(input: AutoCloseReviewInput) {
  const countedCash = Number(input.countedCashAmount);
  if (input.countedCashAmount == null || !Number.isFinite(countedCash)) {
    throw new Error("CASH_SESSION_REVIEW_COUNTED_AMOUNT_REQUIRED");
  }
  const note = input.note?.trim();
  if (!note || note.length < 5) {
    throw new Error("CASH_SESSION_REVIEW_NOTE_REQUIRED");
  }

  // Auditoría 2026-12-10 #19: la revisión solo pedía C$; los US$ del auto-cierre
  // nunca se reconciliaban. Misma cuenta que el cierre normal (cashCloseDifference).
  const expectedUsd = input.expectedUsd ?? 0;
  if (expectedUsd > 0 && input.countedUsdAmount == null) {
    throw new Error("VALIDATION_ERROR: La caja tenía dólares al cerrarse; hay que contar también los dólares.");
  }
  const countedUsd = Number(input.countedUsdAmount ?? 0);
  const difference = cashCloseDifference({ countedCash, expectedCash: input.expectedCash, countedUsd, expectedUsd, usdRate: input.usdRate });
  return {
    status: CashSessionStatus.AUTO_CLOSED,
    countedCash,
    countedUsd,
    difference,
    requiresReview: false,
    note,
  };
}
