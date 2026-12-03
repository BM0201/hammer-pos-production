import { getReplenishmentNetwork } from "@/modules/inventory/replenishment-service";
import { riskScoreFor } from "@/modules/brain/scoring";
import type { BrainDecisionDraft, BrainDetectorContext } from "@/modules/brain/types";

/**
 * Reposición v2 (Fase 1.6): el detector deja de leer ReorderAlert/StockReorderPolicy
 * (Motor 1, deprecado) y consume getReplenishmentNetwork — el motor único. Mismo
 * contrato BrainDecisionDraft, para no tocar el resto del pipeline del Brain.
 *
 * proposedActionType = "REVIEW_REPLENISHMENT_SIGNAL": no ejecuta una conversión
 * directa (a diferencia del viejo CONVERT_REORDER_ALERT_TO_*) — decision-detail-drawer.tsx
 * redirige a /app/master/replenishment, donde el usuario agrega la señal al Plan
 * con el flujo completo (costos correctos, agrupación por proveedor real, etc.).
 */
export async function detectReorderDecisions(ctx: BrainDetectorContext): Promise<BrainDecisionDraft[]> {
  const decisions: BrainDecisionDraft[] = [];
  const { products } = await getReplenishmentNetwork();
  // Las críticas primero: el engine corta en maxIssues y que no sea por orden de sucursal.
  const relevant = products
    .flatMap((p) => p.signals)
    .filter((s) => (s.severity === "CRITICAL" || s.severity === "LOW") && (!ctx.branchId || s.branchId === ctx.branchId))
    .sort((a, b) => Number(b.severity === "CRITICAL") - Number(a.severity === "CRITICAL") || (b.estimatedCost ?? 0) - (a.estimatedCost ?? 0));

  for (const signal of relevant) {
    const severity = signal.severity === "CRITICAL" ? "HIGH" : "MEDIUM";
    const primarySource = signal.sources[0];
    const recommendation = !primarySource
      ? "Revisar disponibilidad de proveedor o traslado antes de decidir."
      : primarySource.type === "TRANSFER"
        ? `Aprobar una transferencia desde ${primarySource.branchName ?? "la sucursal con excedente"} antes de comprar.`
        : primarySource.type === "PRODUCTION"
          ? "Evaluar producción interna antes de comprar (receta activa disponible)."
          : "Preparar compra externa según proveedor preferido y cantidad sugerida.";

    decisions.push({
      category: "REORDER",
      severity,
      title: `Reposición sugerida: ${signal.sku} - ${signal.name}`,
      description: signal.message,
      recommendation,
      branchId: signal.branchId,
      productId: signal.productId,
      confidenceScore: 0.88,
      impactAmount: signal.estimatedCost,
      riskScore: riskScoreFor(severity, 0.88),
      proposedActionType: "REVIEW_REPLENISHMENT_SIGNAL",
      proposedActionJson: { productId: signal.productId, branchId: signal.branchId, netNeed: signal.netNeed, sources: signal.sources },
      evidenceJson: {
        stockOnHand: signal.stockOnHand,
        reorderPoint: signal.reorderPoint,
        targetQuantity: signal.targetQuantity,
        netNeed: signal.netNeed,
        inboundQuantity: signal.inboundQuantity,
        mode: signal.mode,
        abcClass: signal.abcClass,
        xyzClass: signal.xyzClass,
        coverageDaysRemaining: signal.coverageDaysRemaining,
      },
      sourceJson: { detector: "reorder-detector", engine: "replenishment-v2" },
      fingerprintParts: ["replenishment", "signal", signal.branchId, signal.productId],
    });
  }

  return decisions;
}
