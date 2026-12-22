import { CashMovementType, PaymentMethod, PaymentStatus, Prisma, SaleOrderStatus } from "@prisma/client";
import { raiseOrderLinePricesTx } from "@/modules/sales/line-surcharge";
import { prisma } from "@/lib/prisma";
import type { SessionPayload } from "@/types/auth";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { isMaster } from "@/modules/rbac/guards";
import { approvalService, assertNoSelfApproval } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { getActiveCashSession, syncCashSessionSnapshotTx, userCanOperateCashSessionTx } from "@/modules/cash-session/service";
import { createTreasuryEntryTx, listBankAccountsForCashier } from "@/modules/treasury/service";
import { markOrderDispatched } from "@/modules/dispatch/service";
import { logAuditEvent } from "@/modules/audit/service";

/**
 * Ventas al crédito y facturas pendientes de entrega (2026-12-09, Managua).
 *
 * - Al crédito: el material sale ya; la venta cuenta el día que se factura
 *   (tender CREDIT, nunca entra al esperado de la caja). La deuda NUNCA se
 *   guarda: tender CREDIT menos la suma de CustomerCreditCollection.
 * - Límite por cliente (CustomerCreditProfile UNIVERSAL). Si la venta lo
 *   pasa, se bloquea y la sucursal pide a Master subirlo (CREDIT_LIMIT).
 * - El abono entra a la caja abierta (CASH_IN) o al banco (transferencia), y
 *   no cuenta como venta nueva.
 * - "Retira después": la venta queda DISPATCH_PENDING hasta marcar entregado.
 */
export const CREDIT_LIMIT_REFERENCE = "CREDIT_LIMIT";
const DEFAULT_TERMS_DAYS = 30;

type Db = Prisma.TransactionClient | typeof prisma;

export type CreditCustomerInput = { customerId: string };
type NewCustomerInput = { name: string; taxId?: string | null; phone?: string | null; termsDays?: number | null };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Lo que el cliente debe hoy: crédito de sus ventas vivas menos lo abonado. */
export async function customerOutstandingTx(db: Db, customerId: string): Promise<number> {
  const [credit, collected] = await Promise.all([
    db.paymentTender.aggregate({
      where: {
        method: PaymentMethod.CREDIT,
        payment: { status: PaymentStatus.POSTED, saleOrder: { customerId, status: { not: SaleOrderStatus.CANCELLED } } },
      },
      _sum: { amount: true },
    }),
    db.customerCreditCollection.aggregate({
      where: { customerId, saleOrder: { status: { not: SaleOrderStatus.CANCELLED } } },
      _sum: { amount: true },
    }),
  ]);
  return round2(Number(credit._sum.amount ?? 0) - Number(collected._sum.amount ?? 0));
}

/** Saldo de una venta al crédito (0 si no fue al crédito). */
export async function orderCreditBalanceTx(db: Db, saleOrderId: string): Promise<number> {
  const [credit, collected] = await Promise.all([
    db.paymentTender.aggregate({
      where: { method: PaymentMethod.CREDIT, payment: { status: PaymentStatus.POSTED, saleOrderId } },
      _sum: { amount: true },
    }),
    db.customerCreditCollection.aggregate({ where: { saleOrderId }, _sum: { amount: true } }),
  ]);
  return round2(Number(credit._sum.amount ?? 0) - Number(collected._sum.amount ?? 0));
}

/** Decisión pura del límite (probada sin base de datos). */
export function creditLimitCheck(input: { limit: number; outstanding: number; amount: number }) {
  const available = round2(input.limit - input.outstanding);
  return { ok: input.amount <= available + 0.005, available: Math.max(0, available), neededLimit: round2(input.outstanding + input.amount) };
}

async function creditProfileTx(db: Db, customerId: string) {
  return db.customerCreditProfile.findFirst({ where: { customerId, scope: "UNIVERSAL", isActive: true }, orderBy: { createdAt: "asc" } });
}

async function createCustomerTx(db: Db, input: { name: string; taxId?: string | null; phone?: string | null; termsDays?: number | null; creditLimit?: number }) {
  const name = input.name.trim();
  if (name.length < 2) throw new Error("VALIDATION_ERROR: Escribe el nombre del cliente.");
  const taxId = input.taxId?.trim() || null;
  if (taxId) {
    const existing = await db.customer.findFirst({ where: { taxId: { equals: taxId, mode: "insensitive" } }, select: { displayName: true } });
    if (existing) throw new Error(`VALIDATION_ERROR: Ya existe un cliente con esa cédula/RUC: ${existing.displayName}. Búscalo en la lista.`);
  }
  const customer = await db.customer.create({
    data: {
      code: `CLI-${Date.now().toString(36).toUpperCase()}`,
      legalName: name,
      displayName: name,
      taxId,
      phone: input.phone?.trim() || null,
    },
  });
  await db.customerCreditProfile.create({
    data: {
      customerId: customer.id,
      scope: "UNIVERSAL",
      creditLimit: new Prisma.Decimal(input.creditLimit ?? 0),
      paymentTermsDays: input.termsDays && input.termsDays > 0 ? Math.round(input.termsDays) : DEFAULT_TERMS_DAYS,
      isActive: true,
    },
  });
  return customer;
}

/**
 * Dentro del cobro: resuelve el cliente (o lo crea), valida el límite y deja
 * la orden ligada a él. Lanza CREDIT_LIMIT_EXCEEDED con lo disponible.
 */
/** El recargo % de crédito del cliente (0 si no tiene). */
export async function creditSurchargePercentTx(db: Db, customerId: string) {
  return Number((await creditProfileTx(db, customerId))?.surchargePercent ?? 0);
}

/**
 * surchargeApplied: la factura con retención ya subió los productos con el
 * recargo de crédito (retention.ts); aquí solo se anota, no se sube otra vez.
 */
export async function prepareCreditSaleTx(tx: Prisma.TransactionClient, input: { saleOrderId: string; amount: number; credit: CreditCustomerInput | null | undefined; surchargeApplied?: Prisma.Decimal }) {
  if (!input.credit?.customerId) throw new Error("VALIDATION_ERROR: Para vender al crédito elige el cliente.");
  const customer = await tx.customer.findFirst({ where: { id: input.credit.customerId, isActive: true } });
  if (!customer) throw new Error("VALIDATION_ERROR: El cliente no existe o está inactivo.");

  // Candado por cliente: dos ventas a la vez no pasan juntas el límite.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`customer-credit:${customer.id}`}))`;
  const profile = await creditProfileTx(tx, customer.id);
  const outstanding = await customerOutstandingTx(tx, customer.id);
  // El recargo % del cliente sube el precio de cada producto y cuenta contra su límite.
  const surchargePercent = Number(profile?.surchargePercent ?? 0);
  const surcharge = surchargePercent > 0 && !input.surchargeApplied ? (await raiseOrderLinePricesTx(tx, input.saleOrderId, surchargePercent)).increase : new Prisma.Decimal(0);
  const recorded = input.surchargeApplied ?? surcharge;
  if (recorded.gt(0)) await tx.saleOrder.update({ where: { id: input.saleOrderId }, data: { creditSurchargeAmount: recorded } });
  const check = creditLimitCheck({ limit: Number(profile?.creditLimit ?? 0), outstanding, amount: round2(input.amount + surcharge.toNumber()) });
  if (!check.ok) {
    throw new Error(
      `CREDIT_LIMIT_EXCEEDED: ${customer.displayName} tiene disponible C$${check.available.toFixed(2)} de crédito. Pide a Master que suba el límite.`,
    );
  }
  await tx.saleOrder.update({ where: { id: input.saleOrderId }, data: { customerId: customer.id } });
  return { customer, surcharge, surchargePercent };
}

/** Sube la línea CREDIT por el recargo del cliente (al crédito va sola). Pura. */
export function addCreditSurcharge<T extends { method: PaymentMethod; amount: number }>(tenders: readonly T[], surcharge: Prisma.Decimal): T[] {
  if (!surcharge.gt(0)) return [...tenders];
  return tenders.map((t) => (t.method === PaymentMethod.CREDIT ? { ...t, amount: new Prisma.Decimal(t.amount).add(surcharge).toNumber() } : t));
}

/** Una venta solo puede ir al crédito completa (sin mezclar con otros métodos); la retención sí puede ir al lado. */
export function assertCreditTenders(tenders: ReadonlyArray<{ method: PaymentMethod }>) {
  const credits = tenders.filter((t) => t.method === PaymentMethod.CREDIT).length;
  const hasCredit = credits > 0;
  const others = tenders.filter((t) => t.method !== PaymentMethod.CREDIT && t.method !== PaymentMethod.RETENTION).length;
  if (hasCredit && (credits > 1 || others > 0)) throw new Error("VALIDATION_ERROR: Al crédito va la factura completa, sin mezclar con otro pago.");
  return hasCredit;
}

// ─── Clientes ────────────────────────────────────────────────────────────

export async function searchCreditCustomers(q: string) {
  const term = q.trim();
  const customers = await prisma.customer.findMany({
    where: {
      isActive: true,
      ...(term ? { OR: [{ displayName: { contains: term, mode: "insensitive" } }, { taxId: { contains: term, mode: "insensitive" } }, { phone: { contains: term } }] } : {}),
    },
    orderBy: { displayName: "asc" },
    take: 20,
    include: { creditProfiles: { where: { scope: "UNIVERSAL", isActive: true }, take: 1 } },
  });
  return Promise.all(customers.map(async (c) => {
    const outstanding = await customerOutstandingTx(prisma, c.id);
    const limit = Number(c.creditProfiles[0]?.creditLimit ?? 0);
    return {
      id: c.id, name: c.displayName, taxId: c.taxId, phone: c.phone,
      limit, outstanding, available: Math.max(0, round2(limit - outstanding)),
      termsDays: c.creditProfiles[0]?.paymentTermsDays ?? DEFAULT_TERMS_DAYS,
      surchargePercent: Number(c.creditProfiles[0]?.surchargePercent ?? 0),
    };
  }));
}

/** Master: crea un cliente con su límite y plazo, o cambia los de uno existente. */
export async function upsertCreditCustomer(
  input: { customerId?: string; name: string; taxId?: string | null; phone?: string | null; creditLimit: number; termsDays: number; surchargePercent?: number },
  session: SessionPayload,
) {
  if (!isMaster(session)) throw new Error("FORBIDDEN: Solo Master define el crédito de los clientes.");
  if (!(input.creditLimit >= 0)) throw new Error("VALIDATION_ERROR: El límite no puede ser negativo.");
  const surchargePercent = input.surchargePercent ?? 0;
  if (!(surchargePercent >= 0 && surchargePercent <= 50)) throw new Error("VALIDATION_ERROR: El recargo va de 0% a 50%.");
  const result = await prisma.$transaction(async (tx) => {
    if (!input.customerId) {
      const created = await createCustomerTx(tx, input);
      if (surchargePercent > 0) await tx.customerCreditProfile.updateMany({ where: { customerId: created.id, scope: "UNIVERSAL" }, data: { surchargePercent: new Prisma.Decimal(surchargePercent) } });
      return created;
    }
    const customer = await tx.customer.update({
      where: { id: input.customerId },
      data: { displayName: input.name.trim(), legalName: input.name.trim(), taxId: input.taxId?.trim() || null, phone: input.phone?.trim() || null },
    });
    const profile = await creditProfileTx(tx, customer.id);
    const data = { creditLimit: new Prisma.Decimal(input.creditLimit), paymentTermsDays: Math.max(1, Math.round(input.termsDays)), surchargePercent: new Prisma.Decimal(surchargePercent) };
    if (profile) await tx.customerCreditProfile.update({ where: { id: profile.id }, data });
    else await tx.customerCreditProfile.create({ data: { customerId: customer.id, scope: "UNIVERSAL", isActive: true, ...data } });
    return customer;
  });
  await logAuditEvent({
    actorUserId: session.userId, module: "credit", action: "CUSTOMER_CREDIT_SET", entityType: "Customer", entityId: result.id,
    metadataJson: { creditLimit: input.creditLimit, termsDays: input.termsDays, surchargePercent },
  });
  return { customerId: result.id };
}

// ─── Pedir a Master subir el límite ──────────────────────────────────────

/** Cliente existente que no le alcanza, o cliente nuevo (se registra con límite 0 y queda esperando a Master). */
export async function requestCreditLimit(
  input: { branchId: string; amount: number; customerId?: string | null; newCustomer?: NewCustomerInput | null },
  session: SessionPayload,
) {
  if (!canInBranch(session, input.branchId, CAPABILITIES.CASH_MOVEMENT_CREATE)) throw new Error("FORBIDDEN_BRANCH");
  if (!(input.amount > 0)) throw new Error("VALIDATION_ERROR: Falta el monto de la venta.");
  const customer = input.customerId
    ? await prisma.customer.findUniqueOrThrow({ where: { id: input.customerId } })
    : input.newCustomer
      ? await prisma.$transaction((tx) => createCustomerTx(tx, input.newCustomer!))
      : null;
  if (!customer) throw new Error("VALIDATION_ERROR: Elige o registra el cliente.");
  const profile = await creditProfileTx(prisma, customer.id);
  const outstanding = await customerOutstandingTx(prisma, customer.id);
  const currentLimit = Number(profile?.creditLimit ?? 0);
  const check = creditLimitCheck({ limit: currentLimit, outstanding, amount: input.amount });
  return approvalService.createRequest({
    type: APPROVAL_REQUEST_TYPES.CREDIT_EXCEPTION,
    branchId: input.branchId,
    referenceType: CREDIT_LIMIT_REFERENCE,
    referenceId: customer.id,
    reason: `Subir crédito: ${customer.displayName}`,
    payloadJson: { customerId: customer.id, customerName: customer.displayName, currentLimit, outstanding, amount: input.amount, requestedLimit: check.neededLimit },
    requestedByUserId: session.userId,
  }).then((r) => ({ ...r, customerId: customer.id }));
}

/** Al aprobar: el límite sube a lo pedido (nunca baja). */
export async function executeApprovedCreditLimit(input: { payloadJson: unknown; requestedByUserId: string; actorUserId: string }) {
  assertNoSelfApproval(input.requestedByUserId, input.actorUserId);
  const payload = input.payloadJson as { customerId?: string; requestedLimit?: number } | null;
  if (!payload?.customerId || !(Number(payload.requestedLimit) > 0)) throw new Error("CREDIT_LIMIT_PAYLOAD_MISSING");
  await prisma.$transaction(async (tx) => {
    const profile = await creditProfileTx(tx, payload.customerId!);
    const requested = new Prisma.Decimal(payload.requestedLimit!);
    if (!profile) {
      await tx.customerCreditProfile.create({ data: { customerId: payload.customerId!, scope: "UNIVERSAL", isActive: true, creditLimit: requested, paymentTermsDays: DEFAULT_TERMS_DAYS } });
    } else if (requested.gt(profile.creditLimit)) {
      await tx.customerCreditProfile.update({ where: { id: profile.id }, data: { creditLimit: requested } });
    }
  });
}

// ─── Listas ──────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;

/** Facturas al crédito con saldo (o todas si includePaid), con días desde la entrega y vencimiento. */
export async function listCreditInvoices(params: { branchId?: string | null; includePaid?: boolean; now?: Date }) {
  const now = params.now ?? new Date();
  const orders = await prisma.saleOrder.findMany({
    where: {
      ...(params.branchId ? { branchId: params.branchId } : {}),
      status: { not: SaleOrderStatus.CANCELLED },
      customerId: { not: null },
      payments: { some: { status: PaymentStatus.POSTED, tenders: { some: { method: PaymentMethod.CREDIT } } } },
    },
    orderBy: { createdAt: "asc" },
    take: 500,
    select: {
      id: true, orderNumber: true, branchId: true, status: true, cashHandedAmount: true,
      branch: { select: { code: true, name: true } },
      customer: { select: { id: true, displayName: true, phone: true, taxId: true, creditProfiles: { where: { scope: "UNIVERSAL", isActive: true }, take: 1, select: { paymentTermsDays: true } } } },
      payments: { where: { status: PaymentStatus.POSTED }, select: { paidAt: true, tenders: { where: { method: PaymentMethod.CREDIT }, select: { amount: true } } } },
      creditCollections: { orderBy: { createdAt: "asc" }, select: { id: true, amount: true, method: true, createdAt: true } },
      lines: { select: { quantity: true, cashHandedQuantity: true, lineSubtotal: true, brand: true, product: { select: { name: true, unit: true } } } },
    },
  });
  const rows = orders.map((o) => {
    const credit = round2(o.payments.flatMap((p) => p.tenders).reduce((s, t) => s + Number(t.amount), 0));
    const collected = round2(o.creditCollections.reduce((s, c) => s + Number(c.amount), 0));
    const soldAt = o.payments[0]?.paidAt ?? now;
    const termsDays = o.customer?.creditProfiles[0]?.paymentTermsDays ?? DEFAULT_TERMS_DAYS;
    const dueAt = new Date(soldAt.getTime() + termsDays * DAY_MS);
    const daysSinceSale = Math.max(0, Math.floor((now.getTime() - soldAt.getTime()) / DAY_MS));
    return {
      saleOrderId: o.id, orderNumber: o.orderNumber, branchId: o.branchId, branchCode: o.branch.code, branchName: o.branch.name,
      pendingPickup: o.status === SaleOrderStatus.DISPATCH_PENDING,
      /** Se le dio este efectivo en vez de parte del producto (0 = venta normal); qué parte, en lines[].cashQuantity. */
      cashHanded: Number(o.cashHandedAmount),
      customerId: o.customer!.id, customerName: o.customer!.displayName, customerPhone: o.customer!.phone,
      credit, collected, balance: round2(credit - collected),
      soldAt: soldAt.toISOString(), dueAt: dueAt.toISOString(), termsDays, daysSinceSale,
      overdue: credit - collected > 0.005 && now > dueAt,
      collections: o.creditCollections.map((c) => ({ id: c.id, amount: Number(c.amount), method: c.method, createdAt: c.createdAt.toISOString() })),
      lines: o.lines.map((l) => ({ name: l.product.name, unit: l.product.unit, brand: l.brand, quantity: Number(l.quantity), cashQuantity: Number(l.cashHandedQuantity), amount: Number(l.lineSubtotal) })),
    };
  });
  return params.includePaid ? rows : rows.filter((r) => r.balance > 0.005);
}

/** Nota del despacho al marcar "Entregado": así se distinguen de las ventas que salieron en el momento. */
const PICKUP_DELIVERED_NOTE = "Cliente retiró la factura pendiente de entrega";

/** Lo que el cliente ya retiró en los últimos `days` días: cuándo y quién lo entregó. */
export async function listDeliveredPickups(params: { branchId: string; days?: number; now?: Date }) {
  const since = new Date((params.now ?? new Date()).getTime() - (params.days ?? 7) * 86_400_000);
  const tickets = await prisma.dispatchTicket.findMany({
    where: { branchId: params.branchId, notes: PICKUP_DELIVERED_NOTE, dispatchedAt: { gte: since } },
    orderBy: { dispatchedAt: "desc" },
    take: 100,
    select: {
      dispatchedAt: true,
      processedBy: { select: { fullName: true } },
      saleOrder: { select: { id: true, orderNumber: true, grandTotal: true, customer: { select: { displayName: true } }, lines: { select: { quantity: true, product: { select: { name: true } } } } } },
    },
  });
  return tickets.map((t) => ({
    saleOrderId: t.saleOrder.id, orderNumber: t.saleOrder.orderNumber, total: Number(t.saleOrder.grandTotal),
    customerName: t.saleOrder.customer?.displayName ?? null, deliveredAt: t.dispatchedAt?.toISOString() ?? null, deliveredBy: t.processedBy?.fullName ?? null,
    lines: t.saleOrder.lines.map((l) => ({ name: l.product.name, quantity: Number(l.quantity) })),
  }));
}

/** Facturas pagadas (o al crédito) que el cliente retira después. */
export async function listPendingPickups(params: { branchId?: string | null }) {
  const orders = await prisma.saleOrder.findMany({
    where: { ...(params.branchId ? { branchId: params.branchId } : {}), status: SaleOrderStatus.DISPATCH_PENDING },
    orderBy: { createdAt: "asc" },
    take: 300,
    select: {
      id: true, orderNumber: true, grandTotal: true, notes: true,
      branch: { select: { code: true } },
      customer: { select: { displayName: true, phone: true } },
      payments: { where: { status: PaymentStatus.POSTED }, select: { paidAt: true, method: true }, take: 1 },
      lines: { select: { quantity: true, product: { select: { name: true, unit: true } } } },
    },
  });
  return orders.map((o) => ({
    saleOrderId: o.id, orderNumber: o.orderNumber, branchCode: o.branch.code, total: Number(o.grandTotal), notes: o.notes,
    customerName: o.customer?.displayName ?? null, customerPhone: o.customer?.phone ?? null,
    paidAt: o.payments[0]?.paidAt?.toISOString() ?? null, method: o.payments[0]?.method ?? null,
    lines: o.lines.map((l) => ({ name: l.product.name, unit: l.product.unit, quantity: Number(l.quantity) })),
  }));
}

export async function markPickupDelivered(input: { saleOrderId: string }, session: SessionPayload) {
  const order = await prisma.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId }, select: { branchId: true } });
  if (!canInBranch(session, order.branchId, CAPABILITIES.CASH_MOVEMENT_CREATE)) throw new Error("FORBIDDEN_BRANCH");
  return markOrderDispatched({ orderId: input.saleOrderId, actorUserId: session.userId, notes: PICKUP_DELIVERED_NOTE });
}

// ─── Abonos ──────────────────────────────────────────────────────────────

export async function collectCredit(
  input: { saleOrderId: string; amount: number; method: "CASH" | "TRANSFER"; bankAccountId?: string | null; reference?: string | null },
  session: SessionPayload,
) {
  if (!(input.amount > 0)) throw new Error("VALIDATION_ERROR: Escribe cuánto pagó.");
  const head = await prisma.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId }, select: { branchId: true } });
  if (!canInBranch(session, head.branchId, CAPABILITIES.CASH_MOVEMENT_CREATE)) throw new Error("FORBIDDEN_BRANCH");
  const cashSession = input.method === "CASH" ? await getActiveCashSession({ branchId: head.branchId }) : null;
  if (input.method === "CASH" && !cashSession) throw new Error("VALIDATION_ERROR: Abre la caja para recibir el pago en efectivo.");
  if (input.method === "TRANSFER") {
    if (!input.bankAccountId || !input.reference?.trim()) throw new Error("VALIDATION_ERROR: Elige la cuenta y escribe la referencia de la transferencia.");
    const accounts = await listBankAccountsForCashier(head.branchId);
    if (!accounts.some((a) => a.id === input.bankAccountId)) throw new Error("VALIDATION_ERROR: Esa cuenta no recibe pagos en esta sucursal.");
  }

  const collection = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "SaleOrder" WHERE id = ${input.saleOrderId} FOR UPDATE`;
    const order = await tx.saleOrder.findUniqueOrThrow({
      where: { id: input.saleOrderId },
      select: { id: true, orderNumber: true, branchId: true, status: true, customerId: true, customer: { select: { displayName: true } } },
    });
    if (order.status === SaleOrderStatus.CANCELLED || !order.customerId) throw new Error("VALIDATION_ERROR: Esa factura no tiene crédito pendiente.");
    const balance = await orderCreditBalanceTx(tx, order.id);
    if (input.amount > balance + 0.005) throw new Error(`VALIDATION_ERROR: El saldo de esa factura es C$${balance.toFixed(2)}.`);

    const label = `Cobro de crédito ${order.orderNumber} · ${order.customer?.displayName ?? ""}`.slice(0, 200);
    let cashMovementId: string | null = null;
    if (cashSession) {
      if (!(await userCanOperateCashSessionTx(tx, { cashSessionId: cashSession.id, userId: session.userId, branchId: order.branchId }))) {
        throw new Error("CASH_SESSION_OPERATOR_REQUIRED");
      }
      const movement = await tx.cashMovement.create({
        data: { cashSessionId: cashSession.id, type: CashMovementType.CASH_IN, amount: new Prisma.Decimal(input.amount), reason: label, createdByUserId: session.userId },
      });
      cashMovementId = movement.id;
      await syncCashSessionSnapshotTx(tx, cashSession.id);
    } else {
      await createTreasuryEntryTx(tx, {
        accountId: input.bankAccountId!, direction: "IN", amount: input.amount, entryType: "SALE_TRANSFER",
        counterpartyType: "CUSTOMER", counterpartyName: order.customer?.displayName ?? null,
        reference: input.reference?.trim() ?? null, notes: label, createdByUserId: session.userId,
      });
    }
    return tx.customerCreditCollection.create({
      data: {
        saleOrderId: order.id, customerId: order.customerId, branchId: order.branchId, amount: new Prisma.Decimal(input.amount),
        method: input.method, cashMovementId, bankAccountId: input.method === "TRANSFER" ? input.bankAccountId! : null,
        reference: input.reference?.trim() || null, createdByUserId: session.userId,
      },
    });
  });
  await logAuditEvent({
    actorUserId: session.userId, branchId: head.branchId, module: "credit", action: "CREDIT_COLLECTED",
    entityType: "SaleOrder", entityId: input.saleOrderId, metadataJson: { amount: input.amount, method: input.method, collectionId: collection.id },
  });
  return { collectionId: collection.id };
}
