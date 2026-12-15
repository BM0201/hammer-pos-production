import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { riskScoreFor } from "@/modules/brain/scoring";
import { excludeDerivedStockGroupMembers } from "@/modules/catalog/service";
import type { BrainDecisionDraft, BrainDetectorContext } from "@/modules/brain/types";

function n(value: Prisma.Decimal | number | null | undefined) {
  return Number(value ?? 0);
}

export async function detectPurchasingDecisions(ctx: BrainDetectorContext): Promise<BrainDecisionDraft[]> {
  const decisions: BrainDecisionDraft[] = [];
  const staleDate = new Date(ctx.now.getTime() - 7 * 24 * 60 * 60 * 1000);

  // Auditoría 2026-12-10 #17: se quitó "Compra sugerida por stock crítico"
  // (una ALTA por cada existencia en cero, rotando de 100 en 100 — miles de
  // ceros legítimos, y ya lo cubren reorder e inventory).
  const staleOrders = await prisma.purchaseOrder.findMany({
    where: {
      status: { in: ["DRAFT", "APPROVED"] },
      createdAt: { lt: staleDate },
      branch: { isActive: true },
      ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
    },
    include: { branch: { select: { id: true, code: true, name: true } }, lines: true },
    take: 100,
    orderBy: { createdAt: "asc" },
  });

  for (const order of staleOrders) {
    decisions.push({
      category: "PURCHASING",
      severity: order.status === "APPROVED" ? "HIGH" : "MEDIUM",
      title: `Orden de compra sin cierre: ${order.orderNumber}`,
      description: `${order.branch.code} tiene una orden ${order.status} creada hace mas de 7 dias.`,
      recommendation: "Revisar proveedor, recepcion pendiente y necesidad real antes de aprobar o cancelar.",
      branchId: order.branchId,
      confidenceScore: 82,
      impactAmount: n(order.total),
      riskScore: riskScoreFor(order.status === "APPROVED" ? "HIGH" : "MEDIUM", 82),
      proposedActionType: "REVIEW_PURCHASE_ORDER",
      proposedActionJson: { purchaseOrderId: order.id },
      evidenceJson: { orderNumber: order.orderNumber, status: order.status, total: n(order.total), lines: order.lines.length },
      sourceJson: { detector: "purchasing-detector", purchaseOrderId: order.id },
      fingerprintParts: ["purchasing", "stale-purchase-order", order.id],
    });
  }

  return decisions;
}
