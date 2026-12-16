import { CashMovementType, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { SessionPayload } from "@/types/auth";
import { approvalService, resolveRequestTx } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { createCashPurchase } from "@/modules/finance/cash-purchase-service";
import { createMultiBranchIntake } from "@/modules/inventory/multi-branch-intake-service";
import { getActiveCashSession, syncCashSessionSnapshotTx } from "@/modules/cash-session/service";
import { getAccumulatedRetainedTx } from "@/modules/treasury/cash-monitor";
import { logAuditEvent } from "@/modules/audit/service";

/**
 * Compra de material suelto (arena, piedrín…) pagada con caja, con carga al
 * inventario confirmada por Master — mismo patrón que el préstamo.
 * Decisión del dueño (2026-12-09): el dinero sale de la gaveta AL REGISTRAR
 * (el cajero le paga al camión en ese momento, así la caja cuadra); Master
 * solo confirma que el material entre al inventario. Si la sucursal eligió
 * mal el material, Master lo cambia antes de confirmar; si rechaza, el
 * dinero vuelve (rejectMaterialPurchase) para que la sucursal la meta bien.
 * Solo productos de la categoría "Arena" (los materiales sueltos).
 *
 * De dónde sale el dinero (2026-12-09): de la caja abierta (PURCHASE_OUT, la
 * gaveta cuadra) o del efectivo guardado sin depositar (ajuste negativo del
 * retenido: baja lo que la sucursal debe depositar). Nunca de los dos.
 */
export const MATERIAL_PURCHASE_REFERENCE = "MATERIAL_PURCHASE";
export const MATERIAL_CATEGORY_NAME = "Arena";

export type MaterialPaidFrom = "CASH_BOX" | "RETAINED";

export type MaterialPurchasePayload = {
  paidFrom: MaterialPaidFrom;
  /** Solo si salió de la caja. */
  cashPurchaseId: string | null;
  /** Solo si salió del efectivo guardado sin depositar. */
  retainedAdjustmentId: string | null;
  productId: string;
  productName: string;
  unit: string;
  quantity: number;
  amount: number;
  unitCost: number;
  supplierName: string | null;
};

export type RequestMaterialPurchaseInput = {
  branchId: string;
  productId: string;
  quantity: number;
  amount: number;
  supplierName?: string | null;
  paidFrom?: MaterialPaidFrom;
};

/** Costo por unidad que entra al inventario: lo pagado entre la cantidad, a 4 decimales. */
export function materialUnitCost(amount: number, quantity: number) {
  return Math.round((amount / quantity) * 10000) / 10000;
}

const materialProductWhere = {
  isActive: true,
  mergedIntoProductId: null,
  category: { name: { equals: MATERIAL_CATEGORY_NAME, mode: "insensitive" as const } },
};

export async function requestMaterialPurchase(input: RequestMaterialPurchaseInput, session: SessionPayload) {
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) throw new Error("INVALID_INPUT: La cantidad debe ser mayor a 0");
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error("INVALID_INPUT: Escribe cuánto pagaste");
  if (!canInBranch(session, input.branchId, CAPABILITIES.CASH_MOVEMENT_CREATE)) throw new Error("FORBIDDEN_BRANCH");

  const product = await prisma.product.findFirst({
    where: { id: input.productId, ...materialProductWhere },
    select: { id: true, name: true, unit: true },
  });
  if (!product) throw new Error("INVALID_INPUT: Solo se pueden comprar así materiales sueltos (arena, piedrín…)");

  const supplierName = input.supplierName?.trim() || null;
  const paidFrom: MaterialPaidFrom = input.paidFrom ?? "CASH_BOX";
  const description = `${product.name} × ${input.quantity} ${product.unit}`.slice(0, 200);

  let cashPurchaseId: string | null = null;
  let retainedAdjustmentId: string | null = null;
  if (paidFrom === "RETAINED") {
    retainedAdjustmentId = await spendRetainedCash({ branchId: input.branchId, amount: input.amount, reason: `Compra de material: ${description}`, userId: session.userId });
  } else {
    // Saca el dinero de la caja abierta ahora (exige caja abierta y que el usuario la opere).
    const purchase = await createCashPurchase(
      { branchId: input.branchId, amount: input.amount, description, supplierName, kind: "GOODS" },
      session.userId,
    );
    cashPurchaseId = purchase.id;
  }

  const payload: MaterialPurchasePayload = {
    paidFrom,
    cashPurchaseId,
    retainedAdjustmentId,
    productId: product.id,
    productName: product.name,
    unit: product.unit,
    quantity: input.quantity,
    amount: input.amount,
    unitCost: materialUnitCost(input.amount, input.quantity),
    supplierName,
  };

  return approvalService.createRequest({
    type: APPROVAL_REQUEST_TYPES.OPERATION_OVERRIDE,
    branchId: input.branchId,
    referenceType: MATERIAL_PURCHASE_REFERENCE,
    referenceId: (cashPurchaseId ?? retainedAdjustmentId)!,
    reason: `${paidFrom === "RETAINED" ? "Compra con dinero guardado" : "Compra con caja"}: ${product.name}`,
    payloadJson: payload,
    requestedByUserId: session.userId,
  });
}

type SpendRetainedInput = { branchId: string; amount: number; reason: string; userId: string };

/**
 * Baja el efectivo guardado sin depositar con un ajuste negativo (lo que lee
 * getAccumulatedRetainedTx). Candado por sucursal: dos compras a la vez no
 * pueden gastar más de lo que hay.
 */
export async function spendRetainedCashTx(tx: Prisma.TransactionClient, input: SpendRetainedInput) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`retained-cash:${input.branchId}`}))`;
  const { accumulatedAmount } = await getAccumulatedRetainedTx(tx, input.branchId);
  if (input.amount > accumulatedAmount + 0.01) {
    throw new Error("VALIDATION_ERROR: No alcanza lo guardado sin depositar para pagar eso.");
  }
  return tx.retainedCashAdjustment.create({
    data: { branchId: input.branchId, amount: -input.amount, reason: input.reason.slice(0, 200), createdByUserId: input.userId },
  });
}

async function spendRetainedCash(input: SpendRetainedInput): Promise<string> {
  const adjustment = await prisma.$transaction((tx) => spendRetainedCashTx(tx, input));
  await logAuditEvent({
    actorUserId: input.userId,
    branchId: input.branchId,
    module: "treasury",
    action: "RETAINED_CASH_MATERIAL_PURCHASE",
    entityType: "RetainedCashAdjustment",
    entityId: adjustment.id,
    metadataJson: { amount: input.amount, reason: input.reason },
  });
  return adjustment.id;
}

/** Materiales que se pueden comprar + compras recientes de la sucursal + de dónde se puede pagar, para el panel. */
export async function getMaterialPurchaseContext(branchId: string) {
  const [products, requests, cashSession, retained] = await Promise.all([
    prisma.product.findMany({ where: materialProductWhere, select: { id: true, name: true, unit: true }, orderBy: { name: "asc" } }),
    prisma.approvalRequest.findMany({
      where: { branchId, referenceType: MATERIAL_PURCHASE_REFERENCE },
      select: { id: true, status: true, payloadJson: true, createdAt: true, resolutionNotes: true },
      orderBy: { createdAt: "desc" },
      take: 15,
    }),
    getActiveCashSession({ branchId }),
    getAccumulatedRetainedTx(prisma, branchId),
  ]);
  // Solo si hay o no: el monto guardado no se muestra en la sucursal.
  return { products, requests, cashOpen: Boolean(cashSession), hasRetained: retained.accumulatedAmount > 0 };
}

/**
 * Master confirmó: entrada normal de inventario (ADD_STOCK) en esa sucursal
 * con el costo pagado, y la compra con caja queda enlazada a esa entrada.
 * Idempotente por clientRequestId: reintentar no carga dos veces.
 */
export async function executeApprovedMaterialPurchase(input: { requestId: string; branchId: string; payloadJson: unknown; actorUserId: string }) {
  const payload = input.payloadJson as MaterialPurchasePayload | null;
  if (!payload?.productId || !(payload.quantity > 0) || !(payload.cashPurchaseId || payload.retainedAdjustmentId)) throw new Error("MATERIAL_PURCHASE_PAYLOAD_MISSING");

  const result = await createMultiBranchIntake({
    clientRequestId: `material-purchase-${input.requestId}`,
    actorUserId: input.actorUserId,
    kind: "ADD_STOCK",
    reason: `Compra con caja confirmada: ${payload.productName}`,
    notes: payload.supplierName ? `Proveedor: ${payload.supplierName}` : null,
    branchIds: [input.branchId],
    // El costo ya es por unidad (pagado ÷ cantidad) y Master lo ve antes de confirmar.
    lines: [{ productId: payload.productId, quantity: payload.quantity, unitCost: payload.unitCost, confirmHighCost: true }],
    confirmDuplicate: true,
  });
  const branch = result.branches[0];
  if (result.overallStatus !== "DONE" || branch?.status !== "DONE") {
    throw new Error(`VALIDATION_ERROR: No se pudo cargar al inventario (entrada ${result.intake.code}): ${branch?.error ?? "revisa la entrada en Inventario"}`);
  }

  if (payload.cashPurchaseId) {
    await prisma.cashPurchase.update({ where: { id: payload.cashPurchaseId }, data: { linkedIntakeId: result.intake.id } });
  }
  return result.intake;
}

type MaterialProduct = { id: string; name: string; unit: string };

/** Lee la solicitud bloqueada y exige que siga pendiente. */
async function lockPendingMaterialRequestTx(tx: Prisma.TransactionClient, requestId: string) {
  await tx.$queryRaw`SELECT id FROM "ApprovalRequest" WHERE id = ${requestId} FOR UPDATE`;
  const request = await tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
  if (request.referenceType !== MATERIAL_PURCHASE_REFERENCE) throw new Error("INVALID_INPUT: No es una compra de material");
  if (request.status !== "REQUESTED" && request.status !== "UNDER_REVIEW") throw new Error("APPROVAL_ALREADY_RESOLVED");
  const payload = request.payloadJson as MaterialPurchasePayload | null;
  if (!payload?.productId) throw new Error("MATERIAL_PURCHASE_PAYLOAD_MISSING");
  return { request, payload };
}

/**
 * Master corrige el material antes de confirmar (metieron Piedrín en vez de
 * Arena). El pago, la cantidad y el costo por unidad quedan igual.
 */
export async function changeMaterialPurchaseProduct(input: ChangeMaterialInput) {
  return prisma.$transaction((tx) => changeMaterialPurchaseProductTx(tx, input));
}

type ChangeMaterialInput = { requestId: string; productId: string; actorUserId: string };

export async function changeMaterialPurchaseProductTx(tx: Prisma.TransactionClient, input: ChangeMaterialInput) {
  const { request, payload } = await lockPendingMaterialRequestTx(tx, input.requestId);
  if (payload.productId === input.productId) return payload;
  const product: MaterialProduct | null = await tx.product.findFirst({ where: { id: input.productId, ...materialProductWhere }, select: { id: true, name: true, unit: true } });
  if (!product) throw new Error("INVALID_INPUT: Solo se puede cambiar a otro material suelto (arena, piedrín…)");
  const next: MaterialPurchasePayload = { ...payload, productId: product.id, productName: product.name, unit: product.unit };
  await tx.approvalRequest.update({
    where: { id: request.id },
    data: { payloadJson: next as unknown as Prisma.InputJsonValue, reason: `${payload.paidFrom === "RETAINED" ? "Compra con dinero guardado" : "Compra con caja"}: ${product.name}` },
  });
  if (payload.cashPurchaseId) {
    await tx.cashPurchase.update({ where: { id: payload.cashPurchaseId }, data: { description: `${product.name} × ${payload.quantity} ${product.unit}`.slice(0, 200) } });
  }
  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId, branchId: request.branchId, module: "inventory", action: "MATERIAL_PURCHASE_PRODUCT_CHANGED",
      entityType: "ApprovalRequest", entityId: request.id,
      metadataJson: { from: payload.productName, to: product.name, quantity: payload.quantity, amount: payload.amount } as unknown as Prisma.InputJsonValue,
    },
  });
  return next;
}

/**
 * Master rechaza: la solicitud queda rechazada y el dinero vuelve, todo en
 * una transacción (un doble clic no devuelve dos veces). Vuelve a donde
 * salió: a lo guardado, o a la caja abierta; si esa caja ya se cerró y no hay
 * otra abierta, a lo guardado (así la sucursal puede volver a pagarla de ahí).
 */
export async function rejectMaterialPurchase(input: RejectMaterialInput) {
  return prisma.$transaction((tx) => rejectMaterialPurchaseTx(tx, input));
}

type RejectMaterialInput = { requestId: string; actorUserId: string; reason: string };

export async function rejectMaterialPurchaseTx(tx: Prisma.TransactionClient, input: RejectMaterialInput) {
  const { request, payload } = await lockPendingMaterialRequestTx(tx, input.requestId);
  const resolved = await resolveRequestTx(tx, { requestId: request.id, actorUserId: input.actorUserId, decision: "REJECT", resolutionNotes: input.reason });
  const note = `Devuelto: compra de material rechazada (${payload.productName} × ${payload.quantity})`.slice(0, 200);
  const amount = new Prisma.Decimal(payload.amount);

  let returnedTo: "CASH_BOX" | "RETAINED" = "RETAINED";
  const activeSession = payload.paidFrom === "CASH_BOX" ? await tx.cashSession.findFirst({ where: { status: "OPEN", physicalCashBox: { branchId: request.branchId } }, select: { id: true } }) : null;
  if (activeSession) {
    await tx.cashMovement.create({ data: { cashSessionId: activeSession.id, type: CashMovementType.CORRECTION, amount, reason: note, createdByUserId: input.actorUserId } });
    returnedTo = "CASH_BOX";
  } else {
    await tx.retainedCashAdjustment.create({ data: { branchId: request.branchId, amount, reason: note, createdByUserId: input.actorUserId } });
  }
  if (payload.cashPurchaseId) {
    const purchase = await tx.cashPurchase.findUnique({ where: { id: payload.cashPurchaseId }, select: { description: true } });
    if (purchase && !purchase.description.startsWith("RECHAZADA")) {
      await tx.cashPurchase.update({ where: { id: payload.cashPurchaseId }, data: { description: `RECHAZADA · ${purchase.description}`.slice(0, 200) } });
    }
  }
  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId, branchId: request.branchId, module: "inventory", action: "MATERIAL_PURCHASE_REJECTED_REFUNDED",
      entityType: "ApprovalRequest", entityId: request.id,
      metadataJson: { product: payload.productName, quantity: payload.quantity, amount: payload.amount, paidFrom: payload.paidFrom, returnedTo, reason: input.reason } as unknown as Prisma.InputJsonValue,
    },
  });
  if (activeSession) await syncCashSessionSnapshotTx(tx, activeSession.id);
  return { ...resolved, returnedTo };
}
