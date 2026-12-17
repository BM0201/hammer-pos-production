import { CashMovementType, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getActiveCashSession, syncCashSessionSnapshotTx, userCanOperateCashSessionTx } from "@/modules/cash-session/service";
import { logAuditEvent } from "@/modules/audit/service";
import { getPurchaseOrderPayable } from "@/modules/purchase-orders/payables";

/**
 * prompt-caja-gastos-pos-cobro.md Commit 1 — "Compra de mercadería o flete"
 * pagada con caja: arena, bloques, cemento, el flete de traerlos. Dinero que
 * SÍ sale de la caja (CashMovement PURCHASE_OUT, resta igual que un gasto —
 * ver CASH_OUTFLOW_TYPES) pero NUNCA es un gasto operativo: no crea
 * OperatingExpense, así que "Gastos del Local" y el libro de gastos no la
 * cuentan sin necesitar un filtro aparte en cada pantalla.
 *
 * Requiere caja abierta (a diferencia de createOperatingExpense, que puede
 * registrar sin caja abierta): una compra es SIEMPRE "pagué esto ahora", si
 * no hay caja abierta no hay de dónde salió el dinero.
 */
export type CreateCashPurchaseInput = {
  branchId: string;
  amount: number;
  description: string;
  supplierName?: string | null;
  kind: "GOODS" | "FREIGHT";
  receiptPhotoUrl?: string | null;
  /** Pedido de compra que se paga con esta salida de caja: descuenta su saldo en Por pagar. */
  purchaseOrderId?: string | null;
};

export async function createCashPurchase(input: CreateCashPurchaseInput, actorUserId: string) {
  const activeSession = await getActiveCashSession({ branchId: input.branchId });
  if (!activeSession) {
    throw new Error("VALIDATION_ERROR: no hay una caja abierta en esta sucursal para pagar esta compra.");
  }

  const result = await prisma.$transaction(async (tx) => {
    if (!(await userCanOperateCashSessionTx(tx, { cashSessionId: activeSession.id, userId: actorUserId, branchId: input.branchId }))) {
      throw new Error("CASH_SESSION_OPERATOR_REQUIRED");
    }
    if (input.purchaseOrderId) {
      // Mismo guard que un pago desde banco (treasury recordAccountPaymentTx): se traba el pedido y no se paga de más.
      await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${input.purchaseOrderId} FOR UPDATE`;
      const po = await tx.purchaseOrder.findUnique({ where: { id: input.purchaseOrderId }, select: { id: true } });
      if (!po) throw new Error("VALIDATION_ERROR: la orden de compra no existe");
      const payable = await getPurchaseOrderPayable(input.purchaseOrderId, tx);
      if (payable.debt <= 0) throw new Error("VALIDATION_ERROR: esta orden todavía no tiene recepciones registradas — no hay deuda que pagar");
      if (Math.round((input.amount - payable.balance) * 100) / 100 > 0) {
        throw new Error(`PURCHASE_OVERPAYMENT: el pago (${input.amount}) supera el saldo pendiente de la orden (${payable.balance})`);
      }
    }

    const movement = await tx.cashMovement.create({
      data: {
        cashSessionId: activeSession.id,
        type: CashMovementType.PURCHASE_OUT,
        amount: new Prisma.Decimal(input.amount),
        reason: input.description,
        createdByUserId: actorUserId,
      },
    });

    const purchase = await tx.cashPurchase.create({
      data: {
        branchId: input.branchId,
        amount: new Prisma.Decimal(input.amount),
        description: input.description,
        supplierName: input.supplierName ?? null,
        kind: input.kind,
        cashMovementId: movement.id,
        createdById: actorUserId,
        receiptPhotoUrl: input.receiptPhotoUrl ?? null,
        purchaseOrderId: input.purchaseOrderId ?? null,
      },
    });

    await syncCashSessionSnapshotTx(tx, activeSession.id);

    return purchase;
  });

  await logAuditEvent({
    actorUserId,
    branchId: input.branchId,
    module: "finance",
    action: "CASH_PURCHASE_CREATED",
    entityType: "CashPurchase",
    entityId: result.id,
    metadataJson: { amount: input.amount, description: input.description, kind: input.kind, supplierName: input.supplierName ?? null, purchaseOrderId: input.purchaseOrderId ?? null },
  });

  return result;
}

/** "Informativo: compras pagadas con caja" en Gastos, y "pendiente de vincular a una Entrada" en Compras. */
export async function listCashPurchasesByBranch(branchId: string, range?: { gte: Date; lt: Date }) {
  return prisma.cashPurchase.findMany({
    where: { branchId, ...(range ? { createdAt: { gte: range.gte, lt: range.lt } } : {}) },
    orderBy: { createdAt: "desc" },
  });
}
