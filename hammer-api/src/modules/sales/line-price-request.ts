import { SaleOrderStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { SessionPayload } from "@/types/auth";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { isMaster } from "@/modules/rbac/guards";
import { approvalService, assertNoSelfApproval } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { getEffectiveProductPricing } from "@/modules/catalog/effective-pricing";
import { updateSaleOrderLine } from "@/modules/sales/service";

/**
 * Precio especial para UNA línea de UNA venta (p. ej. Huellas de 95 a 90).
 * El cajero no cambia el precio: lo pide, y solo Master lo aprueba. Al aprobar
 * se fija ese precio en la línea; el precio del producto no se toca.
 */
export const SALE_LINE_PRICE_REFERENCE = "SALE_LINE_PRICE";

type SaleLinePricePayload = {
  saleOrderId: string;
  orderNumber: string;
  lineId: string;
  productName: string;
  quantity: number;
  currentPrice: number;
  requestedPrice: number;
  effectiveCost: number | null;
  note: string;
};

async function loadDraftOrder(saleOrderId: string, session: SessionPayload) {
  const order = await prisma.saleOrder.findUniqueOrThrow({ where: { id: saleOrderId } });
  if (!isMaster(session) && !canInBranch(session, order.branchId, CAPABILITIES.SALES_DRAFT_MANAGE)) throw new Error("FORBIDDEN_BRANCH");
  return order;
}

export async function requestSaleLinePrice(
  input: { saleOrderId: string; lineId: string; unitPrice: number; note: string },
  session: SessionPayload,
) {
  const order = await loadDraftOrder(input.saleOrderId, session);
  if (order.status !== SaleOrderStatus.DRAFT) throw new Error("ORDER_NOT_DRAFT");
  const line = await prisma.saleOrderLine.findFirst({
    where: { id: input.lineId, saleOrderId: order.id },
    include: { product: { select: { name: true } } },
  });
  if (!line) throw new Error("SALE_ORDER_LINE_NOT_FOUND");
  const currentPrice = Number(line.unitPrice);
  const requestedPrice = Math.round(input.unitPrice * 100) / 100;
  if (!(requestedPrice > 0) || requestedPrice >= currentPrice) {
    throw new Error(`VALIDATION_ERROR: El precio especial tiene que ser menor que C$ ${currentPrice.toFixed(2)}.`);
  }
  const note = input.note.trim();

  // Master vendiendo él mismo no se pide permiso a sí mismo: se aplica de una vez.
  if (isMaster(session)) {
    await applySaleLinePrice({ saleOrderId: order.id, lineId: line.id, requestedPrice, note }, session.userId);
    return { applied: true as const };
  }

  const pricing = await getEffectiveProductPricing(prisma, { branchId: order.branchId, productId: line.productId });
  const payload: SaleLinePricePayload = {
    saleOrderId: order.id,
    orderNumber: order.orderNumber,
    lineId: line.id,
    productName: line.product.name,
    quantity: Number(line.quantity),
    currentPrice,
    requestedPrice,
    effectiveCost: pricing.effectiveCost === null ? null : Number(pricing.effectiveCost),
    note,
  };
  const result = await approvalService.createRequest({
    type: APPROVAL_REQUEST_TYPES.PRICE_OVERRIDE,
    branchId: order.branchId,
    referenceType: SALE_LINE_PRICE_REFERENCE,
    referenceId: line.id,
    reason: `Precio especial: ${line.product.name} de C$ ${currentPrice.toFixed(2)} a C$ ${requestedPrice.toFixed(2)}. ${note}`,
    payloadJson: payload,
    requestedByUserId: session.userId,
  });
  return { applied: false as const, ...result };
}

function applySaleLinePrice(input: { saleOrderId: string; lineId: string; requestedPrice: number; note: string }, actorUserId: string) {
  // discountAmount 0: el precio especial reemplaza cualquier descuento de campaña, no se suma.
  return updateSaleOrderLine({
    saleOrderId: input.saleOrderId,
    lineId: input.lineId,
    unitPrice: input.requestedPrice,
    discountAmount: 0,
    actorUserId,
    actorRole: "MASTER",
    overrideReason: `Precio especial aprobado por Master. ${input.note}`,
    masterApproved: true,
  });
}

/** Al aprobar: la línea queda con el precio pedido. Falla si la venta ya se cobró. */
export async function executeApprovedSaleLinePrice(input: { payloadJson: unknown; requestedByUserId: string; actorUserId: string }) {
  assertNoSelfApproval(input.requestedByUserId, input.actorUserId);
  const payload = input.payloadJson as Partial<SaleLinePricePayload> | null;
  if (!payload?.saleOrderId || !payload.lineId || !(Number(payload.requestedPrice) > 0)) throw new Error("SALE_LINE_PRICE_PAYLOAD_MISSING");
  await applySaleLinePrice(
    { saleOrderId: payload.saleOrderId, lineId: payload.lineId, requestedPrice: Number(payload.requestedPrice), note: payload.note ?? "" },
    input.actorUserId,
  );
}

/** Lo que el cajero ve en su ticket: qué pidió por cada línea y qué dijo Master. */
export async function listSaleLinePriceRequests(saleOrderId: string, session: SessionPayload) {
  await loadDraftOrder(saleOrderId, session);
  const lines = await prisma.saleOrderLine.findMany({ where: { saleOrderId }, select: { id: true } });
  if (lines.length === 0) return [];
  const rows = await prisma.approvalRequest.findMany({
    where: { referenceType: SALE_LINE_PRICE_REFERENCE, referenceId: { in: lines.map((l) => l.id) } },
    orderBy: { createdAt: "desc" },
    select: { id: true, referenceId: true, status: true, payloadJson: true, resolutionNotes: true, createdAt: true },
  });
  return rows.map((r) => ({
    id: r.id,
    lineId: r.referenceId,
    status: r.status,
    requestedPrice: Number((r.payloadJson as Partial<SaleLinePricePayload> | null)?.requestedPrice ?? 0),
    resolutionNotes: r.resolutionNotes,
    createdAt: r.createdAt,
  }));
}
