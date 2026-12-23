import { Prisma, type ExpenseCategory } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAccumulatedRetainedTx } from "@/modules/treasury/cash-monitor";
import {
  EXPENSE_CATEGORY_COUNTERPARTY,
  createTreasuryEntryTx,
  findOrCreateCustodyAccountTx,
  payPurchaseOrderFromRetainedTx,
} from "@/modules/treasury/service";

/**
 * Contar lo guardado en la sucursal (Tesorería › Efectivo en sucursales).
 *
 * El sistema solo SUMA a lo guardado con cada cierre de caja; nadie lo contaba.
 * Acá Master dice cuánto hay de verdad y explica la diferencia. Cada
 * explicación crea el movimiento que faltaba, hasta que el número del sistema
 * es igual a lo contado. El depósito al banco no pasa por acá: usa el depósito
 * directo de siempre (depositBranchCashDirect).
 */

export const RETAINED_EXPLAIN_KINDS = ["EXPENSE", "SUPPLIER", "UNKNOWN", "SURPLUS"] as const;
export type RetainedExplainKind = (typeof RETAINED_EXPLAIN_KINDS)[number];

export const RETAINED_COUNTED_ACTION = "TREASURY_RETAINED_COUNTED";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Contado − sistema: negativo = falta dinero, positivo = sobra. */
export function retainedDifference(systemAmount: number, countedAmount: number): number {
  return round2(countedAmount - systemAmount) + 0; // + 0 convierte -0 en 0
}

/** No se explica más de lo que falta (o sobra): si no, el número pasaría de largo. Pura, con prueba. */
export function assertExplainable(kind: RetainedExplainKind, amount: number, difference: number): void {
  if (!(amount > 0)) throw new Error("VALIDATION_ERROR: el monto debe ser mayor que 0");
  if (kind === "SURPLUS") {
    if (difference <= 0) throw new Error("VALIDATION_ERROR: no sobra dinero según el conteo");
    if (round2(amount - difference) > 0) throw new Error(`VALIDATION_ERROR: solo sobran C$${difference}`);
    return;
  }
  if (difference >= 0) throw new Error("VALIDATION_ERROR: no falta dinero según el conteo");
  if (round2(amount + difference) > 0) throw new Error(`VALIDATION_ERROR: solo faltan C$${-difference}`);
}

export type ExplainRetainedDifferenceInput = {
  branchId: string;
  countedAmount: number;
  kind: RetainedExplainKind;
  amount: number;
  note?: string | null;
  /** EXPENSE: en qué se gastó. OWNER_PERSONAL = lo tomó el dueño. */
  category?: ExpenseCategory | null;
  /** SUPPLIER: el pedido que se pagó con ese efectivo. */
  purchaseOrderId?: string | null;
  actorUserId: string;
};

export async function explainRetainedDifference(input: ExplainRetainedDifferenceInput) {
  const amount = round2(input.amount);
  const note = input.note?.trim() ?? "";
  if (input.kind === "EXPENSE") {
    if (!input.category) throw new Error("VALIDATION_ERROR: falta en qué se gastó");
    if (input.category === "PAYROLL") throw new Error("VALIDATION_ERROR: la planilla no se registra a mano, se sincroniza automáticamente");
    if (note.length < 5) throw new Error("VALIDATION_ERROR: escribe qué se pagó (mínimo 5 letras)");
  }
  if (input.kind === "SUPPLIER" && !input.purchaseOrderId) throw new Error("VALIDATION_ERROR: falta el pedido que se pagó");

  return prisma.$transaction(async (tx) => {
    // Mismo lock que el depósito directo: serializa todo lo que sale de lo guardado de la sucursal.
    await tx.$queryRaw`SELECT id FROM "Branch" WHERE id = ${input.branchId} FOR UPDATE`;
    const { accumulatedAmount } = await getAccumulatedRetainedTx(tx, input.branchId);
    assertExplainable(input.kind, amount, retainedDifference(accumulatedAmount, input.countedAmount));

    if (input.kind === "SUPPLIER") {
      const custody = await findOrCreateCustodyAccountTx(tx, { holderUserId: input.actorUserId, branchId: input.branchId });
      await payPurchaseOrderFromRetainedTx(tx, {
        branchId: input.branchId,
        custodyAccountId: custody.id,
        purchaseOrderId: input.purchaseOrderId!,
        amount,
        notes: note || null,
        actorUserId: input.actorUserId,
      });
    } else if (input.kind === "EXPENSE") {
      await recordExpenseFromRetainedTx(tx, { branchId: input.branchId, category: input.category!, description: note, amount, actorUserId: input.actorUserId });
    } else {
      const label = input.kind === "SURPLUS" ? "sobrante" : "faltante sin explicar";
      await tx.retainedCashAdjustment.create({
        data: {
          branchId: input.branchId,
          amount: input.kind === "SURPLUS" ? amount : -amount,
          reason: `Conteo de lo guardado: ${label}${note ? `. ${note}` : ""}`,
          createdByUserId: input.actorUserId,
        },
      });
    }

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: input.branchId,
        module: "treasury",
        action: "TREASURY_RETAINED_DIFFERENCE_EXPLAINED",
        entityType: "Branch",
        entityId: input.branchId,
        metadataJson: { kind: input.kind, amount, countedAmount: input.countedAmount, systemBefore: accumulatedAmount, category: input.category ?? null, purchaseOrderId: input.purchaseOrderId ?? null, note } as Prisma.InputJsonValue,
      },
    });

    const after = await getAccumulatedRetainedTx(tx, input.branchId);
    return { systemAmount: after.accumulatedAmount, difference: retainedDifference(after.accumulatedAmount, input.countedAmount) };
  }, { maxWait: 15000, timeout: 30000 });
}

/**
 * Gasto pagado con lo guardado. Mismo recorrido que payPurchaseOrderFromRetainedTx:
 * sale de lo guardado (ajuste negativo), pasa por la custodia de quien lo anota
 * y sale de ella como gasto. Así Finanzas lo cuenta como "efectivo retenido"
 * sin exigir una cuenta de caja fuerte. La custodia queda igual.
 */
async function recordExpenseFromRetainedTx(
  tx: Prisma.TransactionClient,
  input: { branchId: string; category: ExpenseCategory; description: string; amount: number; actorUserId: string },
) {
  const today = new Date();
  const custody = await findOrCreateCustodyAccountTx(tx, { holderUserId: input.actorUserId, branchId: input.branchId });
  const expense = await tx.operatingExpense.create({
    data: {
      branchId: input.branchId,
      category: input.category,
      description: input.description,
      amount: new Prisma.Decimal(input.amount),
      effectiveFrom: today,
      effectiveTo: today,
      createdByUserId: input.actorUserId,
      kind: "PAID",
      paidAt: today,
    },
  });
  const reason = `Gasto pagado con lo guardado: ${input.description}`;
  await tx.retainedCashAdjustment.create({
    data: { branchId: input.branchId, amount: -input.amount, reason, custodyAccountId: custody.id, createdByUserId: input.actorUserId },
  });
  await createTreasuryEntryTx(tx, {
    accountId: custody.id,
    direction: "IN",
    amount: input.amount,
    entryType: "RECONCILIATION",
    counterpartyType: "INTERNAL",
    notes: `Sale de lo guardado en la sucursal: ${reason}`,
    createdByUserId: input.actorUserId,
  });
  await createTreasuryEntryTx(tx, {
    accountId: custody.id,
    direction: "OUT",
    amount: input.amount,
    entryType: "EXPENSE",
    counterpartyType: EXPENSE_CATEGORY_COUNTERPARTY[input.category],
    expensePaymentId: expense.id,
    notes: input.description,
    createdByUserId: input.actorUserId,
  });
  return expense;
}

/** Deja escrito que lo contado es igual a lo del sistema. Solo cuando ya cuadra. */
export async function recordRetainedCount(input: { branchId: string; countedAmount: number; actorUserId: string }) {
  const { accumulatedAmount } = await getAccumulatedRetainedTx(prisma, input.branchId);
  const difference = retainedDifference(accumulatedAmount, input.countedAmount);
  if (difference !== 0) throw new Error(`VALIDATION_ERROR: todavía hay C$${Math.abs(difference)} de diferencia sin explicar`);
  const log = await prisma.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: input.branchId,
      module: "treasury",
      action: RETAINED_COUNTED_ACTION,
      entityType: "Branch",
      entityId: input.branchId,
      metadataJson: { countedAmount: input.countedAmount },
    },
  });
  return { countedAt: log.occurredAt, countedAmount: input.countedAmount };
}

/** Último conteo que cuadró, por sucursal: para mostrar "contado el…" en Tesorería. */
export async function getLastRetainedCounts(branchIds: string[]): Promise<Map<string, { at: Date; amount: number }>> {
  const logs = await prisma.auditLog.findMany({
    where: { module: "treasury", action: RETAINED_COUNTED_ACTION, branchId: { in: branchIds } },
    orderBy: { occurredAt: "desc" },
    distinct: ["branchId"],
    select: { branchId: true, occurredAt: true, metadataJson: true },
  });
  return new Map(logs.map((l) => [l.branchId!, { at: l.occurredAt, amount: Number((l.metadataJson as { countedAmount?: number } | null)?.countedAmount ?? 0) }]));
}
