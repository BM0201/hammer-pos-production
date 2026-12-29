import { BrainDecisionCategory, BrainDecisionSeverity, CashMovementType, CashSessionOperatorRole, CashSessionStatus, PaymentMethod, PaymentStatus, Prisma, RoleCode, SaleOrderStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { CASH_SESSION_AUDIT_EVENTS } from "@/modules/cash-session/audit-events";
import { resolveOperationalDayForOperationTx, refreshOperationalDaySummaryTx, getOperationalWindowForNow, businessDateFromNow } from "@/modules/operations/service";
import { resolveAutoCloseReview } from "@/modules/cash-session/review-policy";
import { cashCloseDifference, cashMovementsNetTotal, computeExpectedCash } from "@/modules/cash-session/expected-cash";
import { createAutoDefaultedDeclarationTx } from "@/modules/treasury/service";
import { raiseCashDiscrepancy } from "@/modules/treasury/discrepancy-signals";
import { makeDecisionFingerprint } from "@/modules/brain/scoring";
import { can, CAPABILITIES } from "@/modules/rbac/policies";
import { getBranchModuleConfig } from "@/modules/branch-config/service";

function toDecimal(value: number): Prisma.Decimal {
  return new Prisma.Decimal(value);
}

export async function calculateExpectedCashForSessionTx(
  tx: Prisma.TransactionClient,
  cashSessionId: string,
  openingAmount: Prisma.Decimal | number | string,
) {
  const cashTenderAggregate = await tx.paymentTender.aggregate({
    where: {
      method: PaymentMethod.CASH,
      payment: { cashSessionId, status: PaymentStatus.POSTED },
    },
    _sum: { amount: true },
  });

  const changeAggregate = await tx.paymentTender.aggregate({
    where: {
      method: PaymentMethod.CASH,
      payment: { cashSessionId, status: PaymentStatus.POSTED },
    },
    _sum: { changeAmount: true },
  });

  // Cobros en dólares: su receivedAmount (C$) no está en la gaveta en córdobas,
  // está en US$ — ver excepción en expected-cash.ts.
  const usdAggregate = await tx.paymentTender.aggregate({
    where: {
      method: PaymentMethod.CASH,
      receivedUsdAmount: { not: null },
      payment: { cashSessionId, status: PaymentStatus.POSTED },
    },
    _sum: { receivedAmount: true, receivedUsdAmount: true },
  });

  const cashMovements = await tx.cashMovement.findMany({
    where: { cashSessionId },
    select: { type: true, amount: true },
  });

  const opening = Number(openingAmount);
  const postedCashPayments = new Prisma.Decimal(cashTenderAggregate._sum.amount ?? 0)
    .sub(usdAggregate._sum.receivedAmount ?? 0)
    .toNumber();
  const expectedUsd = Number(usdAggregate._sum.receivedUsdAmount ?? 0);
  const cashChange = Number(changeAggregate._sum.changeAmount ?? 0);
  const movementNet = cashMovementsNetTotal(
    cashMovements.map((movement) => ({ type: movement.type, amount: Number(movement.amount) })),
  );
  // FIX doble resta del vuelto: `tender.amount` ya es el monto aplicado (el
  // vuelto sale del excedente recibido, no de la gaveta neta) — ver invariante
  // en expected-cash.ts. `cashChange` queda solo como métrica de auditoría y
  // por eso tampoco cuenta como retiro en `refundsOrWithdrawals`.
  const refundsOrWithdrawals = Math.abs(Math.min(0, movementNet));
  const expectedCash = computeExpectedCash({
    openingAmount: opening,
    postedCashPayments,
    cashMovementsNet: movementNet,
  });

  return {
    openingAmount: opening,
    postedCashPayments,
    refundsOrWithdrawals,
    cashMovementsNet: movementNet,
    cashChange,
    expectedCash,
    expectedUsd,
  };
}

export async function syncCashSessionSnapshotTx(
  tx: Prisma.TransactionClient,
  cashSessionId: string,
) {
  const session = await tx.cashSession.findUniqueOrThrow({
    where: { id: cashSessionId },
    select: {
      id: true,
      status: true,
      openingAmount: true,
      countedCashAmount: true,
      countedUsdAmount: true,
      countedUsdRate: true,
      operationalDayId: true,
    },
  });
  const snapshot = await calculateExpectedCashForSessionTx(tx, session.id, session.openingAmount);
  const countedCash = session.countedCashAmount == null ? null : Number(session.countedCashAmount);
  const countedUsd = session.countedUsdAmount == null ? 0 : Number(session.countedUsdAmount);
  // Dólares contados sin tasa al cerrar (no había tasa en Tesorería): se valoran con la vigente al recalcular.
  const missingRate = session.countedUsdRate == null && (countedUsd > 0 || snapshot.expectedUsd > 0);
  const usdRate = missingRate ? await latestUsdRate(tx) : session.countedUsdRate;
  await tx.cashSession.update({
    where: { id: session.id },
    data: {
      expectedCashAmount: toDecimal(snapshot.expectedCash),
      ...(countedCash !== null && session.status !== CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW
        ? {
            differenceAmount: toDecimal(cashCloseDifference({
              countedCash,
              expectedCash: snapshot.expectedCash,
              countedUsd,
              expectedUsd: snapshot.expectedUsd,
              usdRate: usdRate == null ? null : Number(usdRate),
            })),
            ...(missingRate && usdRate != null && countedUsd > 0 ? { countedUsdRate: usdRate } : {}),
          }
        : {}),
    },
  });
  if (session.operationalDayId) await refreshOperationalDaySummaryTx(tx, session.operationalDayId);
  return snapshot;
}

export async function getActiveCashSession(params: { branchId: string; physicalCashBoxId?: string | null }) {
  return prisma.cashSession.findFirst({
    where: {
      status: { in: [CashSessionStatus.OPEN, CashSessionStatus.RECONCILING] },
      physicalCashBox: {
        branchId: params.branchId,
        ...(params.physicalCashBoxId ? { id: params.physicalCashBoxId } : {}),
      },
    },
    include: {
      physicalCashBox: true,
      openedBy: { select: { id: true, username: true, fullName: true } },
    },
    orderBy: { openedAt: "desc" },
  });
}

export async function openCashSession(input: {
  branchId: string;
  physicalCashBoxId: string;
  openingAmount: number;
  notes?: string | null;
  actorUserId: string;
}) {
  try {
    const opened = await prisma.$transaction(async (tx) => {
      const cashBox = await tx.physicalCashBox.findUnique({
        where: { id: input.physicalCashBoxId },
      });

      if (!cashBox) throw new Error("CASH_SESSION_CASH_BOX_INVALID");
      // PASO 4 (prompt-vigilancia-tesoreria-generalizacion.md) — no pasa por
      // raiseCashDiscrepancy: rechaza la apertura (throw, la sesión nunca
      // se crea), no describe un hecho ya ocurrido — un error de
      // configuración/selección que se corrige en el momento, no algo para
      // revisar después.
      if (cashBox.branchId !== input.branchId) throw new Error("CASH_BOX_BRANCH_MISMATCH");
      if (!cashBox.isActive) throw new Error("CASH_BOX_INACTIVE");

      // Block any active or unresolved session on the same physical box before
      // touching the operational day. This avoids silently auto-opening a day
      // when the real problem is an old box pending Master review.
      const todayBusinessDate = businessDateFromNow();
      const blockingSession = await tx.cashSession.findFirst({
        where: {
          physicalCashBoxId: input.physicalCashBoxId,
          status: { in: [CashSessionStatus.OPEN, CashSessionStatus.RECONCILING, CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW] },
        },
        select: {
          id: true,
          status: true,
          openedAt: true,
          operationalDayId: true,
          physicalCashBoxId: true,
          physicalCashBox: { select: { branchId: true } },
          operationalDay: { select: { businessDate: true } },
        },
        orderBy: { openedAt: "asc" },
      });
      if (blockingSession) {
        const isStale = !blockingSession.operationalDay?.businessDate
          || blockingSession.operationalDay.businessDate.getTime() !== todayBusinessDate.getTime();
        const metadata = {
          cashSessionId: blockingSession.id,
          branchId: blockingSession.physicalCashBox.branchId,
          cashBoxId: blockingSession.physicalCashBoxId,
          openedAt: blockingSession.openedAt,
          status: blockingSession.status,
          operationalDayId: blockingSession.operationalDayId,
        };
        const reason = blockingSession.status === CashSessionStatus.OPEN
          ? "CASH_SESSION_ALREADY_OPEN"
          : blockingSession.status === CashSessionStatus.RECONCILING
            ? (isStale ? "STALE_CASH_SESSION_RECONCILING" : "CASH_SESSION_RECONCILING")
            : (isStale ? "STALE_CASH_SESSION_PENDING_REVIEW" : "CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW");
        const err = Object.assign(new Error(reason), { metadata });
        throw err;
      }

      const { dayId: operationalDayId } = await resolveOperationalDayForOperationTx(tx, input.branchId, input.actorUserId);

      // Rely on the unique constraint on activeSessionKey for OPEN sessions.
      // P2002 is caught below and re-thrown as CASH_SESSION_ALREADY_OPEN.
      const session = await tx.cashSession.create({
        data: {
          physicalCashBoxId: input.physicalCashBoxId,
          operationalDayId,
          openedByUserId: input.actorUserId,
          status: CashSessionStatus.OPEN,
          openedAt: new Date(),
          openingAmount: toDecimal(input.openingAmount),
          notes: input.notes ?? null,
          activeSessionKey: `OPEN:${input.physicalCashBoxId}`,
        },
        include: { physicalCashBox: true },
      });

      await tx.cashSessionOperator.create({
        data: {
          cashSessionId: session.id,
          userId: input.actorUserId,
          operatorRole: CashSessionOperatorRole.OWNER_OPERATOR,
          assignedByUserId: input.actorUserId,
        },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          branchId: input.branchId,
          module: "cash_session",
          action: CASH_SESSION_AUDIT_EVENTS.OPENED,
          entityType: "CashSession",
          entityId: session.id,
          metadataJson: {
            physicalCashBoxId: session.physicalCashBoxId,
            operationalDayId,
            openingAmount: input.openingAmount,
          },
        },
      });
      await refreshOperationalDaySummaryTx(tx, operationalDayId);

      return session;
    });

    // La quincena pagada con la caja cerrada sale aparte, ya con la caja abierta:
    // dentro de la apertura pasaba los 5 s de la transacción y no dejaba abrir (Masaya, 16-dic).
    // Si falla, queda pendiente y se aplica en la próxima apertura o al pagar otra.
    try {
      const { tryApplyPayrollCashOutNow } = await import("@/modules/payroll/payroll-cash-sync");
      await tryApplyPayrollCashOutNow(input.branchId, input.actorUserId);
    } catch (error) {
      console.error("[cash-session] la quincena pendiente no se aplicó al abrir", error);
    }
    return opened;
  } catch (error) {
    // FIX: Catch Prisma unique constraint violation (P2002) on activeSessionKey
    // and re-throw as a domain-specific error instead of uncontrolled 500
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new Error("CASH_SESSION_ALREADY_OPEN");
    }
    throw error;
  }
}

export async function userCanOperateCashSessionTx(tx: Prisma.TransactionClient, input: {
  cashSessionId: string;
  userId: string;
  branchId: string;
  /** Registrar una venta (no mover ni cerrar la caja): donde no hay fila de Cobros también vale quien solo vende. */
  sale?: boolean;
}) {
  const actor = await tx.user.findUnique({
    where: { id: input.userId },
    select: { globalRole: true, isActive: true },
  });
  if (!actor?.isActive) return false;
  if (actor.globalRole === RoleCode.MASTER || actor.globalRole === RoleCode.OWNER || actor.globalRole === RoleCode.SYSTEM_ADMIN) return true;

  const operator = await tx.cashSessionOperator.findFirst({
    where: {
      cashSessionId: input.cashSessionId,
      userId: input.userId,
      isActive: true,
      revokedAt: null,
    },
  });
  if (operator) return true;

  // Una sola gaveta por sucursal: quien tiene rol de caja ahí trabaja sobre la caja abierta aunque la
  // haya abierto un compañero. Antes solo valía quien la abrió y no hay pantalla para sumar operadores.
  const [roles, disabled] = await Promise.all([
    tx.userBranchRole.findMany({ where: { userId: input.userId, branchId: input.branchId, isActive: true }, select: { roleCode: true } }),
    tx.branchRoleConfig.findMany({ where: { branchId: input.branchId, enabled: false }, select: { role: true } }),
  ]);
  const enabled = roles.filter((r) => !disabled.some((d) => d.role === r.roleCode));
  if (enabled.some((r) => can(r.roleCode, CAPABILITIES.CASH_SESSION_OPERATE))) return true;
  return Boolean(input.sale)
    && enabled.some((r) => can(r.roleCode, CAPABILITIES.POS_SEND_TO_CASHIER))
    && (await getBranchModuleConfig(input.branchId)).paymentWorkflowMode === "DIRECT_ONLY";
}

export async function assignCashSessionOperator(input: {
  cashSessionId: string;
  userId: string;
  operatorRole: CashSessionOperatorRole;
  assignedByUserId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true },
    });
    if (session.status !== CashSessionStatus.OPEN) throw new Error("CASH_SESSION_NOT_OPEN");

    const operator = await tx.cashSessionOperator.upsert({
      where: { cashSessionId_userId: { cashSessionId: input.cashSessionId, userId: input.userId } },
      update: {
        operatorRole: input.operatorRole,
        assignedByUserId: input.assignedByUserId,
        assignedAt: new Date(),
        revokedAt: null,
        isActive: true,
      },
      create: {
        cashSessionId: input.cashSessionId,
        userId: input.userId,
        operatorRole: input.operatorRole,
        assignedByUserId: input.assignedByUserId,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: input.assignedByUserId,
        branchId: session.physicalCashBox.branchId,
        module: "cash_session",
        action: "CASH_SESSION_OPERATOR_ASSIGNED",
        entityType: "CashSessionOperator",
        entityId: operator.id,
        metadataJson: {
          cashSessionId: input.cashSessionId,
          userId: input.userId,
          operatorRole: input.operatorRole,
        },
      },
    });

    return operator;
  });
}

export async function revokeCashSessionOperator(input: {
  cashSessionId: string;
  userId: string;
  actorUserId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true },
    });
    const operator = await tx.cashSessionOperator.update({
      where: { cashSessionId_userId: { cashSessionId: input.cashSessionId, userId: input.userId } },
      data: { isActive: false, revokedAt: new Date() },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: session.physicalCashBox.branchId,
        module: "cash_session",
        action: "CASH_SESSION_OPERATOR_REVOKED",
        entityType: "CashSessionOperator",
        entityId: operator.id,
        metadataJson: { cashSessionId: input.cashSessionId, userId: input.userId },
      },
    });
    return operator;
  });
}

export async function listCashMovements(cashSessionId: string) {
  return prisma.cashMovement.findMany({
    where: { cashSessionId },
    orderBy: { createdAt: "desc" },
    include: {
      createdBy: { select: { id: true, fullName: true, username: true } },
      // prompt-caja-gastos-pos-cobro.md Commit 2 — "Movimientos de esta
      // sesión" necesita categoría › concepto y si tiene recibo, no solo
      // `reason` suelto.
      operatingExpense: {
        select: { category: true, conceptId: true, concept: { select: { name: true } }, receiptNumber: true, receiptPhotoUrl: true },
      },
      cashPurchase: { select: { kind: true, supplierName: true, receiptPhotoUrl: true, linkedIntakeId: true } },
    },
    take: 50,
  });
}

export async function createCashMovement(input: {
  cashSessionId: string;
  type: CashMovementType;
  amount: number;
  reason: string;
  notes?: string | null;
  actorUserId: string;
  approvedByUserId?: string | null;
}) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true },
    });
    if (session.status !== CashSessionStatus.OPEN) throw new Error("CASH_SESSION_NOT_OPEN");
    if (!(await userCanOperateCashSessionTx(tx, {
      cashSessionId: input.cashSessionId,
      userId: input.actorUserId,
      branchId: session.physicalCashBox.branchId,
    }))) {
      throw new Error("CASH_SESSION_OPERATOR_REQUIRED");
    }

    const movement = await tx.cashMovement.create({
      data: {
        cashSessionId: input.cashSessionId,
        type: input.type,
        amount: toDecimal(input.amount),
        reason: input.reason,
        notes: input.notes ?? null,
        createdByUserId: input.actorUserId,
        approvedByUserId: input.approvedByUserId ?? null,
      },
    });
    await syncCashSessionSnapshotTx(tx, session.id);
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: session.physicalCashBox.branchId,
        module: "cash_session",
        action: "CASH_MOVEMENT_CREATED",
        entityType: "CashMovement",
        entityId: movement.id,
        metadataJson: {
          cashSessionId: input.cashSessionId,
          type: input.type,
          amount: input.amount,
          reason: input.reason,
        },
      },
    });
    return movement;
  });
}

export async function requestCloseCashSession(input: {
  cashSessionId: string;
  notes?: string | null;
  actorUserId: string;
}) {
  return prisma.$transaction(async (tx) => {
    // Lock the row first — prevents two concurrent close-requests from both reading
    // OPEN, both passing the status guard, and both writing RECONCILING + audit log.
    // Mirrors the pattern already used in closeCashSession and reviewAutoClosedCashSession.
    await tx.$queryRaw`
      SELECT id FROM "CashSession"
      WHERE id = ${input.cashSessionId}
      FOR UPDATE
    `;

    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true },
    });

    if (session.status !== CashSessionStatus.OPEN) {
      throw new Error("CASH_SESSION_NOT_OPEN");
    }

    // Only block on PENDING_PAYMENT within the current operational window.
    // Orders from previous days with status PENDING_PAYMENT must not block
    // today's close — those belong to a past operational day.
    const { start, end } = getOperationalWindowForNow();
    const unresolvedOrderList = await tx.saleOrder.findMany({
      where: {
        branchId: session.physicalCashBox.branchId,
        status: SaleOrderStatus.PENDING_PAYMENT,
        createdAt: { gte: start, lt: end },
      },
      select: {
        id: true,
        orderNumber: true,
        grandTotal: true,
        createdAt: true,
        customer: { select: { displayName: true } },
      },
      take: 10,
      orderBy: { createdAt: "asc" },
    });

    if (unresolvedOrderList.length > 0) {
      const err = Object.assign(new Error("STALE_PENDING_PAYMENT_ORDERS"), {
        pendingOrders: unresolvedOrderList,
      });
      throw err;
    }

    const updated = await tx.cashSession.update({
      where: { id: session.id },
      data: {
        status: CashSessionStatus.RECONCILING,
        notes: input.notes ?? session.notes,
        activeSessionKey: null,
      },
    });
    await refreshOperationalDaySummaryTx(tx, session.operationalDayId);

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: session.physicalCashBox.branchId,
        module: "cash_session",
        action: CASH_SESSION_AUDIT_EVENTS.CLOSE_REQUESTED,
        entityType: "CashSession",
        entityId: session.id,
        metadataJson: {
          reason: "RECONCILIATION_REQUESTED",
          notes: input.notes ?? null,
        },
      },
    });

    return updated;
  });
}

/**
 * PASO 3 (prompt-vigilancia-tesoreria-generalizacion.md) — pura, sin DB:
 * el armado del CashDiscrepancySignal aislado de closeCashSession (que no
 * se toca más allá de esta llamada — sigue siendo la MISMA transacción,
 * mismo control de flujo, ningún gate nuevo) para poder probarlo sin base
 * de datos, mismo principio que evaluateBranchCostAgainstReference/
 * escalateForTopMover (pricing-detector.ts) en el mismo ciclo.
 */
export function buildCloseDiscrepancySignal(input: {
  physicalCashBoxCode: string;
  physicalCashBoxId: string;
  branchId: string;
  cashSessionId: string;
  expectedCash: number;
  countedCash: number;
  difference: number;
  threshold: number;
}): Parameters<typeof raiseCashDiscrepancy>[1] {
  return {
    category: BrainDecisionCategory.CASH,
    severity: BrainDecisionSeverity.INFO,
    title: `Descuadre al cerrar caja: ${input.physicalCashBoxCode}`,
    description: `Al cerrar la caja ${input.physicalCashBoxCode}, el conteo (C$${input.countedCash.toFixed(2)}) no coincidió con lo esperado (C$${input.expectedCash.toFixed(2)}) — diferencia de C$${input.difference.toFixed(2)}. El conteo real ocurre al depositar; esto es solo informativo.`,
    recommendation: "Sin acción requerida ahora — se reconciliará al confirmar el depósito. Revisar solo si el patrón se repite seguido en la misma caja.",
    branchId: input.branchId,
    impactAmount: Math.abs(input.difference),
    proposedActionType: "CASH_SESSION_CLOSE_DISCREPANCY",
    evidenceJson: {
      cashSessionId: input.cashSessionId,
      physicalCashBoxId: input.physicalCashBoxId,
      expectedCash: input.expectedCash,
      countedCash: input.countedCash,
      difference: input.difference,
      threshold: input.threshold,
    },
    sourceJson: {
      module: "cash_session",
      detector: "closeCashSession",
      referenceType: "CashSession",
      referenceId: input.cashSessionId,
    },
    fingerprintParts: ["cash-session", "close-discrepancy", input.cashSessionId],
  };
}

/** Dólares contados con la tasa vigente de Tesorería (la misma del "equivale a" en pantalla); nada si no se contaron. */
async function latestUsdRate(tx: Prisma.TransactionClient) {
  const rate = await tx.exchangeRate.findFirst({ where: { fromCurrency: "USD", toCurrency: "NIO" }, orderBy: { effectiveAt: "desc" }, select: { rate: true } });
  return rate?.rate ?? null;
}

async function usdCountData(tx: Prisma.TransactionClient, usd: number | null | undefined) {
  if (!usd || usd <= 0) return {};
  return { countedUsdAmount: toDecimal(usd), countedUsdRate: await latestUsdRate(tx) };
}

export async function closeCashSession(input: {
  cashSessionId: string;
  closingAmount: number;
  countedUsdAmount?: number | null;
  notes?: string | null;
  cashFundAmount?: number | null;
  cashFundNote?: string | null;
  actorUserId: string;
  allowedThreshold?: number;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id
      FROM "CashSession"
      WHERE id = ${input.cashSessionId}
      FOR UPDATE
    `;

    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true },
    });

    if (session.status !== CashSessionStatus.RECONCILING) {
      throw new Error("CASH_SESSION_NOT_RECONCILING");
    }

    const { start: closeStart, end: closeEnd } = getOperationalWindowForNow();
    const pendingOrderList = await tx.saleOrder.findMany({
      where: {
        branchId: session.physicalCashBox.branchId,
        status: SaleOrderStatus.PENDING_PAYMENT,
        createdAt: { gte: closeStart, lt: closeEnd },
      },
      select: {
        id: true,
        orderNumber: true,
        grandTotal: true,
        createdAt: true,
        customer: { select: { displayName: true } },
      },
      take: 10,
      orderBy: { createdAt: "asc" },
    });

    if (pendingOrderList.length > 0) {
      const err = Object.assign(new Error("STALE_PENDING_PAYMENT_ORDERS"), {
        pendingOrders: pendingOrderList,
      });
      throw err;
    }

    const { openingAmount, postedCashPayments, refundsOrWithdrawals, cashChange, expectedCash, expectedUsd } =
      await calculateExpectedCashForSessionTx(tx, session.id, session.openingAmount);
    const countedCash = Number(input.closingAmount);
    const usdData = await usdCountData(tx, input.countedUsdAmount);
    const usdRate = usdData.countedUsdRate ?? (expectedUsd > 0 ? await latestUsdRate(tx) : null);
    const difference = cashCloseDifference({
      countedCash,
      expectedCash,
      countedUsd: input.countedUsdAmount,
      expectedUsd,
      usdRate: usdRate == null ? null : Number(usdRate),
    });
    const threshold = input.allowedThreshold ?? 0;

    if (Math.abs(difference) > threshold) {
      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          branchId: session.physicalCashBox.branchId,
          module: "cash_session",
          action: CASH_SESSION_AUDIT_EVENTS.DISCREPANCY_DETECTED,
          entityType: "CashSession",
          entityId: session.id,
          metadataJson: {
            expectedCash,
            countedCash,
            difference,
            threshold,
            manualClose: true,
          },
        },
      });

      // PASO 3 (prompt-vigilancia-tesoreria-generalizacion.md) — informativo
      // A PROPÓSITO, no bloquea nada: ya se decidió que el conteo real
      // ocurre al depositar, no al cerrar (por eso no hay gate de
      // aprobación acá y no se agrega uno — closeCashSession sigue
      // aprobando/cerrando exactamente igual que antes). Antes esta señal
      // solo quedaba en el AuditLog de arriba, sin aparecer en el Centro de
      // Decisiones. severity INFO (el piso real de BrainDecisionSeverity,
      // no un sustituto de LOW) — visible, sin exigir que nadie actúe con
      // urgencia.
      //
      // Enlace con un eventual REVIEW_BANK_DEPOSIT_SHORTFALL del mismo
      // efectivo: deliberadamente NO se enlazan. Miden cosas distintas en
      // momentos distintos — el conteo de gaveta al cerrar vs. lo que
      // efectivamente llega al banco al depositar — y la primera puede
      // resolverse sola antes de la segunda (un mal conteo corregido antes
      // de depositar). Enlazarlas por branchId + ventana de tiempo sería
      // una heurística con falsos positivos (varias sesiones cierran y
      // depositan el mismo día en la misma sucursal) para una señal que ya
      // es "sin urgencia" — la correlación humana ya la da el propio Centro
      // de Decisiones (mismo branchId, mismas fechas, visibles una al lado
      // de la otra).
      await raiseCashDiscrepancy(tx, buildCloseDiscrepancySignal({
        physicalCashBoxCode: session.physicalCashBox.code,
        physicalCashBoxId: session.physicalCashBoxId,
        branchId: session.physicalCashBox.branchId,
        cashSessionId: session.id,
        expectedCash,
        countedCash,
        difference,
        threshold,
      }));
    }

    const updated = await tx.cashSession.update({
      where: { id: session.id },
      data: {
        status: CashSessionStatus.CLOSED,
        closedByUserId: input.actorUserId,
        closedAt: new Date(),
        closingAmount: toDecimal(input.closingAmount),
        expectedCashAmount: toDecimal(expectedCash),
        countedCashAmount: toDecimal(countedCash),
        differenceAmount: toDecimal(difference),
        ...usdData,
        expectedUsdAmount: expectedUsd > 0 ? toDecimal(expectedUsd) : null,
        requiresReview: false,
        notes: input.notes ?? session.notes,
      },
    });
    await refreshOperationalDaySummaryTx(tx, session.operationalDayId);

    // Cierre en un paso: el sencillo se queda en la gaveta y el resto queda guardado en la
    // sucursal, sin preguntar. Si alguien se llevó dinero, se corrige después (declareCashDestinationTx).
    await createAutoDefaultedDeclarationTx(tx, {
      cashSessionId: session.id,
      branchId: session.physicalCashBox.branchId,
      countedCashAmount: countedCash,
      actorUserId: input.actorUserId,
      cashFundAmount: input.cashFundAmount,
      notes: input.cashFundNote,
    });

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: session.physicalCashBox.branchId,
        module: "cash_session",
        action: CASH_SESSION_AUDIT_EVENTS.CLOSED,
        entityType: "CashSession",
        entityId: session.id,
        metadataJson: {
          openingAmount,
          postedCashPayments,
          refundsOrWithdrawals,
          // Métrica de auditoría: el vuelto entregado NO se resta del esperado
          // (tender.amount ya es el monto aplicado) y refundsOrWithdrawals ya
          // no lo incluye como retiro. Ver expected-cash.ts.
          cashChange,
          expectedCashFormula: "opening + postedCashPayments + cashMovementsNet",
          expectedCash,
          countedCash,
          difference,
          threshold,
          notes: input.notes ?? null,
        },
      },
    });

    return {
      ...updated,
      expectedCash,
      countedCash,
      difference,
      threshold,
      expectedUsd,
      countedUsd: Number(input.countedUsdAmount ?? 0),
    };
  });
}

export async function reviewAutoClosedCashSession(input: {
  cashSessionId: string;
  countedCashAmount?: number;
  countedUsdAmount?: number | null;
  note?: string | null;
  cashFundAmount?: number | null;
  cashFundNote?: string | null;
  actorUserId: string;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id
      FROM "CashSession"
      WHERE id = ${input.cashSessionId}
      FOR UPDATE
    `;

    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true },
    });

    if (session.status !== CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW || !session.requiresReview) {
      throw new Error("CASH_SESSION_NOT_PENDING_AUTO_REVIEW");
    }

    const expectedCash = session.expectedCashAmount != null
      ? Number(session.expectedCashAmount)
      : (await calculateExpectedCashForSessionTx(tx, session.id, session.openingAmount)).expectedCash;
    const expectedUsd = Number(session.expectedUsdAmount ?? 0);
    const usdRate = expectedUsd > 0 || (input.countedUsdAmount ?? 0) > 0 ? await latestUsdRate(tx) : null;
    const now = new Date();
    const review = resolveAutoCloseReview({
      expectedCash,
      countedCashAmount: input.countedCashAmount,
      note: input.note,
      expectedUsd,
      countedUsdAmount: input.countedUsdAmount,
      usdRate: usdRate == null ? null : Number(usdRate),
    });
    const { countedCash, countedUsd, difference, note } = review;

    const updated = await tx.cashSession.update({
      where: { id: session.id },
      data: {
        status: review.status,
        closedAt: session.closedAt ?? session.autoClosedAt ?? now,
        closingAmount: toDecimal(countedCash),
        countedCashAmount: toDecimal(countedCash),
        expectedCashAmount: toDecimal(expectedCash),
        differenceAmount: toDecimal(difference),
        countedUsdAmount: countedUsd > 0 ? toDecimal(countedUsd) : null,
        countedUsdRate: countedUsd > 0 && usdRate != null ? usdRate : null,
        requiresReview: false,
        reviewedAt: now,
        reviewedByUserId: input.actorUserId,
        reviewNote: note,
      },
    });
    await refreshOperationalDaySummaryTx(tx, session.operationalDayId);

    // prompt-pantallas-recorrido-dinero.md §3, "El cierre automático": la
    // sesión recién obtuvo un countedCashAmount real por primera vez (al
    // auto-cerrarse nadie contó nada). Si todavía no hay declaración de
    // destino para esta caja, se crea una auto-defaulted con todo en
    // Retener — la verdad física — reemplazable después por la real.
    await createAutoDefaultedDeclarationTx(tx, {
      cashSessionId: session.id,
      branchId: session.physicalCashBox.branchId,
      countedCashAmount: countedCash,
      actorUserId: input.actorUserId,
      cashFundAmount: input.cashFundAmount,
      notes: input.cashFundNote,
    });

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: session.physicalCashBox.branchId,
        module: "cash_session",
        action: CASH_SESSION_AUDIT_EVENTS.AUTO_CLOSE_REVIEWED,
        entityType: "CashSession",
        entityId: session.id,
        metadataJson: {
          expectedCash,
          countedCash,
          expectedUsd,
          countedUsd,
          difference,
          note,
          autoClosedAt: session.autoClosedAt,
        },
      },
    });

    const relatedDecision = await tx.brainDecision.findUnique({
      // La misma huella con la que el cierre automático crea el aviso; con otra, el aviso quedaba abierto.
      where: { fingerprint: makeDecisionFingerprint(["cash", "auto-closed-pending-review", session.id]) },
      select: { id: true, status: true },
    });
    if (relatedDecision && relatedDecision.status !== "EXECUTED" && relatedDecision.status !== "DISMISSED") {
      await tx.brainDecision.update({
        where: { id: relatedDecision.id },
        data: {
          status: "EXECUTED",
          resolvedAt: now,
          resolvedByUserId: input.actorUserId,
          actionResultJson: {
            reviewed: true,
            cashSessionId: session.id,
            expectedCash,
            countedCash,
            difference,
            reviewedAt: now.toISOString(),
            note,
          },
        },
      });
      await tx.brainDecisionActionLog.create({
        data: {
          decisionId: relatedDecision.id,
          actorUserId: input.actorUserId,
          action: "REVIEW_COMPLETED",
          note,
          metadataJson: {
            cashSessionId: session.id,
            expectedCash,
            countedCash,
            difference,
          },
        },
      });
    }

    return {
      ...updated,
      expectedCash,
      countedCash,
      difference,
    };
  });
}

export async function logCashSessionDenied(input: {
  actorUserId?: string;
  branchId?: string;
  entityId: string;
  reason: string;
  metadata?: Record<string, unknown>;
}) {
  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: input.branchId,
    module: "cash_session",
    action: CASH_SESSION_AUDIT_EVENTS.DENIED,
    entityType: "CashSession",
    entityId: input.entityId,
    metadataJson: {
      reason: input.reason,
      ...(input.metadata ?? {}),
    },
  });
}

/**
 * Al fijar una tasa USD→NIO en Tesorería: las cajas cerradas que contaron
 * dólares sin tasa (no había ninguna) se recalculan, así esos dólares entran
 * en la diferencia. Solo días aún sin confirmar: un día firmado no cambia.
 */
export async function applyUsdRateToUnratedSessions() {
  const sessions = await prisma.cashSession.findMany({
    where: {
      countedUsdAmount: { gt: 0 },
      countedUsdRate: null,
      countedCashAmount: { not: null },
      status: { not: CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW },
      OR: [{ operationalDayId: null }, { operationalDay: { reviewStatus: { not: "CONFIRMED" } } }],
    },
    select: { id: true },
  });
  for (const s of sessions) await prisma.$transaction((tx) => syncCashSessionSnapshotTx(tx, s.id));
  return sessions.length;
}
