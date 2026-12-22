import {
  ApprovalStatus,
  ApprovalType,
  CashMovementType,
  CashSessionStatus,
  CreditNoteStatus,
  CustomerRiskLevel,
  InventoryCondition,
  InventoryMovementType,
  PaymentStatus,
  Prisma,
  RefundMethod,
  RefundStatus,
  ReturnedItemCondition,
  ReturnInventoryDestination,
  SaleCancellationStatus,
  SaleOrderStatus,
  SaleReturnStatus,
  SaleReturnType,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { orderCreditBalanceTx } from "@/modules/credit/service";
import { syncCashSessionSnapshotTx } from "@/modules/cash-session/service";
import { createInventoryMovementTx } from "@/modules/inventory/service";
import { convertBaseUnitCostToSaleUnitCost } from "@/modules/inventory/unit-conversion";
import { refreshOperationalDaySummaryTx, businessDateFromNow, sweepDayToAwaitingReviewTx } from "@/modules/operations/service";
import { cancelSaleOrderTx, isSaleOrderReturnable } from "@/modules/sales/service";
import { reverseSaleTenderEntriesTx } from "@/modules/treasury/service";
import type { CashRefundHandling } from "@/modules/sales/cancellation-cash-policy";

type Actor = {
  userId: string;
  roleCode?: string | null;
  globalRoles?: string[];
};

type SaleReturnItemInput = {
  saleOrderLineId: string;
  quantity: number;
  condition: ReturnedItemCondition;
  inventoryDestination: ReturnInventoryDestination;
};

type RequestSaleReturnInput = {
  saleOrderId: string;
  reason: string;
  returnType: SaleReturnType;
  items: SaleReturnItemInput[];
};

type ExecuteSaleReturnInput = {
  refundMethod: RefundMethod;
  cashSessionId?: string | null;
};

const CANCELLABLE_SALE_STATUSES: SaleOrderStatus[] = [
  SaleOrderStatus.PENDING_PAYMENT,
  SaleOrderStatus.PAID,
  SaleOrderStatus.DISPATCH_PENDING,
  SaleOrderStatus.DISPATCHED,
];

const REJECTABLE_RETURN_STATUSES: SaleReturnStatus[] = [
  SaleReturnStatus.REQUESTED,
  SaleReturnStatus.APPROVED,
];

const REJECTABLE_CANCELLATION_STATUSES: SaleCancellationStatus[] = [
  SaleCancellationStatus.REQUESTED,
  SaleCancellationStatus.APPROVED,
];

/**
 * prompt-historial-sucursal.md Fase 1.4 — REQUESTED/APPROVED son los dos
 * estados no terminales de una anulación: mismo set que
 * REJECTABLE_CANCELLATION_STATUSES (todavía se puede actuar sobre ellas),
 * reutilizado acá para decidir si ya "hay una en curso" y bloquear una
 * segunda solicitud. Exportada para poder testear la clasificación sin
 * base de datos — requestSaleCancellation entero sigue sin ser testeable
 * sin DB real, mismo criterio que el resto de este archivo (ningún export
 * de acá separa su cuerpo transaccional en una función tx-inyectable).
 */
export function isPendingCancellationStatus(status: SaleCancellationStatus): boolean {
  return REJECTABLE_CANCELLATION_STATUSES.includes(status);
}

function isMasterActor(actor: Actor): boolean {
  return actor.roleCode === "MASTER"
    || actor.roleCode === "OWNER"
    || actor.roleCode === "SYSTEM_ADMIN"
    || Boolean(actor.globalRoles?.some((role) => role === "MASTER" || role === "OWNER" || role === "SYSTEM_ADMIN"));
}

function assertMasterActor(actor: Actor): void {
  if (!isMasterActor(actor)) throw new Error("FORBIDDEN_MASTER_ONLY");
}

function d(value: Prisma.Decimal | number | string | null | undefined): Prisma.Decimal {
  return new Prisma.Decimal(value ?? 0);
}

function n(value: Prisma.Decimal | number | string | null | undefined): number {
  return Number(value ?? 0);
}

function toJsonValue(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function returnNumber(branchCode: string): string {
  return `SR-${branchCode}-${Date.now().toString(36).toUpperCase()}`;
}

async function createApprovalRequestTx(tx: Prisma.TransactionClient, input: {
  type: ApprovalType;
  branchId: string;
  referenceType: string;
  referenceId: string;
  reason: string;
  payloadJson: Prisma.InputJsonValue;
  requestedByUserId: string;
}) {
  const existing = await tx.approvalRequest.findFirst({
    where: {
      type: input.type,
      branchId: input.branchId,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      status: { in: [ApprovalStatus.REQUESTED, ApprovalStatus.UNDER_REVIEW] },
    },
    orderBy: { createdAt: "desc" },
  });
  if (existing) return { requestId: existing.id, created: false };

  const request = await tx.approvalRequest.create({
    data: {
      type: input.type,
      status: ApprovalStatus.REQUESTED,
      branchId: input.branchId,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      reason: input.reason,
      payloadJson: input.payloadJson,
      requestedByUserId: input.requestedByUserId,
    },
  });

  await tx.auditLog.create({
    data: {
      actorUserId: input.requestedByUserId,
      branchId: input.branchId,
      module: "approvals",
      action: "APPROVAL_REQUEST_CREATED",
      entityType: "ApprovalRequest",
      entityId: request.id,
      metadataJson: toJsonValue({
        type: input.type,
        referenceType: input.referenceType,
        referenceId: input.referenceId,
      }),
    },
  });

  return { requestId: request.id, created: true };
}

export function assertReturnItemDestination(input: {
  condition: ReturnedItemCondition;
  inventoryDestination: ReturnInventoryDestination;
}) {
  if (input.condition === ReturnedItemCondition.GOOD && input.inventoryDestination !== ReturnInventoryDestination.SELLABLE) {
    throw new Error("RETURN_ITEM_GOOD_MUST_GO_TO_SELLABLE");
  }
  if (input.condition === ReturnedItemCondition.DAMAGED && input.inventoryDestination !== ReturnInventoryDestination.DAMAGED) {
    throw new Error("RETURN_ITEM_DAMAGED_MUST_GO_TO_DAMAGED");
  }
  if (input.condition === ReturnedItemCondition.NOT_RETURNED && input.inventoryDestination !== ReturnInventoryDestination.NONE) {
    throw new Error("RETURN_ITEM_NOT_RETURNED_MUST_GO_TO_NONE");
  }
}

export function calculateRefundableAmount(input: {
  quantity: Prisma.Decimal;
  originalQuantity: Prisma.Decimal;
  lineSubtotal: Prisma.Decimal;
  /** Venta con tarjeta: se devuelve lo que pagó, con su parte del 6% (grandTotal ya lo incluye). */
  grandTotal?: Prisma.Decimal;
  cardPriceAmount?: Prisma.Decimal;
  /** Factura con retención: el cliente no pagó lo que retuvo, eso no se le devuelve. */
  retentionAmount?: Prisma.Decimal;
}): Prisma.Decimal {
  if (input.originalQuantity.lte(0)) throw new Error("INVALID_ORIGINAL_QUANTITY");
  const base = input.lineSubtotal.mul(input.quantity).div(input.originalQuantity);
  const card = input.cardPriceAmount ?? new Prisma.Decimal(0);
  const retention = input.retentionAmount ?? new Prisma.Decimal(0);
  if (!input.grandTotal || (!card.gt(0) && !retention.gt(0))) return base;
  // Lo pagado de verdad (total − retención) sobre el precio de los productos (total − 6% de tarjeta).
  return base.mul(input.grandTotal.sub(retention)).div(input.grandTotal.sub(card)).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
}

/**
 * Costo por unidad de VENTA con que reingresa lo devuelto: el mismo con que
 * salió esa venta, para que Finanzas (cogsReturned) reste lo que sumó. Sin
 * salida registrada (venta offline sin stock), el costo conocido del producto.
 * Nunca el precio de venta; 0 = sin costo.
 */
export function effectiveReturnCost(input: {
  productId: string;
  saleOutMovements: Array<{
    productId: string;
    inputProductId: string | null;
    unitCost: Prisma.Decimal;
    conversionFactorSnapshot: Prisma.Decimal | null;
  }>;
  lineCostSnapshot?: Prisma.Decimal | null;
  productAverageCost?: Prisma.Decimal | null;
  productGlobalCost?: Prisma.Decimal | null;
  productLastPurchaseCost?: Prisma.Decimal | null;
}): Prisma.Decimal {
  // La orden no repite producto (@@unique saleOrderId+productId): hay una sola salida por línea.
  const saleOut = input.saleOutMovements.find((mv) => (mv.inputProductId ?? mv.productId) === input.productId);
  if (saleOut) {
    // unitCost está por unidad base; la devolución se registra en la unidad vendida.
    return convertBaseUnitCostToSaleUnitCost({
      baseUnitCost: saleOut.unitCost,
      conversionFactor: saleOut.conversionFactorSnapshot ?? 1,
    });
  }
  const candidates = [
    input.lineCostSnapshot,
    input.productAverageCost,
    input.productGlobalCost,
    input.productLastPurchaseCost,
  ];
  return candidates.find((value) => value && value.gt(0)) ?? new Prisma.Decimal(0);
}

async function findOpenOperationalDayId(tx: Prisma.TransactionClient, branchId: string) {
  const day = await tx.operationalDay.findFirst({
    where: { branchId, lifecycle: "ACTIVE" },
    orderBy: { openedAt: "desc" },
    select: { id: true, branchId: true, businessDate: true },
  });
  if (!day) return null;
  if (day.businessDate.getTime() !== businessDateFromNow().getTime()) {
    // Día Operativo 360: un día ACTIVE de fecha anterior ya no bloquea — se
    // barre a AWAITING_REVIEW (mismo camino que ventas/apertura de caja) y la
    // devolución se procesa como si no hubiera día abierto todavía (sin
    // auto-abrir "hoy" como efecto secundario de una devolución — eso lo hace
    // la próxima venta o apertura de caja, igual que siempre).
    await sweepDayToAwaitingReviewTx(tx, day, { bySystem: true });
    return null;
  }
  return day.id;
}

async function getPaidOrderForReturn(tx: Prisma.TransactionClient, saleOrderId: string) {
  const order = await tx.saleOrder.findUnique({
    where: { id: saleOrderId },
    include: {
      branch: { select: { id: true, code: true } },
      customer: { select: { id: true } },
      lines: {
        include: {
          product: {
            select: {
              id: true,
              averageCost: true,
              globalCost: true,
              lastPurchaseCost: true,
            },
          },
        },
      },
      payments: { where: { status: PaymentStatus.POSTED }, orderBy: { paidAt: "desc" } },
      transportServices: { select: { id: true, status: true } },
    },
  });
  if (!order) throw new Error("SALE_ORDER_NOT_FOUND");
  if (!isSaleOrderReturnable(order.status)) {
    throw new Error("SALE_ORDER_NOT_RETURNABLE");
  }
  if (order.payments.length === 0) throw new Error("SALE_ORDER_NOT_PAID");
  return order;
}

async function alreadyRequestedOrReturnedByLine(tx: Prisma.TransactionClient, saleOrderId: string) {
  const returns = await tx.saleReturn.findMany({
    where: {
      saleOrderId,
      status: { notIn: [SaleReturnStatus.REJECTED, SaleReturnStatus.CANCELLED] },
    },
    include: { items: true },
  });
  const map = new Map<string, Prisma.Decimal>();
  for (const saleReturn of returns) {
    for (const item of saleReturn.items) {
      const current = map.get(item.saleOrderLineId) ?? new Prisma.Decimal(0);
      map.set(item.saleOrderLineId, current.add(item.quantity));
    }
  }
  return map;
}

export async function requestSaleReturn(input: RequestSaleReturnInput, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const order = await getPaidOrderForReturn(tx, input.saleOrderId);
    // Al crédito con saldo: devolver le pagaría al cliente algo que no ha pagado.
    if ((await orderCreditBalanceTx(tx, order.id)) > 0.005) {
      throw new Error("VALIDATION_ERROR: Esta factura al crédito todavía tiene saldo. Cobra el crédito primero o anula la venta.");
    }
    const lineById = new Map(order.lines.map((line) => [line.id, line]));
    const alreadyReturned = await alreadyRequestedOrReturnedByLine(tx, order.id);
    const operationalDayId = await findOpenOperationalDayId(tx, order.branchId);
    const affectsClosedOperationalDay = operationalDayId === null;

    const itemsData = input.items.map((item) => {
      assertReturnItemDestination(item);
      const line = lineById.get(item.saleOrderLineId);
      if (!line) throw new Error("SALE_RETURN_LINE_NOT_IN_ORDER");
      const requestedQty = new Prisma.Decimal(item.quantity);
      const previousQty = alreadyReturned.get(line.id) ?? new Prisma.Decimal(0);
      // Lo que se llevó en efectivo nunca salió: solo se puede devolver lo que sí se entregó.
      if (previousQty.add(requestedQty).gt(line.quantity.sub(line.cashHandedQuantity))) throw new Error("SALE_RETURN_QUANTITY_EXCEEDS_SOLD");
      const refundableAmount = calculateRefundableAmount({
        quantity: requestedQty,
        originalQuantity: line.quantity,
        lineSubtotal: line.lineSubtotal,
        grandTotal: order.grandTotal,
        cardPriceAmount: order.cardPriceAmount,
        retentionAmount: order.retentionAmount,
      });
      return {
        saleOrderLineId: line.id,
        productId: line.productId,
        quantity: requestedQty,
        unitPricePaid: line.unitPrice,
        discountAllocated: line.discountAmount.mul(requestedQty).div(line.quantity),
        refundableAmount,
        condition: item.condition,
        inventoryDestination: item.inventoryDestination,
      };
    });

    const saleReturn = await tx.saleReturn.create({
      data: {
        returnNumber: returnNumber(order.branch.code),
        saleOrderId: order.id,
        branchId: order.branchId,
        customerId: order.customerId,
        operationalDayId,
        requestedByUserId: actor.userId,
        status: SaleReturnStatus.REQUESTED,
        returnType: input.returnType,
        reason: input.reason,
        affectsClosedOperationalDay,
        requiresMasterApproval: true,
        items: { create: itemsData },
      },
      include: { items: true },
    });

    const approval = await createApprovalRequestTx(tx, {
      type: ApprovalType.RETURN,
      branchId: order.branchId,
      referenceType: "SaleReturn",
      referenceId: saleReturn.id,
      reason: input.reason,
      payloadJson: toJsonValue({
        saleOrderId: order.id,
        returnNumber: saleReturn.returnNumber,
        returnType: input.returnType,
        refundableAmount: itemsData.reduce((sum, item) => sum + n(item.refundableAmount), 0),
      }),
      requestedByUserId: actor.userId,
    });
    await tx.saleReturn.update({
      where: { id: saleReturn.id },
      data: { approvalRequestId: approval.requestId },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: order.branchId,
        module: "sales_returns",
        action: "SALE_RETURN_REQUESTED",
        entityType: "SaleReturn",
        entityId: saleReturn.id,
        metadataJson: toJsonValue({ saleOrderId: order.id, approvalRequestId: approval.requestId }),
      },
    });

    return tx.saleReturn.findUniqueOrThrow({ where: { id: saleReturn.id }, include: { items: true } });
  });
}

export async function approveSaleReturn(returnId: string, actor: Actor) {
  assertMasterActor(actor);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.saleReturn.findUniqueOrThrow({ where: { id: returnId } });
    if (existing.status !== SaleReturnStatus.REQUESTED) throw new Error("SALE_RETURN_NOT_REQUESTED");
    const updated = await tx.saleReturn.update({
      where: { id: returnId },
      data: {
        status: SaleReturnStatus.APPROVED,
        approvedByMasterId: actor.userId,
        approvedAt: new Date(),
      },
    });
    if (existing.approvalRequestId) {
      await tx.approvalRequest.update({
        where: { id: existing.approvalRequestId },
        data: {
          status: "APPROVED",
          resolvedByUserId: actor.userId,
          resolvedAt: new Date(),
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: updated.branchId,
        module: "sales_returns",
        action: "SALE_RETURN_APPROVED",
        entityType: "SaleReturn",
        entityId: updated.id,
      },
    });
    return updated;
  });
}

export async function rejectSaleReturn(returnId: string, reason: string, actor: Actor) {
  assertMasterActor(actor);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.saleReturn.findUniqueOrThrow({ where: { id: returnId } });
    if (!REJECTABLE_RETURN_STATUSES.includes(existing.status)) {
      throw new Error("SALE_RETURN_NOT_REJECTABLE");
    }
    const updated = await tx.saleReturn.update({
      where: { id: returnId },
      data: { status: SaleReturnStatus.REJECTED },
    });
    if (existing.approvalRequestId) {
      await tx.approvalRequest.update({
        where: { id: existing.approvalRequestId },
        data: {
          status: "REJECTED",
          resolvedByUserId: actor.userId,
          resolvedAt: new Date(),
          resolutionNotes: reason,
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: updated.branchId,
        module: "sales_returns",
        action: "SALE_RETURN_REJECTED",
        entityType: "SaleReturn",
        entityId: updated.id,
        metadataJson: { reason },
      },
    });
    return updated;
  });
}

async function addDamagedInventoryTx(tx: Prisma.TransactionClient, input: {
  branchId: string;
  productId: string;
  quantity: Prisma.Decimal;
  unitCost: Prisma.Decimal;
  referenceId: string;
  actorUserId: string;
}) {
  await tx.inventoryConditionBalance.upsert({
    where: {
      branchId_productId_condition: {
        branchId: input.branchId,
        productId: input.productId,
        condition: InventoryCondition.DAMAGED,
      },
    },
    create: {
      branchId: input.branchId,
      productId: input.productId,
      condition: InventoryCondition.DAMAGED,
      quantity: input.quantity,
    },
    update: { quantity: { increment: input.quantity } },
  });
  const movement = await tx.inventoryMovement.create({
    data: {
      branchId: input.branchId,
      productId: input.productId,
      movementType: InventoryMovementType.RETURN_IN_DAMAGED,
      quantity: input.quantity,
      unitCost: input.unitCost,
      referenceType: "SALE_RETURN_DAMAGED",
      referenceId: input.referenceId,
      notes: "Producto devuelto a inventario danado visible",
      userId: input.actorUserId,
    },
  });
  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: input.branchId,
      module: "sales_returns",
      action: "DAMAGED_INVENTORY_RECEIVED",
      entityType: "InventoryConditionBalance",
      entityId: movement.id,
      metadataJson: toJsonValue({
        productId: input.productId,
        quantity: input.quantity.toString(),
        unitCost: input.unitCost.toString(),
        referenceId: input.referenceId,
      }),
    },
  });
  return movement;
}

export async function executeSaleReturn(returnId: string, input: ExecuteSaleReturnInput, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    const saleReturn = await tx.saleReturn.findUniqueOrThrow({
      where: { id: returnId },
      include: {
        items: {
          include: {
            saleOrderLine: {
              include: {
                product: { select: { averageCost: true, globalCost: true, lastPurchaseCost: true } },
              },
            },
          },
        },
        saleOrder: {
          include: {
            payments: { where: { status: PaymentStatus.POSTED }, orderBy: { paidAt: "desc" } },
            branch: { select: { code: true } },
          },
        },
      },
    });
    if (saleReturn.status !== SaleReturnStatus.APPROVED) throw new Error("SALE_RETURN_NOT_APPROVED");
    if (input.refundMethod === RefundMethod.CASH && !input.cashSessionId) throw new Error("CASH_SESSION_REQUIRED_FOR_CASH_REFUND");

    // Transporte excluido: refundableAmount se calculó sobre lineSubtotal (no
    // incluye transportAmount que está a nivel de cabecera de la orden).
    const totalRefundable = saleReturn.items.reduce((sum, item) => sum.add(item.refundableAmount), new Prisma.Decimal(0));

    // Validar que refundableAmount no supere lo efectivamente pagado.
    const totalPaid = saleReturn.saleOrder.payments.reduce((sum, p) => sum.add(p.amount), new Prisma.Decimal(0));
    if (totalRefundable.gt(totalPaid)) throw new Error("REFUND_EXCEEDS_AMOUNT_PAID");

    // Validar compatibilidad de método de refund con método original de pago.
    // CREDIT_NOTE siempre está permitido como alternativa aprobada.
    if (input.refundMethod !== RefundMethod.CREDIT_NOTE && saleReturn.saleOrder.payments.length > 0) {
      const originalMethods = new Set(saleReturn.saleOrder.payments.map((p) => p.method));
      const isMixed = originalMethods.has("MIXED" as never) || originalMethods.size > 1;
      if (!isMixed) {
        const originalMethod = saleReturn.saleOrder.payments[0].method;
        // CASH↔CASH, CARD↔CARD, TRANSFER↔TRANSFER permitidos directamente.
        // Cualquier cambio de método requiere excepción Master (campo approvedByMasterId
        // ya proviene de la aprobación de la devolución).
        if (
          originalMethod === "CASH" && input.refundMethod !== RefundMethod.CASH ||
          originalMethod === "CARD" && input.refundMethod !== RefundMethod.CARD ||
          originalMethod === "TRANSFER" && input.refundMethod !== RefundMethod.TRANSFER
        ) {
          if (!saleReturn.approvedByMasterId) {
            throw new Error("REFUND_METHOD_MISMATCH_REQUIRES_MASTER_EXCEPTION");
          }
          // Con aprobación Master registrada, el cambio de método queda auditado.
        }
      }
      // Pago mixto: cualquier método está permitido, queda auditado.
    }

    const inventoryMovementIds: string[] = [];
    const saleOutMovements = await tx.inventoryMovement.findMany({
      where: {
        referenceId: saleReturn.saleOrderId,
        movementType: { in: [InventoryMovementType.SALE_OUT, "PACKAGE_SALE_OUT", "LOOSE_UNIT_SALE_OUT"] },
      },
      select: { productId: true, inputProductId: true, unitCost: true, conversionFactorSnapshot: true },
    });

    for (const item of saleReturn.items) {
      const cost = effectiveReturnCost({
        productId: item.productId,
        saleOutMovements,
        lineCostSnapshot: item.saleOrderLine.costSnapshot,
        productAverageCost: item.saleOrderLine.product.averageCost,
        productGlobalCost: item.saleOrderLine.product.globalCost,
        productLastPurchaseCost: item.saleOrderLine.product.lastPurchaseCost,
      });
      if (item.inventoryDestination === ReturnInventoryDestination.SELLABLE) {
        const result = await createInventoryMovementTx(tx, {
          actorUserId: actor.userId,
          branchId: saleReturn.branchId,
          productId: item.productId,
          movementType: InventoryMovementType.RETURN_IN,
          quantity: n(item.quantity),
          unitCost: n(cost),
          referenceType: "SALE_RETURN",
          referenceId: saleReturn.id,
          notes: `Devolucion ${saleReturn.returnNumber}`,
          // shortcut: una venta que salió con costo 0 reingresa al WAC vigente sin moverlo, no a 0; usar EXPLICIT como la anulación si llegan a ser muchas.
          keepWac: cost.eq(0),
        });
        inventoryMovementIds.push(result.movement.id);
      } else if (item.inventoryDestination === ReturnInventoryDestination.DAMAGED) {
        const movement = await addDamagedInventoryTx(tx, {
          actorUserId: actor.userId,
          branchId: saleReturn.branchId,
          productId: item.productId,
          quantity: item.quantity,
          unitCost: cost,
          referenceId: saleReturn.id,
        });
        inventoryMovementIds.push(movement.id);
      }
    }

    let refundId: string | null = null;
    let creditNoteId: string | null = null;
    if (input.refundMethod === RefundMethod.CREDIT_NOTE) {
      if (!saleReturn.customerId) throw new Error("CUSTOMER_REQUIRED_FOR_CREDIT_NOTE");
      // Generar secuencia y número legible dentro de la tx.
      // @@unique([branchId, sequence]) garantiza que una colisión concurrente
      // produzca un error de constraint en lugar de un número duplicado.
      const lastNote = await tx.creditNote.findFirst({
        where: { branchId: saleReturn.branchId },
        orderBy: { sequence: "desc" },
        select: { sequence: true },
      });
      const sequence = (lastNote?.sequence ?? 0) + 1;
      const branchCode = saleReturn.saleOrder.branch.code;
      const year = new Date().getFullYear();
      const creditNoteNumber = `NC-${branchCode}-${year}-${String(sequence).padStart(5, "0")}`;
      const issuedAt = new Date();

      const note = await tx.creditNote.create({
        data: {
          creditNoteNumber,
          sequence,
          branchId: saleReturn.branchId,
          customerId: saleReturn.customerId,
          saleOrderId: saleReturn.saleOrderId,
          saleReturnId: saleReturn.id,
          amount: totalRefundable,
          availableAmount: totalRefundable,
          reason: saleReturn.reason,
          status: CreditNoteStatus.AVAILABLE,
          issuedAt,
          createdByUserId: actor.userId,
          approvedByMasterId: saleReturn.approvedByMasterId,
        },
      });
      creditNoteId = note.id;
      await tx.auditLog.create({
        data: {
          actorUserId: actor.userId,
          branchId: saleReturn.branchId,
          module: "sales_returns",
          action: "CREDIT_NOTE_CREATED",
          entityType: "CreditNote",
          entityId: note.id,
          metadataJson: toJsonValue({
            creditNoteNumber,
            sequence,
            customerId: saleReturn.customerId,
            amount: totalRefundable.toString(),
            saleReturnId: saleReturn.id,
            approvedByMasterId: saleReturn.approvedByMasterId,
          }),
        },
      });

      // Auditoría 2026-07-22 (ALTO Órdenes): una devolución liquidada con
      // CREDIT_NOTE nunca generaba un Refund — Finanzas (computeRealPerformance,
      // finance/service.ts) solo resta refunds vía Refund.status=POSTED, así
      // que estas devoluciones nunca bajaban de las ventas brutas/margen
      // reportado, aunque el cliente ya no vaya a pagar ese monto en efectivo.
      // No es dinero que salió de caja (no hay CashMovement aquí, correcto),
      // pero SÍ es ingreso que la empresa no va a cobrar — debe reflejarse.
      const refund = await tx.refund.create({
        data: {
          saleReturnId: saleReturn.id,
          paymentId: saleReturn.saleOrder.payments[0]?.id ?? null,
          cashSessionId: null,
          branchId: saleReturn.branchId,
          customerId: saleReturn.customerId,
          method: RefundMethod.CREDIT_NOTE,
          amount: totalRefundable,
          status: RefundStatus.POSTED,
          requiresApproval: true,
          postedByUserId: actor.userId,
          approvedByMasterId: saleReturn.approvedByMasterId,
          postedAt: new Date(),
        },
      });
      refundId = refund.id;
      await tx.auditLog.create({
        data: {
          actorUserId: actor.userId,
          branchId: saleReturn.branchId,
          module: "sales_returns",
          action: "REFUND_POSTED",
          entityType: "Refund",
          entityId: refund.id,
          metadataJson: toJsonValue({
            method: RefundMethod.CREDIT_NOTE,
            amount: totalRefundable.toString(),
            saleReturnId: saleReturn.id,
            creditNoteId: note.id,
          }),
        },
      });
    } else {
      if (input.refundMethod === RefundMethod.CASH) {
        const session = await tx.cashSession.findUniqueOrThrow({ where: { id: input.cashSessionId! }, include: { physicalCashBox: { select: { branchId: true } } } });
        if (session.status !== CashSessionStatus.OPEN) throw new Error("CASH_SESSION_NOT_OPEN");
        // El cliente manda el cashSessionId: sin esto, el reembolso podía salir de la gaveta de otra sucursal.
        if (session.physicalCashBox.branchId !== saleReturn.branchId) throw new Error("CASH_BOX_BRANCH_MISMATCH");
        if (session.operationalDayId) await refreshOperationalDaySummaryTx(tx, session.operationalDayId);
        await tx.cashMovement.create({
          data: {
            cashSessionId: session.id,
            type: CashMovementType.REFUND_OUT,
            amount: totalRefundable,
            reason: `Refund devolucion ${saleReturn.returnNumber}`,
            createdByUserId: actor.userId,
            approvedByUserId: saleReturn.approvedByMasterId,
          },
        });
        await syncCashSessionSnapshotTx(tx, session.id);
      } else if (input.refundMethod === RefundMethod.TRANSFER || input.refundMethod === RefundMethod.CARD) {
        // El reembolso digital sale de la cuenta donde entró la venta (Tesorería).
        await reverseSaleTenderEntriesTx(tx, {
          paymentIds: saleReturn.saleOrder.payments.map((p) => p.id),
          orderNumber: saleReturn.saleOrder.orderNumber,
          amount: totalRefundable.toNumber(),
          method: input.refundMethod,
          occurredAt: new Date(),
          createdByUserId: actor.userId,
          notes: `Devolución ${saleReturn.returnNumber}`,
        });
      }
      const refund = await tx.refund.create({
        data: {
          saleReturnId: saleReturn.id,
          paymentId: saleReturn.saleOrder.payments[0]?.id ?? null,
          cashSessionId: input.cashSessionId ?? null,
          branchId: saleReturn.branchId,
          customerId: saleReturn.customerId,
          method: input.refundMethod,
          amount: totalRefundable,
          status: RefundStatus.POSTED,
          requiresApproval: true,
          postedByUserId: actor.userId,
          approvedByMasterId: saleReturn.approvedByMasterId,
          postedAt: new Date(),
        },
      });
      refundId = refund.id;
      await tx.auditLog.create({
        data: {
          actorUserId: actor.userId,
          branchId: saleReturn.branchId,
          module: "sales_returns",
          action: "REFUND_POSTED",
          entityType: "Refund",
          entityId: refund.id,
          metadataJson: toJsonValue({
            method: input.refundMethod,
            amount: totalRefundable.toString(),
            saleReturnId: saleReturn.id,
            cashSessionId: input.cashSessionId ?? null,
          }),
        },
      });
    }

    // Opción A: transición atómica — si otro request ya ejecutó esta devolución,
    // updateMany retorna count=0 y lanzamos error en lugar de sobrescribir.
    const updateResult = await tx.saleReturn.updateMany({
      where: { id: saleReturn.id, status: SaleReturnStatus.APPROVED },
      data: { status: SaleReturnStatus.EXECUTED, executedAt: new Date() },
    });
    if (updateResult.count === 0) throw new Error("SALE_RETURN_ALREADY_EXECUTED");

    const updated = await tx.saleReturn.findUniqueOrThrow({ where: { id: saleReturn.id } });

    if (saleReturn.customerId) {
      await recalculateCustomerCreditScoreTx(tx, saleReturn.customerId);
    }
    // operationalDayId es el día donde se EJECUTA la devolución (día de ajuste).
    // El día original de la venta se puede rastrear por saleOrder.operationalDayId.
    // TODO: agregar originalOperationalDayId y adjustmentOperationalDayId en una
    // migración futura para trazabilidad cross-day completa.
    if (saleReturn.operationalDayId) {
      const day = await tx.operationalDay.findUnique({ where: { id: saleReturn.operationalDayId } });
      if (day?.reviewStatus !== "CONFIRMED") await refreshOperationalDaySummaryTx(tx, saleReturn.operationalDayId);
    }

    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: saleReturn.branchId,
        module: "sales_returns",
        action: "SALE_RETURN_EXECUTED",
        entityType: "SaleReturn",
        entityId: saleReturn.id,
        metadataJson: toJsonValue({ refundId, creditNoteId, inventoryMovementIds, refundMethod: input.refundMethod }),
      },
    });

    return { saleReturn: updated, refundId, creditNoteId, inventoryMovementIds };
  }, { timeout: 20000 });
}

export async function requestSaleCancellation(saleOrderId: string, reason: string, actor: Actor) {
  return prisma.$transaction(async (tx) => {
    // prompt-historial-sucursal.md Fase 1.4 — no había ningún guard contra
    // duplicados: se podían crear N solicitudes REQUESTED para la misma
    // orden (y N aprobaciones en la cola). Bloquea la fila ANTES de leer
    // para que dos requests simultáneos no pasen los dos el chequeo de
    // abajo (mismo patrón FOR UPDATE que cash-session/service.ts).
    await tx.$queryRaw`
      SELECT id FROM "SaleOrder"
      WHERE id = ${saleOrderId}
      FOR UPDATE
    `;

    const order = await tx.saleOrder.findUniqueOrThrow({
      where: { id: saleOrderId },
      include: { transportServices: true, branch: { select: { id: true } } },
    });
    if (!CANCELLABLE_SALE_STATUSES.includes(order.status)) {
      throw new Error("SALE_ORDER_NOT_CANCELLABLE");
    }
    const existingPending = await tx.saleCancellation.findFirst({
      where: { saleOrderId, status: { in: REJECTABLE_CANCELLATION_STATUSES } },
      select: { id: true },
    });
    if (existingPending) throw new Error("SALE_CANCELLATION_ALREADY_PENDING");
    const operationalDayId = await findOpenOperationalDayId(tx, order.branchId);
    const hadTransport = order.requiresTransport || order.transportServices.length > 0 || order.transportAmount.gt(0);
    const transportWasExecuted = order.transportServices.some((transport) => transport.status === "DELIVERED");
    const cancellation = await tx.saleCancellation.create({
      data: {
        saleOrderId: order.id,
        branchId: order.branchId,
        operationalDayId,
        requestedByUserId: actor.userId,
        reason,
        hadTransport,
        transportWasExecuted,
      },
    });
    const approval = await createApprovalRequestTx(tx, {
      type: ApprovalType.OPERATION_OVERRIDE,
      branchId: order.branchId,
      referenceType: "SaleCancellation",
      referenceId: cancellation.id,
      reason,
      payloadJson: toJsonValue({ saleOrderId, hadTransport, transportWasExecuted }),
      requestedByUserId: actor.userId,
    });
    await tx.saleCancellation.update({ where: { id: cancellation.id }, data: { approvalRequestId: approval.requestId } });
    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: order.branchId,
        module: "sales_cancellations",
        action: "SALE_CANCELLATION_REQUESTED",
        entityType: "SaleCancellation",
        entityId: cancellation.id,
        metadataJson: { saleOrderId, approvalRequestId: approval.requestId, hadTransport, transportWasExecuted },
      },
    });
    return tx.saleCancellation.findUniqueOrThrow({ where: { id: cancellation.id } });
  });
}

export async function approveSaleCancellation(cancellationId: string, actor: Actor) {
  assertMasterActor(actor);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.saleCancellation.findUniqueOrThrow({ where: { id: cancellationId } });
    if (existing.status !== SaleCancellationStatus.REQUESTED) throw new Error("SALE_CANCELLATION_NOT_REQUESTED");
    const updated = await tx.saleCancellation.update({
      where: { id: cancellationId },
      data: { status: SaleCancellationStatus.APPROVED, approvedByMasterId: actor.userId, approvedAt: new Date() },
    });
    if (existing.approvalRequestId) {
      await tx.approvalRequest.update({
        where: { id: existing.approvalRequestId },
        data: { status: "APPROVED", resolvedByUserId: actor.userId, resolvedAt: new Date() },
      });
    }
    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: updated.branchId,
        module: "sales_cancellations",
        action: "SALE_CANCELLATION_APPROVED",
        entityType: "SaleCancellation",
        entityId: updated.id,
      },
    });
    return updated;
  });
}

export async function rejectSaleCancellation(cancellationId: string, reason: string, actor: Actor) {
  assertMasterActor(actor);
  return prisma.$transaction(async (tx) => {
    const existing = await tx.saleCancellation.findUniqueOrThrow({ where: { id: cancellationId } });
    if (!REJECTABLE_CANCELLATION_STATUSES.includes(existing.status)) {
      throw new Error("SALE_CANCELLATION_NOT_REJECTABLE");
    }
    const updated = await tx.saleCancellation.update({
      where: { id: cancellationId },
      data: { status: SaleCancellationStatus.REJECTED },
    });
    if (existing.approvalRequestId) {
      await tx.approvalRequest.update({
        where: { id: existing.approvalRequestId },
        data: { status: "REJECTED", resolvedByUserId: actor.userId, resolvedAt: new Date(), resolutionNotes: reason },
      });
    }
    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: updated.branchId,
        module: "sales_cancellations",
        action: "SALE_CANCELLATION_REJECTED",
        entityType: "SaleCancellation",
        entityId: updated.id,
        metadataJson: { reason },
      },
    });
    return updated;
  });
}

export async function executeSaleCancellation(
  cancellationId: string,
  actor: Actor,
  options?: { cashRefundHandling?: CashRefundHandling | null },
) {
  // Una sola transacción: validación + cancelSaleOrderTx + updateMany atómico + auditoría.
  // Opción A para concurrencia: updateMany con where:status=APPROVED — si retorna
  // count=0, otro request ya ejecutó esta anulación y lanzamos error en lugar de
  // procesar inventario/pagos dos veces.
  return prisma.$transaction(async (tx) => {
    const cancellation = await tx.saleCancellation.findUniqueOrThrow({ where: { id: cancellationId } });
    if (cancellation.status !== SaleCancellationStatus.APPROVED) throw new Error("SALE_CANCELLATION_NOT_APPROVED");

    // El operationalDayId es el día donde se SOLICITÓ la anulación (día de ajuste).
    // El día de la venta original se puede rastrear por la SaleOrder asociada.
    const day = cancellation.operationalDayId
      ? await tx.operationalDay.findUnique({ where: { id: cancellation.operationalDayId } })
      : null;
    if (day?.reviewStatus === "CONFIRMED") throw new Error("OPERATIONAL_DAY_ALREADY_CONFIRMED");

    // Cancelar la orden (inventario + pagos + status=CANCELLED) dentro de la misma tx.
    const cancelResult = await cancelSaleOrderTx(tx, {
      orderId: cancellation.saleOrderId,
      actorUserId: actor.userId,
      reason: `Anulacion aprobada por Master — cancelacion ${cancellationId}`,
      cashRefundHandling: options?.cashRefundHandling ?? null,
    });

    // Transición atómica: evita doble ejecución por doble-click, retry o dos Masters.
    const updateResult = await tx.saleCancellation.updateMany({
      where: { id: cancellationId, status: SaleCancellationStatus.APPROVED },
      data: { status: SaleCancellationStatus.EXECUTED, executedAt: new Date() },
    });
    if (updateResult.count === 0) throw new Error("SALE_CANCELLATION_ALREADY_EXECUTED");

    const updated = await tx.saleCancellation.findUniqueOrThrow({ where: { id: cancellationId } });

    await tx.auditLog.create({
      data: {
        actorUserId: actor.userId,
        branchId: updated.branchId,
        module: "sales_cancellations",
        action: "SALE_CANCELLATION_EXECUTED",
        entityType: "SaleCancellation",
        entityId: updated.id,
        metadataJson: toJsonValue({ cancelSaleOrderResult: cancelResult }),
      },
    });

    return { cancellation: updated, result: cancelResult };
  }, { timeout: 20000 });
}

async function recalculateCustomerCreditScoreTx(tx: Prisma.TransactionClient, customerId: string) {
  const [purchases, returns, creditNotes, manualInvoices] = await Promise.all([
    tx.saleOrder.aggregate({
      where: { customerId, status: { not: SaleOrderStatus.CANCELLED } },
      _sum: { grandTotal: true },
      _count: { _all: true },
    }),
    tx.saleReturn.findMany({
      where: { customerId, status: SaleReturnStatus.EXECUTED },
      include: { items: { select: { refundableAmount: true } } },
    }),
    tx.creditNote.aggregate({
      where: { customerId, status: { not: CreditNoteStatus.VOIDED } },
      _sum: { amount: true },
      _count: { _all: true },
    }),
    tx.saleOrder.count({
      where: { customerId, requiresManualInvoice: true },
    }),
  ]);
  const totalPurchases = d(purchases._sum.grandTotal);
  const totalReturnsAmount = returns.reduce(
    (sum, saleReturn) => saleReturn.items.reduce((itemSum, item) => itemSum.add(item.refundableAmount), sum),
    new Prisma.Decimal(0),
  );
  const totalReturnsCount = returns.length;
  const totalOrders = purchases._count._all;
  const creditNoteAmount = d(creditNotes._sum.amount);
  const returnRate = totalPurchases.gt(0) ? totalReturnsAmount.div(totalPurchases) : new Prisma.Decimal(0);

  let score = 100;
  score -= Math.min(40, totalReturnsCount * 5);
  if (totalPurchases.gt(0)) {
    score -= Math.min(25, Number(totalReturnsAmount.div(totalPurchases).mul(100)));
  }
  if (totalPurchases.gt(0)) {
    score -= Math.min(30, Number(creditNoteAmount.div(totalPurchases).mul(100)));
  }
  if (totalOrders >= 10 && totalReturnsCount === 0) score += 5;
  score = Math.max(0, Math.min(100, Math.round(score)));
  const riskLevel = score < 35
    ? CustomerRiskLevel.BLOCKED
    : score < 55
    ? CustomerRiskLevel.HIGH
    : score < 75
    ? CustomerRiskLevel.MEDIUM
    : CustomerRiskLevel.LOW;

  return tx.customerCreditScore.upsert({
    where: { customerId },
    create: {
      customerId,
      score,
      riskLevel,
      totalPurchases,
      totalReturns: totalReturnsAmount,
      returnRate,
      unpaidBalance: 0,
      latePaymentsCount: 0,
      creditNotesIssued: creditNotes._count._all,
      manualInvoicesCount: manualInvoices,
      lastReviewAt: new Date(),
    },
    update: {
      score,
      riskLevel,
      totalPurchases,
      totalReturns: totalReturnsAmount,
      returnRate,
      unpaidBalance: 0,
      latePaymentsCount: 0,
      creditNotesIssued: creditNotes._count._all,
      manualInvoicesCount: manualInvoices,
      lastReviewAt: new Date(),
    },
  });
}

// Bug 3 (auditoría ventas/pagos/POS): take fijo sin forma de pedir la página
// siguiente. Mismo patrón que clampInventoryMovementPagination en
// inventory/service.ts (page -> skip), manteniendo el take de 100 que ya
// existía como tamaño de página.
export function clampListPage(page?: number) {
  const n = Math.trunc(page ?? 1);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

const LIST_SALE_RETURNS_PAGE_SIZE = 100;
const LIST_SALE_CANCELLATIONS_PAGE_SIZE = 100;

export async function listSaleReturns(params: { branchIds?: string[]; status?: SaleReturnStatus; page?: number }) {
  const where: Prisma.SaleReturnWhereInput = {
    ...(params.branchIds?.length ? { branchId: { in: params.branchIds } } : {}),
    ...(params.status ? { status: params.status } : {}),
  };
  const page = clampListPage(params.page);
  const skip = (page - 1) * LIST_SALE_RETURNS_PAGE_SIZE;

  const [returns, total] = await Promise.all([
    prisma.saleReturn.findMany({
      where,
      include: { items: true, branch: true, customer: true, saleOrder: { select: { id: true, orderNumber: true, grandTotal: true } } },
      orderBy: { createdAt: "desc" },
      skip,
      take: LIST_SALE_RETURNS_PAGE_SIZE,
    }),
    prisma.saleReturn.count({ where }),
  ]);

  return { returns, hasMore: skip + returns.length < total, total, page };
}

export async function getSaleReturn(returnId: string) {
  return prisma.saleReturn.findUniqueOrThrow({
    where: { id: returnId },
    include: { items: true, refunds: true, creditNotes: true, branch: true, customer: true, saleOrder: true },
  });
}

export async function listSaleCancellations(params: { branchIds?: string[]; status?: SaleCancellationStatus; page?: number }) {
  const where: Prisma.SaleCancellationWhereInput = {
    ...(params.branchIds?.length ? { branchId: { in: params.branchIds } } : {}),
    ...(params.status ? { status: params.status } : {}),
  };
  const page = clampListPage(params.page);
  const skip = (page - 1) * LIST_SALE_CANCELLATIONS_PAGE_SIZE;

  const [cancellations, total] = await Promise.all([
    prisma.saleCancellation.findMany({
      where,
      include: { branch: true, saleOrder: { select: { id: true, orderNumber: true, grandTotal: true, status: true } } },
      orderBy: { createdAt: "desc" },
      skip,
      take: LIST_SALE_CANCELLATIONS_PAGE_SIZE,
    }),
    prisma.saleCancellation.count({ where }),
  ]);

  return { cancellations, hasMore: skip + cancellations.length < total, total, page };
}

export async function getSaleCancellation(cancellationId: string) {
  return prisma.saleCancellation.findUniqueOrThrow({
    where: { id: cancellationId },
    include: { branch: true, saleOrder: true, refunds: true },
  });
}
