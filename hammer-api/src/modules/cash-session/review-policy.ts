import { CashSessionStatus } from "@prisma/client";
import { cashCloseDifference } from "@/modules/cash-session/expected-cash";

export type AutoCloseReviewInput = {
  expectedCash: number;
  countedCashAmount?: number;
  confirmOk?: boolean;
  note?: string | null;
  expectedUsd?: number;
  countedUsdAmount?: number | null;
  usdRate?: number | null;
};

export function resolveAutoCloseReview(input: AutoCloseReviewInput) {
  const countedCash = input.confirmOk ? input.expectedCash : Number(input.countedCashAmount);
  if (!Number.isFinite(countedCash)) {
    throw new Error("CASH_SESSION_REVIEW_COUNTED_AMOUNT_REQUIRED");
  }
  const note = input.confirmOk
    ? (input.note?.trim() || "Revision automatica confirmada OK por Master.")
    : input.note?.trim();
  if (!input.confirmOk && (!note || note.length < 5)) {
    throw new Error("CASH_SESSION_REVIEW_NOTE_REQUIRED");
  }

  // Auditoría 2026-12-10 #19: la revisión solo pedía C$; los US$ del auto-cierre
  // nunca se reconciliaban. Misma cuenta que el cierre normal (cashCloseDifference).
  const expectedUsd = input.expectedUsd ?? 0;
  if (!input.confirmOk && expectedUsd > 0 && input.countedUsdAmount == null) {
    throw new Error("VALIDATION_ERROR: La caja tenía dólares al cerrarse; hay que contar también los dólares.");
  }
  const countedUsd = input.confirmOk ? expectedUsd : Number(input.countedUsdAmount ?? 0);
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
