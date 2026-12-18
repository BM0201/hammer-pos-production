import { addCreditSurcharge, assertCreditTenders, prepareCreditSaleTx, type CreditCustomerInput } from "@/modules/credit/service";
import {
  CashSessionStatus,
  DispatchStatus,
  PaymentMethod,
  PaymentStatus,
  Prisma,
  RoleCode,
  SaleOrderStatus,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { attachAuditToError, writePendingAuditFromError } from "@/modules/audit/service";
import { consumeSharedStockForSaleTx, getSaleStockAvailabilityBatchTx } from "@/modules/inventory/service";
import { PAYMENT_AUDIT_EVENTS } from "@/modules/payments/audit-events";
import { getBranchModuleConfig } from "@/modules/branch-config/service";
import { ensureTransportServiceForOrderTx, resolveTransportCustomerName } from "@/modules/transport/service";
import { refreshOperationalDaySummaryTx } from "@/modules/operations/service";
import { syncCashSessionSnapshotTx, userCanOperateCashSessionTx } from "@/modules/cash-session/service";
import { bumpBankAccountUsageTx, getLatestUsdToNioRate, recordSaleTenderEntriesTx } from "@/modules/treasury/service";
import { resolveUsdTenders } from "@/modules/payments/usd-tender";
import { applyCardPriceTx } from "@/modules/payments/card-price";
import { prepareRetentionTx } from "@/modules/payments/retention";

type PaymentTenderInput = {
  method: PaymentMethod;
  amount: number;
  receivedAmount?: number | null;
  changeAmount?: number | null;
  referenceNumber?: string | null;
  /** Solo TRANSFER — a qué cuenta propia entró (correccion-destino-y-pantalla-cobro.md §2.2). */
  bankAccountId?: string | null;
  /** Solo CASH en dólares: US$ entregados; el servidor recalcula receivedAmount/changeAmount con la tasa vigente. */
  receivedUsdAmount?: number | null;
};

export async function listPendingPaymentOrders(params: { branchId: string; includeAllBranches: boolean }) {
  return prisma.saleOrder.findMany({
    where: {
      status: SaleOrderStatus.PENDING_PAYMENT,
      ...(params.includeAllBranches ? {} : { branchId: params.branchId }),
    },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      subtotal: true,
      grandTotal: true,
      transportAmount: true,
      cuttingAmount: true,
      requiresTransport: true,
      branchId: true,
      createdAt: true,
      lines: {
        select: {
          id: true,
          productId: true,
          quantity: true,
          unitPrice: true,
          discountAmount: true,
          lineSubtotal: true,
          product: { select: { name: true, sku: true } },
        },
      },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
}

function toNumber(decimalLike: Prisma.Decimal | number | string): number {
  if (decimalLike instanceof Prisma.Decimal) return Number(decimalLike.toString());
  return Number(decimalLike);
}

async function validateCashSessionForOrderTx(tx: Prisma.TransactionClient, params: {
  cashSessionId: string;
  branchId: string;
  actorUserId: string;
  saleOrderId: string;
}) {
  const actor = await tx.user.findUnique({
    where: { id: params.actorUserId },
    select: {
      globalRole: true,
      userBranchRoles: {
        where: { branchId: params.branchId, isActive: true },
        select: { id: true },
      },
    },
  });

  const isGlobalAllowed = actor?.globalRole === RoleCode.MASTER
    || actor?.globalRole === RoleCode.SYSTEM_ADMIN
    || actor?.globalRole === RoleCode.OWNER;

  if (!actor || (!isGlobalAllowed && actor.userBranchRoles.length === 0)) {
    throw attachAuditToError(new Error("FORBIDDEN_BRANCH"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: { reason: "FORBIDDEN_BRANCH" },
    });
  }

  await tx.$queryRaw`
    SELECT id
    FROM "CashSession"
    WHERE id = ${params.cashSessionId}
    FOR UPDATE
  `;

  const session = await tx.cashSession.findUnique({
    where: { id: params.cashSessionId },
    include: { physicalCashBox: true, operationalDay: true },
  });

  if (!session) {
    throw attachAuditToError(new Error("INVALID_CASH_SESSION"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: { reason: "INVALID_CASH_SESSION", cashSessionId: params.cashSessionId },
    });
  }

  if (session.status === CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW) {
    throw attachAuditToError(new Error("CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: "PAYMENT_BLOCKED_AUTO_CLOSED_SESSION",
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: {
        reason: "CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW",
        cashSessionId: session.id,
        status: session.status,
      },
    });
  }

  if (session.status !== CashSessionStatus.OPEN || !session.activeSessionKey) {
    throw attachAuditToError(new Error("CASH_SESSION_NOT_OPEN"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: "PAYMENT_BLOCKED_NO_OPEN_CASH_SESSION",
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: {
        reason: "CASH_SESSION_NOT_OPEN",
        cashSessionId: session.id,
        status: session.status,
        hasActiveSessionKey: Boolean(session.activeSessionKey),
      },
    });
  }

  // Defensivo, no una compuerta del día operativo: si la sesión sigue OPEN
  // (ya verificado arriba), su día por construcción debería seguir ACTIVE.
  if (!session.operationalDay || session.operationalDay.lifecycle !== "ACTIVE") {
    throw attachAuditToError(new Error("OPERATIONAL_DAY_NOT_ACTIVE"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: {
        reason: "OPERATIONAL_DAY_NOT_ACTIVE",
        cashSessionId: session.id,
        operationalDayId: session.operationalDayId,
        operationalDayLifecycle: session.operationalDay?.lifecycle ?? null,
      },
    });
  }

  if (!session.physicalCashBox?.isActive) {
    throw attachAuditToError(new Error("CASH_BOX_INACTIVE"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: {
        reason: "CASH_BOX_INACTIVE",
        cashSessionId: session.id,
        physicalCashBoxId: session.physicalCashBoxId,
      },
    });
  }

  if (session.physicalCashBox.branchId !== params.branchId) {
    throw attachAuditToError(new Error("CASH_BOX_BRANCH_MISMATCH"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: {
        reason: "CASH_BOX_BRANCH_MISMATCH",
        cashSessionId: session.id,
        cashBoxBranchId: session.physicalCashBox.branchId,
      },
    });
  }

  const canOperate = await userCanOperateCashSessionTx(tx, {
    cashSessionId: session.id,
    userId: params.actorUserId,
    branchId: params.branchId,
  });
  if (!canOperate) {
    throw attachAuditToError(new Error("CASH_SESSION_OPERATOR_REQUIRED"), {
      actorUserId: params.actorUserId,
      branchId: params.branchId,
      module: "payments",
      action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
      entityType: "SaleOrder",
      entityId: params.saleOrderId,
      metadataJson: { reason: "CASH_SESSION_OPERATOR_REQUIRED", cashSessionId: session.id },
    });
  }

  return session;
}

/** Pura (sin DB) — aislada como export para poder probar los guards (PAYMENT_REFERENCE_REQUIRED, PAYMENT_BANK_ACCOUNT_REQUIRED, etc.) sin transacción. */
export function normalizeTenders(input: {
  amount: number;
  method: PaymentMethod;
  referenceNumber?: string | null;
  tenders?: Array<PaymentTenderInput & { usdRate?: number | null }>;
}) {
  const tenders = input.tenders?.length
    ? input.tenders
    : [{
        method: input.method,
        amount: input.amount,
        referenceNumber: input.referenceNumber ?? null,
      }];

  let total = new Prisma.Decimal(0);
  let hasCash = false;
  for (const tender of tenders) {
    const amount = new Prisma.Decimal(tender.amount);
    if (amount.lte(0)) throw new Error("INVALID_TENDER_AMOUNT");
    total = total.add(amount);
    if (tender.method === PaymentMethod.CASH) {
      hasCash = true;
      const received = new Prisma.Decimal(tender.receivedAmount ?? tender.amount);
      const change = new Prisma.Decimal(tender.changeAmount ?? 0);
      if (received.lt(amount)) throw new Error("INVALID_CASH_RECEIVED_AMOUNT");
      if (!received.sub(amount).eq(change)) throw new Error("INVALID_CASH_CHANGE_AMOUNT");
    }
    if ((tender.method === PaymentMethod.CARD || tender.method === PaymentMethod.TRANSFER) && !tender.referenceNumber) {
      throw new Error("PAYMENT_REFERENCE_REQUIRED");
    }
    if (tender.method === PaymentMethod.TRANSFER && !tender.bankAccountId) {
      throw new Error("PAYMENT_BANK_ACCOUNT_REQUIRED");
    }
  }

  return {
    tenders,
    total,
    method: tenders.length > 1 ? PaymentMethod.MIXED : tenders[0].method,
    referenceNumber: tenders.length === 1 ? tenders[0].referenceNumber ?? input.referenceNumber ?? null : input.referenceNumber ?? null,
    hasCash,
  };
}

export async function postSaleOrderPayment(input: {
  saleOrderId: string;
  cashSessionId: string;
  amount: number;
  method: PaymentMethod;
  actorUserId: string;
  referenceNumber?: string | null;
  tenders?: PaymentTenderInput[];
  /** Solo si va al crédito: el cliente elegido o uno nuevo. */
  credit?: CreditCustomerInput | null;
  /** El cliente retira el material después: la venta queda pendiente de entrega. */
  pickupLater?: boolean;
  /** Factura con retención: % que retiene el cliente (sube cada producto). */
  retentionPercent?: number | null;
}) {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id
        FROM "SaleOrder"
        WHERE id = ${input.saleOrderId}
        FOR UPDATE
      `;

      const order = await tx.saleOrder.findUniqueOrThrow({
        where: { id: input.saleOrderId },
        include: { lines: true, payments: true },
      });

      if (order.status !== SaleOrderStatus.PENDING_PAYMENT) {
        throw attachAuditToError(new Error("PAYMENT_INVALID_STATUS"), {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: { reason: "PAYMENT_INVALID_STATUS", currentStatus: order.status },
        });
      }

      const existingPayment = order.payments.find((payment) => payment.status === PaymentStatus.POSTED);
      if (existingPayment) {
        throw attachAuditToError(new Error("PAYMENT_ALREADY_POSTED"), {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: { reason: "PAYMENT_ALREADY_POSTED", paymentId: existingPayment.id },
        });
      }

      // Factura con retención: sube los productos y el total antes de validar el monto.
      const retention = await prepareRetentionTx(tx, { saleOrderId: order.id, percent: input.retentionPercent, creditCustomerId: input.credit?.customerId, tenders: input.tenders ?? [] });
      const orderTotal = retention ? retention.grandTotal : new Prisma.Decimal(order.grandTotal);
      const usdRate = input.tenders?.some((t) => t.receivedUsdAmount != null) ? await getLatestUsdToNioRate() : null;
      const tenderSummary = normalizeTenders({ ...input, tenders: input.tenders && resolveUsdTenders(input.tenders, usdRate) });
      const requestedAmount = tenderSummary.total;
      if (!requestedAmount.eq(orderTotal)) {
        throw attachAuditToError(new Error("INVALID_PAYMENT_AMOUNT"), {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: {
            reason: "INVALID_PAYMENT_AMOUNT",
            orderTotal: orderTotal.toString(),
            requestedAmount: requestedAmount.toString(),
          },
        });
      }

      // Con tarjeta el cliente pierde el 6% de descuento de contado: la línea de tarjeta y la orden suben por esa diferencia.
      const cardPrice = await applyCardPriceTx(tx, { saleOrderId: order.id, tenders: tenderSummary.tenders, retentionPercent: input.retentionPercent, grandTotal: requestedAmount });
      let chargedAmount = cardPrice.grandTotal.add(cardPrice.extra);
      let chargedTenders = cardPrice.tenders;
      // Al crédito: el cliente paga además su recargo % (perfil de crédito).
      let creditSurcharge = new Prisma.Decimal(0);
      if (assertCreditTenders(tenderSummary.tenders)) {
        creditSurcharge = (await prepareCreditSaleTx(tx, { saleOrderId: order.id, amount: Number(chargedAmount.sub(retention?.retentionAmount ?? 0)), credit: input.credit, surchargeApplied: retention?.creditSurcharge })).surcharge;
        chargedAmount = chargedAmount.add(creditSurcharge);
        chargedTenders = addCreditSurcharge(chargedTenders, creditSurcharge);
      }

      const session = await validateCashSessionForOrderTx(tx, {
        cashSessionId: input.cashSessionId,
        branchId: order.branchId,
        actorUserId: input.actorUserId,
        saleOrderId: order.id,
      });

      const uniqueProductIds = [...new Set(order.lines.map((line) => line.productId))].sort();

      // Lock y disponibilidad por lote, mismo orden determinista que submitDirectSale (evita deadlocks cruzados).
      if (uniqueProductIds.length > 0) {
        await tx.$queryRaw`
          SELECT id
          FROM "InventoryBalance"
          WHERE "branchId" = ${order.branchId}
            AND "productId" = ANY(ARRAY[${Prisma.join(uniqueProductIds)}])
          ORDER BY "productId"
          FOR UPDATE
        `;
      }

      const availabilityByProductId = await getSaleStockAvailabilityBatchTx(tx, {
        branchId: order.branchId,
        lines: order.lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
      });
      for (const line of order.lines) {
        const availability = availabilityByProductId.get(line.productId)!;
        if (!availability.ok) {
          throw attachAuditToError(new Error(availability.reason ?? "INSUFFICIENT_STOCK_AT_PAYMENT"), {
            actorUserId: input.actorUserId,
            branchId: order.branchId,
            module: "payments",
            action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
            entityType: "SaleOrder",
            entityId: order.id,
            metadataJson: {
              reason: availability.reason ?? "INSUFFICIENT_STOCK_AT_PAYMENT",
              productId: line.productId,
              inventoryProductId: availability.inventoryProductId,
              stockMode: availability.stockMode,
              requested: availability.requestedQuantity.toString(),
              requiredBaseQty: availability.requestedBaseQuantity.toString(),
              availableSaleQty: availability.availableSaleQuantity.toString(),
              availableBaseQty: availability.availableBaseQuantity.toString(),
              details: Object.fromEntries(
                Object.entries(availability.details).map(([key, value]) => [
                  key,
                  value instanceof Prisma.Decimal ? value.toString() : value ?? null,
                ]),
              ),
            },
          });
        }
      }

      const inventoryDeductions: string[] = [];
      try {
        for (const line of order.lines) {
          const movementResult = await consumeSharedStockForSaleTx(tx, {
            branchId: order.branchId,
            productId: line.productId,
            quantity: toNumber(line.quantity),
            userId: input.actorUserId,
            saleOrderId: order.id,
            referenceType: "SALE_PAYMENT",
            referenceId: order.id,
            notes: `Sale payment deduction for order ${order.orderNumber}`,
          });

          inventoryDeductions.push(...movementResult.movements.map((movement) => movement.id));
        }
      } catch (error) {
        throw attachAuditToError(error instanceof Error ? error : new Error("UNKNOWN_ERROR"), {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.PAYMENT_INVENTORY_DEDUCTION_FAILED,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: {
            reason: error instanceof Error ? error.message : "UNKNOWN_ERROR",
          },
        });
      }

      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.PAYMENT_INVENTORY_DEDUCTION_SUCCESS,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: { movementIds: inventoryDeductions },
        },
      });

      const now = new Date();

      // El cobro es del día en que entra el dinero: el de la caja que lo recibe
      // (igual que paidAt y el esperado de esa caja). Una venta de ayer cobrada
      // hoy es efectivo de HOY; con el día de la orden, el desglose por método
      // de cada día quedaba corrido. PaymentTender lo propaga para los reportes.
      const paymentOperationalDayId = session.operationalDayId ?? order.operationalDayId ?? null;

      let payment: Awaited<ReturnType<typeof tx.payment.create>>;
      try {
        payment = await tx.payment.create({
          data: {
            saleOrderId: order.id,
            cashSessionId: session.id,
            operationalDayId: paymentOperationalDayId,
            receivedByUserId: input.actorUserId,
            method: tenderSummary.method,
            status: PaymentStatus.POSTED,
            amount: chargedAmount,
            referenceNumber: tenderSummary.referenceNumber,
            paidAt: now,
            postedAt: now,
            createdAt: now,
          },
        });
        await tx.paymentTender.createMany({
          data: chargedTenders.map((tender) => ({
            paymentId: payment.id,
            operationalDayId: paymentOperationalDayId,
            method: tender.method,
            amount: new Prisma.Decimal(tender.amount),
            receivedAmount: tender.receivedAmount === null || tender.receivedAmount === undefined ? null : new Prisma.Decimal(tender.receivedAmount),
            changeAmount: tender.changeAmount === null || tender.changeAmount === undefined ? null : new Prisma.Decimal(tender.changeAmount),
            referenceNumber: tender.referenceNumber ?? null,
            bankAccountId: tender.method === PaymentMethod.TRANSFER ? tender.bankAccountId ?? null : null,
            receivedUsdAmount: "receivedUsdAmount" in tender && tender.receivedUsdAmount != null ? new Prisma.Decimal(tender.receivedUsdAmount) : null,
            usdRate: "usdRate" in tender && tender.usdRate != null ? new Prisma.Decimal(tender.usdRate) : null,
          })),
        });
        await bumpBankAccountUsageTx(tx, tenderSummary.tenders.filter((t) => t.method === PaymentMethod.TRANSFER).map((t) => t.bankAccountId));
        const createdTenders = await tx.paymentTender.findMany({ where: { paymentId: payment.id }, select: { id: true, method: true, amount: true, bankAccountId: true } });
        await recordSaleTenderEntriesTx(tx, { tenders: createdTenders, occurredAt: now, createdByUserId: input.actorUserId });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError
          && error.code === "P2002"
        ) {
          throw attachAuditToError(new Error("PAYMENT_ALREADY_POSTED"), {
            actorUserId: input.actorUserId,
            branchId: order.branchId,
            module: "payments",
            action: PAYMENT_AUDIT_EVENTS.PAYMENT_DENIED,
            entityType: "SaleOrder",
            entityId: order.id,
            metadataJson: { reason: "PAYMENT_ALREADY_POSTED", source: "DB_CONSTRAINT" },
          });
        }
        throw error;
      }

      const branchConfig = await getBranchModuleConfig(order.branchId);
      const waitsDispatch = branchConfig.enableDispatch || Boolean(input.pickupLater);
      const nextStatus = waitsDispatch
        ? SaleOrderStatus.DISPATCH_PENDING
        : SaleOrderStatus.DISPATCHED;

      const updatedOrder = await tx.saleOrder.update({
        where: { id: order.id },
        data: { status: nextStatus, ...(!chargedAmount.eq(requestedAmount) ? { cardPriceAmount: cardPrice.extra, creditSurchargeAmount: creditSurcharge, grandTotal: chargedAmount } : {}) },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.ORDER_STATUS_CHANGED,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: {
            previousStatus: order.status,
            currentStatus: updatedOrder.status,
          },
        },
      });

      if (!waitsDispatch) {
        await tx.dispatchTicket.create({
          data: {
            saleOrderId: order.id,
            branchId: order.branchId,
            operationalDayId: paymentOperationalDayId,
            status: DispatchStatus.DISPATCHED,
            preparedByUserId: input.actorUserId,
            dispatchedByUserId: input.actorUserId,
            dispatchedAt: now,
            notes: "Despacho automatico - modulo desactivado",
          },
        });
      }

      // Auto-create transport if requiresTransport=true
      if (order.requiresTransport && Number(order.transportAmount) > 0) {
        const orderWithCustomer = await tx.saleOrder.findUniqueOrThrow({
          where: { id: order.id },
          include: { customer: { select: { displayName: true, legalName: true } } },
        });
        await ensureTransportServiceForOrderTx(tx, {
          saleOrderId: order.id,
          branchId: order.branchId,
          createdByUserId: input.actorUserId,
          customerName: resolveTransportCustomerName(orderWithCustomer.customer),
          price: Number(order.transportAmount),
          reference: order.orderNumber,
          notes: "Transporte creado automaticamente al registrar pago",
          delivered: !waitsDispatch,
        });
      }

      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "payments",
          action: PAYMENT_AUDIT_EVENTS.PAYMENT_POSTED,
          entityType: "Payment",
          entityId: payment.id,
          metadataJson: {
            orderId: order.id,
            orderStatus: updatedOrder.status,
            lifecycleTransition: waitsDispatch
              ? "PENDING_PAYMENT_TO_DISPATCH_PENDING"
              : "PENDING_PAYMENT_TO_DISPATCHED_AUTO",
            amount: requestedAmount.toString(),
            method: tenderSummary.method,
            tenders: tenderSummary.tenders,
            cashSessionId: session.id,
            autoDispatched: !waitsDispatch,
          },
        },
      });

      await syncCashSessionSnapshotTx(tx, session.id);
      await refreshOperationalDaySummaryTx(tx, session.operationalDayId);

      return { payment, order: updatedOrder, inventoryMovementIds: inventoryDeductions };
    });
  } catch (error) {
    await writePendingAuditFromError(error);
    if (
      error instanceof Prisma.PrismaClientKnownRequestError
      && error.code === "P2002"
    ) {
      throw new Error("PAYMENT_ALREADY_POSTED");
    }
    throw error;
  }
}
