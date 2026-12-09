import { prisma } from "@/lib/prisma";
import type { SessionPayload } from "@/types/auth";
import { approvalService } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { createCashPurchase } from "@/modules/finance/cash-purchase-service";
import { createMultiBranchIntake } from "@/modules/inventory/multi-branch-intake-service";

/**
 * Compra de material suelto (arena, piedrín…) pagada con caja, con carga al
 * inventario confirmada por Master — mismo patrón que el préstamo.
 * Decisión del dueño (2026-12-09): el dinero sale de la gaveta AL REGISTRAR
 * (el cajero le paga al camión en ese momento, así la caja cuadra); Master
 * solo confirma que el material entre al inventario. Si rechaza, el material
 * no entra y el pago queda como compra pagada con caja sin enlazar.
 * Solo productos de la categoría "Arena" (los materiales sueltos).
 */
export const MATERIAL_PURCHASE_REFERENCE = "MATERIAL_PURCHASE";
export const MATERIAL_CATEGORY_NAME = "Arena";

export type MaterialPurchasePayload = {
  cashPurchaseId: string;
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
  // Saca el dinero de la caja abierta ahora (exige caja abierta y que el usuario la opere).
  const purchase = await createCashPurchase(
    {
      branchId: input.branchId,
      amount: input.amount,
      description: `${product.name} × ${input.quantity} ${product.unit}`.slice(0, 200),
      supplierName,
      kind: "GOODS",
    },
    session.userId,
  );

  const payload: MaterialPurchasePayload = {
    cashPurchaseId: purchase.id,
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
    referenceId: purchase.id,
    reason: `Compra con caja: ${product.name}`,
    payloadJson: payload,
    requestedByUserId: session.userId,
  });
}

/** Materiales que se pueden comprar + compras recientes de la sucursal, para el panel de Mi día. */
export async function getMaterialPurchaseContext(branchId: string) {
  const [products, requests] = await Promise.all([
    prisma.product.findMany({ where: materialProductWhere, select: { id: true, name: true, unit: true }, orderBy: { name: "asc" } }),
    prisma.approvalRequest.findMany({
      where: { branchId, referenceType: MATERIAL_PURCHASE_REFERENCE },
      select: { id: true, status: true, payloadJson: true, createdAt: true, resolutionNotes: true },
      orderBy: { createdAt: "desc" },
      take: 15,
    }),
  ]);
  return { products, requests };
}

/**
 * Master confirmó: entrada normal de inventario (ADD_STOCK) en esa sucursal
 * con el costo pagado, y la compra con caja queda enlazada a esa entrada.
 * Idempotente por clientRequestId: reintentar no carga dos veces.
 */
export async function executeApprovedMaterialPurchase(input: { requestId: string; branchId: string; payloadJson: unknown; actorUserId: string }) {
  const payload = input.payloadJson as MaterialPurchasePayload | null;
  if (!payload?.productId || !(payload.quantity > 0) || !payload.cashPurchaseId) throw new Error("MATERIAL_PURCHASE_PAYLOAD_MISSING");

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

  await prisma.cashPurchase.update({ where: { id: payload.cashPurchaseId }, data: { linkedIntakeId: result.intake.id } });
  return result.intake;
}
