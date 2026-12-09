import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { SessionPayload } from "@/types/auth";
import { approvalService } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { createCashPurchase } from "@/modules/finance/cash-purchase-service";
import { createMultiBranchIntake } from "@/modules/inventory/multi-branch-intake-service";
import { getActiveCashSession } from "@/modules/cash-session/service";
import { getAccumulatedRetainedTx } from "@/modules/treasury/cash-monitor";
import { logAuditEvent } from "@/modules/audit/service";

/**
 * Compra de material suelto (arena, piedrín…) pagada con caja, con carga al
 * inventario confirmada por Master — mismo patrón que el préstamo.
 * Decisión del dueño (2026-12-09): el dinero sale de la gaveta AL REGISTRAR
 * (el cajero le paga al camión en ese momento, así la caja cuadra); Master
 * solo confirma que el material entre al inventario. Si rechaza, el material
 * no entra y el pago queda como compra pagada con caja sin enlazar.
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
    throw new Error(`VALIDATION_ERROR: Solo hay C$${accumulatedAmount.toFixed(2)} guardado sin depositar en esta sucursal.`);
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
  return { products, requests, cashOpen: Boolean(cashSession), retainedAvailable: retained.accumulatedAmount };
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
