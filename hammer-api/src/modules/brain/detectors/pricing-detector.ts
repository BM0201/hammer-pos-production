import type { BrainDecisionSeverity, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { riskScoreFor, severityForMargin } from "@/modules/brain/scoring";
import { simulatePriceChange } from "@/modules/brain/prediction/price-simulation";
import type { BrainDecisionDraft, BrainDetectorContext } from "@/modules/brain/types";
import { paginateAll } from "@/modules/brain/pagination";
import { getEffectiveProductPricingBatch } from "@/modules/catalog/effective-pricing";
import { checkStockGroupPricingHealth, type FusionPricingIssueKind } from "@/modules/catalog/fusion-pricing-health";
import { resolvePolicyForProductBatch } from "@/modules/pricing/category-policy-service";
import { buildCommercialIntelligenceBatch } from "@/modules/pricing/commercial-intelligence";
import { calculatePricingSuggestion } from "@/modules/pricing/calculator";
import { computeCostSuspicionsBatch } from "@/modules/pricing/cost-correction-service";
import { PLACEHOLDER_PRICE_MAX } from "@/modules/brain/suggestions";

function n(value: Prisma.Decimal | number | null | undefined) {
  return Number(value ?? 0);
}

function marginPct(price: number, cost: number) {
  if (price <= 0) return -100;
  return ((price - cost) / price) * 100;
}

/**
 * 1.2 (prompt-motor-precios-lote-herencia-gobierno.md) — pura, sin DB:
 * aislada para poder probar la condición de "costo se movió, precio no" sin
 * base de datos, mismo principio que isLateSyncIntoClosedDay/
 * classifyTenderForLedger en otros módulos. Solo aplica a settings con un
 * branchPrice fijado — sin eso no hay "última vez que alguien fijó el
 * precio de esta sucursal" que comparar.
 *
 * Parte C.3 (prompt-completo-pendientes-2026-10.md) — compara contra
 * max(lastPriceUpdateAt, priceReviewedAt): "mantener el precio" (sin
 * aplicar ningún número nuevo) también cuenta como "alguien ya lo revisó",
 * no solo un precio recién aplicado.
 */
export function isPriceStaleAgainstCost(input: { branchPrice: number | null; costUpdatedAt: Date | null; lastPriceUpdateAt: Date | null; priceReviewedAt?: Date | null }): boolean {
  if (input.branchPrice === null) return false;
  if (!input.costUpdatedAt) return false;
  const lastKnownGood = [input.lastPriceUpdateAt, input.priceReviewedAt ?? null].filter((d): d is Date => d !== null).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  return lastKnownGood === null || input.costUpdatedAt > lastKnownGood;
}

/**
 * Parte C.3 — "la política sugiere y el dueño decide, y esa decisión se
 * respeta": una revisión ("mantener precio") sigue vigente mientras el
 * precio efectivo no haya cambiado desde entonces Y el costo no se haya
 * movido más que la tolerancia de la sucursal. Fuera de esa ventana, la
 * alerta vuelve — el dueño revisó un costo que ya no es el de hoy.
 */
export function isReviewStillValid(input: {
  priceReviewedAt: Date | null;
  priceReviewedPrice: number | null;
  priceReviewedCost: number | null;
  effectivePrice: number | null;
  effectiveCost: number | null;
  reviewCostTolerancePercent: number;
}): boolean {
  if (!input.priceReviewedAt || input.priceReviewedPrice === null || input.priceReviewedCost === null) return false;
  if (input.effectivePrice === null || input.effectivePrice !== input.priceReviewedPrice) return false;
  if (input.effectiveCost === null || input.priceReviewedCost <= 0) return false;
  const costDeltaPercent = (Math.abs(input.effectiveCost - input.priceReviewedCost) / input.priceReviewedCost) * 100;
  return costDeltaPercent <= input.reviewCostTolerancePercent;
}

/**
 * D.1.4 (prompt-completo-pendientes-2026-10.md) — "impacto honesto", pura y
 * sin DB para poder probarla sin armar un balance/policy completo: bajo el
 * costo, stock × (costo − precio) sigue siendo la pérdida real de vender
 * hoy. Pero cuando el precio YA cubre el costo (incluso precio = costo,
 * margen 0%) y solo está bajo el mínimo de política, "precio − costo" no es
 * una pérdida — es margen positivo, solo insuficiente — y daba 0 en el caso
 * precio=costo pese a que ahí SIEMPRE hay ganancia que se deja de ganar. El
 * impacto correcto es esa ganancia, frente al precio al mínimo de política.
 */
export function unitLossForMarginDecision(input: { isBelowCost: boolean; price: number; cost: number; minMarginPercent: number }): number {
  if (input.isBelowCost) return Math.max(0, input.cost - input.price);
  const priceAtMinMargin = input.cost / (1 - input.minMarginPercent / 100);
  return Math.max(0, priceAtMinMargin - input.price);
}

export type BranchCostReferenceCheck = {
  referenceCost: number | null;
  referenceSource: "averageCost" | "lastPurchaseCost" | null;
  costLooksWrong: boolean;
};

/**
 * A.1 (prompt-huecos-fase1-fase3-despliegue.md) — pura, sin DB: aislada
 * para poder probar el umbral (2×, deliberadamente grueso — atrapa errores
 * de tecleo de un orden de magnitud, no costos levemente altos) sin base
 * de datos. Sin costo de referencia, costLooksWrong queda en false: sin
 * base de comparación no se puede afirmar que esté mal.
 */
export function evaluateBranchCostAgainstReference(input: { branchCost: number; averageCost: number | null; lastPurchaseCost: number | null }): BranchCostReferenceCheck {
  const referenceCost = input.averageCost ?? input.lastPurchaseCost ?? null;
  const referenceSource: "averageCost" | "lastPurchaseCost" | null =
    input.averageCost !== null ? "averageCost" : input.lastPurchaseCost !== null ? "lastPurchaseCost" : null;
  const costLooksWrong = referenceCost !== null && referenceCost > 0 && input.branchCost > referenceCost * 2;
  return { referenceCost, referenceSource, costLooksWrong };
}

const SEVERITY_ORDER: BrainDecisionSeverity[] = ["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"];

/**
 * prompt-precios-vigilancia-movimiento.md — "que se vigile bien... pero
 * sobre todo lo que más se mueve". Un problema de costo/precio en un
 * producto clase A (commercial-intelligence.ts, el 80% acumulado de
 * valor/volumen — resolveAbcXyzClassification, ÚNICA fuente de la clase)
 * importa más que el mismo problema en un producto que casi no se vende.
 *
 * Sube un escalón de severidad (nunca más allá de CRITICAL) y el
 * confidenceScore — ambos ya alimentan priorityScoreFor (brain/scoring.ts)
 * al persistir la decisión (brain/service.ts::normalizeDraft), así que
 * esto reordena la Bandeja (tray-service.ts ya ordena por
 * priorityScore desc) sin tocar esa función de scoring genérica
 * (la usan TODAS las categorías de Brain, no solo precios) ni el ORDER BY.
 */
export function escalateForTopMover(severity: BrainDecisionSeverity, isTopMover: boolean, baseConfidence: number): { severity: BrainDecisionSeverity; confidenceScore: number } {
  if (!isTopMover) return { severity, confidenceScore: baseConfidence };
  const idx = SEVERITY_ORDER.indexOf(severity);
  const nextSeverity = idx >= 0 && idx < SEVERITY_ORDER.length - 1 ? SEVERITY_ORDER[idx + 1] : severity;
  return { severity: nextSeverity, confidenceScore: Math.min(0.98, baseConfidence + 0.12) };
}

/**
 * Vender debajo del costo es la única emergencia de precios. Un margen por
 * debajo de la política (cemento al 4%) sigue dejando plata: tope en HIGH
 * aunque sea clase A, para que CRÍTICA signifique "pierdo dinero".
 */
/** Un precio de relleno (≤ C$2) solo se revisa si se vendió a ese precio: sin ventas es "sin precio" (inventory-detector), no pérdida. */
export function placeholderPriceNeedsReview(price: number, soldAtPlaceholder: number): boolean {
  return price > PLACEHOLDER_PRICE_MAX || soldAtPlaceholder > 0;
}

export function marginDecisionSeverity(isBelowCost: boolean, base: BrainDecisionSeverity, isTopMover: boolean, baseConfidence: number): { severity: BrainDecisionSeverity; confidenceScore: number } {
  const escalated = escalateForTopMover(isBelowCost ? "CRITICAL" : base, isTopMover, baseConfidence);
  return !isBelowCost && escalated.severity === "CRITICAL" ? { ...escalated, severity: "HIGH" } : escalated;
}

export async function detectPricingDecisions(ctx: BrainDetectorContext): Promise<BrainDecisionDraft[]> {
  const decisions: BrainDecisionDraft[] = [];

  // Parte A 1.2 — pricing-detector alimenta la Bandeja de Precios: un
  // `take` fijo sin paginar recortaba calladamente a una MUESTRA (que
  // además cambiaba de corrida a corrida sin orderBy), así que el
  // auto-cierre se disparaba sobre esa muestra, no sobre el dominio
  // completo — de ahí el ciclo "se cierra sola → vuelve a aparecer" cada
  // hora. Cada lectura paginada recibe su PROPIA ventana fresca (no una
  // sola repartida al principio): si una consulta tarda más de la cuenta,
  // no le come el tiempo a las que vienen después en la misma corrida.
  const readDeadline = (fraction: number) => Date.now() + Math.floor(ctx.limits.timeoutMs * fraction);

  const [{ rows: balances, truncated: balancesTruncated }, { rows: branchSettings, truncated: settingsTruncated }] = await Promise.all([
    // H: filter inactive products and inactive branches
    paginateAll(
      (cursor) => prisma.inventoryBalance.findMany({
        where: {
          ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
          product: { is: { isActive: true } },
          branch: { is: { isActive: true } },
        },
        include: {
          branch: { select: { id: true, code: true, name: true } },
          product: { select: { id: true, sku: true, name: true, standardSalePrice: true, updatedAt: true } },
        },
        take: 500,
        orderBy: { id: "asc" },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
      (row) => row.id,
      { pageSize: 500, deadlineAt: readDeadline(0.4) },
    ),
    paginateAll(
      (cursor) => prisma.branchProductSetting.findMany({
        where: {
          ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
          product: { is: { isActive: true } },
          branch: { is: { isActive: true } },
        },
        include: {
          branch: { select: { id: true, code: true, name: true } },
          product: { select: { id: true, sku: true, name: true, standardSalePrice: true, costUpdatedAt: true, averageCost: true, lastPurchaseCost: true } },
        },
        take: 500,
        orderBy: { id: "asc" },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      }),
      (row) => row.id,
      { pageSize: 500, deadlineAt: readDeadline(0.4) },
    ),
  ]);
  if (balancesTruncated) ctx.markTruncated("pricing:inventoryBalance");
  if (settingsTruncated) ctx.markTruncated("pricing:branchProductSetting");

  // Batch-prefetch pricing/policy/commercial intelligence for every (branchId, productId)
  // pair touched by this detector — both loops below used to call these once per item
  // (up to ~1500 items x ~20 queries each = tens of thousands of sequential round trips).
  const pairs = [
    ...balances.map((b) => ({ branchId: b.branchId, productId: b.productId })),
    ...branchSettings.map((s) => ({ branchId: s.branchId, productId: s.productId })),
  ];
  const branchIdsForTolerance = [...new Set(pairs.map((p) => p.branchId))];
  const [pricingByKey, policyByKey, commercialByKey, toleranceConfigs] = await Promise.all([
    getEffectiveProductPricingBatch(prisma, pairs),
    resolvePolicyForProductBatch(pairs),
    buildCommercialIntelligenceBatch(pairs),
    prisma.pricingConfig.findMany({ where: { branchId: { in: branchIdsForTolerance } }, select: { branchId: true, reviewCostTolerancePercent: true } }),
  ]);
  const balanceByKey = new Map(balances.map((b) => [`${b.branchId}:${b.productId}`, b]));
  // Parte C.3 — "mantener el precio" guardado en BranchProductSetting; se
  // lee de branchSettings (ya trae estos 3 campos sin seleccionarlos
  // aparte) y se indexa UNA vez para que el loop de balances (que no es el
  // mismo array) también lo pueda consultar.
  const reviewByKey = new Map(branchSettings.map((s) => [
    `${s.branchId}:${s.productId}`,
    { priceReviewedAt: s.priceReviewedAt, priceReviewedPrice: s.priceReviewedPrice === null ? null : n(s.priceReviewedPrice), priceReviewedCost: s.priceReviewedCost === null ? null : n(s.priceReviewedCost) },
  ]));
  const toleranceByBranch = new Map(toleranceConfigs.map((c) => [c.branchId, Number(c.reviewCostTolerancePercent)]));
  const DEFAULT_REVIEW_TOLERANCE = 3;

  // D.1.4 (prompt-completo-pendientes-2026-10.md) — "impacto honesto": si el
  // costo mismo es sospechoso (igual al precio, o el del paquete cargado
  // como si fuera el de la unidad), el impacto se calculó sobre un costo
  // malo y no debe sumar al total en riesgo — mismo tratamiento que ya
  // existe para REVIEW_BRANCH_COST_PRICE (costLooksWrong), reusando las
  // sospechas de cost-correction-service.ts (D.1) sin reimplementarlas.
  const costPriceForSuspicion = (branchId: string, productId: string, fallbackCost: number) => {
    const k = `${branchId}:${productId}`;
    const effective = pricingByKey.get(k);
    const cost = effective?.effectiveCost === null || effective?.effectiveCost === undefined ? fallbackCost : n(effective.effectiveCost);
    const price = effective ? n(effective.effectivePrice) : 0;
    return { cost: cost > 0 ? cost : null, price: price > 0 ? price : null };
  };
  const suspicionPairs = [
    ...balances.map((b) => ({ branchId: b.branchId, productId: b.productId, ...costPriceForSuspicion(b.branchId, b.productId, n(b.weightedAverageCost)) })),
    ...branchSettings.map((s) => ({ branchId: s.branchId, productId: s.productId, ...costPriceForSuspicion(s.branchId, s.productId, n(s.branchCost)) })),
  ];
  const suspicionsByKey = await computeCostSuspicionsBatch(prisma, suspicionPairs);

  // Precio de relleno (C$1 al crear el producto): solo importa si SÍ se vendió a ese precio en la ventana — ahí es pérdida real.
  const placeholderSales = await prisma.saleOrderLine.groupBy({
    by: ["branchId", "productId"],
    where: {
      unitPrice: { lte: PLACEHOLDER_PRICE_MAX },
      createdAt: { gte: ctx.dateFrom, lte: ctx.dateTo },
      ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
      saleOrder: { is: { status: { notIn: ["DRAFT", "CANCELLED"] } } },
    },
    _sum: { quantity: true },
  });
  const placeholderSoldByKey = new Map(placeholderSales.map((r) => [`${r.branchId}:${r.productId}`, n(r._sum.quantity)]));

  for (const balance of balances) {
    const key = `${balance.branchId}:${balance.productId}`;
    const effective = pricingByKey.get(key);
    const policy = policyByKey.get(key);
    const commercial = commercialByKey.get(key);
    if (!effective || !policy || !commercial) continue;
    const cost = effective.effectiveCost === null ? n(balance.weightedAverageCost) : n(effective.effectiveCost);
    const price = n(effective.effectivePrice);
    const isTopMover = commercial.abcClass === "A";

    // prompt-precios-vigilancia-movimiento.md — "cuando... no tenga costo,
    // me aparezca": antes esta fila se saltaba entera (cost<=0 caía al
    // `continue` de abajo, igual que un producto sin precio) y nunca
    // llegaba a la Bandeja. Un producto CON precio pero SIN costo conocido
    // es exactamente el blindspot que el flag WAC_DRIVES_COST_CHAIN=false
    // puede producir (docs/WAC-DESACTIVADO.md) — nadie sabe si se vende con
    // margen o a pérdida. Va antes del `continue` de precio<=0: sin precio
    // tampoco, ya es "Sin precio" (Precios vigentes), no competencia de acá.
    if (cost <= 0 && price > 0) {
      const stockQty = n(balance.quantityOnHand);
      const { severity, confidenceScore } = escalateForTopMover(stockQty > 0 ? "HIGH" : "MEDIUM", isTopMover, stockQty > 0 ? 0.8 : 0.65);
      decisions.push({
        category: "PRICING",
        severity,
        title: `Sin costo conocido: ${balance.product.sku} - ${balance.product.name}`,
        description: `${balance.branch.code} vende ${balance.product.name} a ${price.toFixed(2)} sin ningún costo registrado — no se puede saber si el margen es positivo o negativo.${isTopMover ? " Es uno de los productos que más se mueve (clase A)." : ""}`,
        recommendation: "Cargar el costo de compra (global o de esta sucursal) para poder calcular el margen real.",
        branchId: balance.branchId,
        productId: balance.productId,
        confidenceScore,
        // No hay unitLoss real que calcular (no hay costo con qué
        // compararlo) — el valor de venta expuesto sin costo conocido es el
        // proxy más honesto de "cuánto dinero está en juego acá".
        impactAmount: stockQty * price,
        riskScore: riskScoreFor(severity, confidenceScore),
        proposedActionType: "REVIEW_PRODUCT_NO_COST",
        evidenceJson: {
          price,
          effectivePrice: price,
          effectiveCost: null,
          cost: null,
          priceSource: effective.priceSource,
          costSource: effective.costSource,
          stockAtRisk: stockQty,
          stock: stockQty,
          commercialClass: commercial.combinedClass,
          abcClass: commercial.abcClass,
          marginActual: null,
          marginObjetivo: policy.categoryPolicy.targetMarginPercent,
        },
        sourceJson: { detector: "pricing-detector" },
        fingerprintParts: ["pricing", "no-cost", balance.branchId, balance.productId],
      });
      continue;
    }
    if (cost <= 0 || price <= 0) continue;
    const soldAtPlaceholder = placeholderSoldByKey.get(key) ?? 0;
    if (!placeholderPriceNeedsReview(price, soldAtPlaceholder)) continue;
    const soldAtPlaceholderNote = price <= PLACEHOLDER_PRICE_MAX ? ` Se vendieron ${soldAtPlaceholder} a C$ ${price.toFixed(2)} en los últimos ${ctx.days} días.` : "";

    const margin = marginPct(price, cost);
    const minMargin = policy.categoryPolicy.minMarginPercent;
    if (price <= cost || margin < minMargin) {
      const isBelowCost = price <= cost;
      // Parte C.3 — "bajo el costo siempre se emite, haya revisión o no";
      // el margen-bajo-la-política SÍ respeta una revisión vigente ("ya lo
      // revisé, está bien así") mientras el costo no se haya movido más
      // que la tolerancia de la sucursal.
      if (!isBelowCost) {
        const review = reviewByKey.get(key);
        const tolerance = toleranceByBranch.get(balance.branchId) ?? DEFAULT_REVIEW_TOLERANCE;
        if (review && isReviewStillValid({ ...review, effectivePrice: price, effectiveCost: cost, reviewCostTolerancePercent: tolerance })) continue;
      }
      const marginSeverity = severityForMargin(margin, minMargin);
      const { severity, confidenceScore } = marginDecisionSeverity(isBelowCost, marginSeverity, isTopMover, 0.82);
      const suggestion = calculatePricingSuggestion({
        mode: "ADVANCED",
        baseCost: cost,
        includeTaxInCost: false,
        monthlyOperatingExpenses: policy.categoryPolicy.monthlyExpenseAllocation,
        categoryMonthlyUnits: policy.categoryPolicy.estimatedMonthlyUnits,
        estimatedMonthlyUnits: policy.categoryPolicy.estimatedMonthlyUnits,
        expenseAllocationScope: "CATEGORY",
        marginPercent: commercial.recommendedMarginPercent,
        minProfitAmount: commercial.recommendedMinProfitAmount,
        roundingRule: policy.categoryPolicy.roundingRule as any,
      });
      const suggestedPrice = suggestion.suggestedPrice;
      const priceSimulation = simulatePriceChange({
        currentPrice: price,
        cost,
        suggestedPrice,
        recentUnits: n(balance.quantityOnHand),
      });
      const unitLoss = unitLossForMarginDecision({ isBelowCost, price, cost, minMarginPercent: minMargin });
      const stockQty = n(balance.quantityOnHand);
      const suspicions = suspicionsByKey.get(key) ?? [];
      const costLooksWrong = suspicions.length > 0;
      decisions.push({
        category: "PRICING",
        severity,
        title: `Margen bajo: ${balance.product.sku} - ${balance.product.name}`,
        description: `${balance.branch.code} opera con margen efectivo de ${margin.toFixed(1)}%, por debajo de la politica (${minMargin.toFixed(1)}%).${soldAtPlaceholderNote}${isTopMover ? " Es uno de los productos que más se mueve (clase A)." : ""}`,
        recommendation: costLooksWrong
          ? "Costo dudoso: revisar antes de confiar en este margen."
          : isBelowCost
          ? "Precio efectivo debajo del costo efectivo: revisar costo/precio antes de vender."
          : "Validar costo reciente y recalcular precio con politica de categoria e inteligencia ABC-XYZ.",
        branchId: balance.branchId,
        productId: balance.productId,
        confidenceScore,
        // D.1.4 — un impacto calculado sobre un costo sospechoso no debe
        // sumar al total en riesgo (tray-service.ts ya excluye costLooksWrong).
        // A precio de relleno la pérdida ya ocurrió: cuenta lo vendido, no lo que queda en estante.
        impactAmount: costLooksWrong ? 0 : (soldAtPlaceholderNote ? soldAtPlaceholder : stockQty) * unitLoss,
        riskScore: riskScoreFor(severity, confidenceScore),
        proposedActionType: isBelowCost ? "REVIEW_PRICE_BELOW_COST" : "REVIEW_PRICE_MARGIN_POLICY",
        proposedActionJson: {
          productId: balance.productId,
          branchId: balance.branchId,
          currentPrice: price,
          suggestedPrice,
          reason: isBelowCost ? "PRICE_BELOW_EFFECTIVE_COST" : "LOW_MARGIN_POLICY",
          calculationSnapshot: suggestion,
        },
        evidenceJson: {
          price,
          effectivePrice: price,
          effectiveCost: cost,
          // G: explicit loss fields so UI can show per-unit and total exposure
          cost,
          currentPrice: price,
          suggestedPrice,
          unitLoss,
          stockAtRisk: stockQty,
          priceSource: effective.priceSource,
          costSource: effective.costSource,
          policyMinMarginPercent: minMargin,
          recommendedMarginPercent: commercial.recommendedMarginPercent,
          // D.1.4 — mismo tratamiento que REVIEW_BRANCH_COST_PRICE: costo
          // sospechoso (COST_EQUALS_PRICE, PACKAGE_AS_UNIT) excluye la fila
          // del total en riesgo y la marca para revisar antes de aplicar.
          costLooksWrong,
          costSuspicionMessage: suspicions[0]?.message ?? null,
          // Parte C.2 (prompt-completo-pendientes-2026-10.md) — el ajuste
          // CRUDO de la matriz ABC-XYZ (sin floor/clamp), para explicar
          // "30% meta + 20% por baja rotación (CZ) = 50%" sin recalcular.
          marginDelta: commercial.marginDelta,
          commercialClass: commercial.combinedClass,
          abcClass: commercial.abcClass,
          riskLevel: commercial.riskLevel,
          marginPct: margin.toFixed(1),
          // Alias — mismo nombre que usa COST_CHANGED_PRICE_STALE (§1.2),
          // para que la bandeja de precios (§1.3) lea un shape uniforme sin
          // ramificar por tipo de decisión.
          marginActual: Number(margin.toFixed(1)),
          marginObjetivo: policy.categoryPolicy.targetMarginPercent,
          stock: stockQty,
          priceSimulation,
          commercialActions: commercial.recommendedActions,
        },
        sourceJson: { detector: "pricing-detector" },
        fingerprintParts: ["pricing", "low-margin", balance.branchId, balance.productId],
      });

      if (suggestion.marketConflict?.hasConflict) {
        decisions.push({
          category: "PRICING",
          severity: "CRITICAL",
          title: `Producto no rentable bajo precio de mercado: ${balance.product.sku}`,
          description: "El precio minimo rentable supera el precio maximo de mercado configurado.",
          recommendation: "No stockear, vender bajo pedido, revisar proveedor o reducir flete/gasto asignado.",
          branchId: balance.branchId,
          productId: balance.productId,
          confidenceScore: 0.9,
          riskScore: riskScoreFor("CRITICAL", 0.9),
          proposedActionType: "PRODUCT_NOT_RENTABLE_UNDER_MARKET_PRICE",
          evidenceJson: { marketConflict: suggestion.marketConflict, calculationSnapshot: suggestion },
          sourceJson: { detector: "pricing-detector" },
          fingerprintParts: ["pricing", "market-conflict", balance.branchId, balance.productId],
        });
      }
    }
    // "Política CZ con stock" se quitó (2026-12-17): un producto CZ con existencias es lo normal mientras se acaba; eran 213 avisos sin nada que hacer.
  }

  const settingsByProduct = new Map<string, typeof branchSettings>();
  for (const setting of branchSettings) {
    if (!settingsByProduct.has(setting.productId)) settingsByProduct.set(setting.productId, []);
    settingsByProduct.get(setting.productId)!.push(setting);
  }

  for (const [productId, settings] of settingsByProduct) {
    const priced = settings.filter((s) => s.branchPrice !== null);
    if (priced.length < 2) continue;

    const prices = priced.map((s) => n(s.branchPrice));
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    if (min > 0 && max / min >= 1.25) {
      const product = priced[0].product;
      decisions.push({
        category: "PRICING",
        severity: "MEDIUM",
        title: `Precio inconsistente entre sucursales: ${product.sku}`,
        description: `${product.name} tiene precios por sucursal con diferencia mayor al 25%.`,
        recommendation: "Revisar si la diferencia es intencional o si debe alinearse por politica comercial.",
        productId,
        confidenceScore: 0.78,
        riskScore: riskScoreFor("MEDIUM", 0.78),
        proposedActionType: "REVIEW_BRANCH_PRICE_SETTINGS",
        evidenceJson: {
          minPrice: min,
          maxPrice: max,
          branches: priced.map((s) => ({ branch: s.branch.code, price: n(s.branchPrice) })),
        },
        sourceJson: { detector: "pricing-detector" },
        fingerprintParts: ["pricing", "branch-price-spread", productId],
      });
    }
  }

  for (const setting of branchSettings) {
    const key = `${setting.branchId}:${setting.productId}`;
    const effective = pricingByKey.get(key);
    if (!effective) continue;
    const price = n(effective.effectivePrice);
    const cost = effective.effectiveCost === null ? n(setting.branchCost) : n(effective.effectiveCost);
    if (cost > 0 && price > 0 && cost >= price && placeholderPriceNeedsReview(price, placeholderSoldByKey.get(key) ?? 0)) {
      const policy = policyByKey.get(key);
      const commercial = commercialByKey.get(key);
      const stockQty = n(balanceByKey.get(key)?.quantityOnHand);

      // A.1 (prompt-huecos-fase1-fase3-despliegue.md) — "actualizar precio
      // O REVISAR COSTO de sucursal": la causa más común de branchCost >=
      // price no es un producto mal preciado, es un costo mal tecleado (un
      // punto decimal corrido). El motor calcula fielmente un precio
      // sugerido absurdo sobre esa basura, y esa fila sube al tope de una
      // bandeja ordenada por impacto — a un checkbox de aplicarse. El
      // umbral 2× es deliberadamente grueso: busca errores de un orden de
      // magnitud, no costos levemente altos.
      const branchCostNum = n(setting.branchCost);
      const { referenceCost, referenceSource, costLooksWrong } = evaluateBranchCostAgainstReference({
        branchCost: branchCostNum,
        averageCost: setting.product.averageCost === null ? null : n(setting.product.averageCost),
        lastPurchaseCost: setting.product.lastPurchaseCost === null ? null : n(setting.product.lastPurchaseCost),
      });

      // 1.1 (prompt-motor-precios-lote-herencia-gobierno.md) — la bandeja
      // de precios necesita un suggestedPrice para poder aplicar esta
      // decisión con el mismo botón/código que REVIEW_PRICE_BELOW_COST.
      // Sin política/inteligencia comercial resuelta para el par, queda sin
      // proposedActionJson: informativa, no aplicable desde la bandeja.
      let proposedActionJson: Prisma.InputJsonValue | undefined;
      let suggestedPriceForBranchCost: number | null = null;
      if (policy && commercial) {
        const suggestion = calculatePricingSuggestion({
          mode: "ADVANCED",
          baseCost: cost,
          includeTaxInCost: false,
          monthlyOperatingExpenses: policy.categoryPolicy.monthlyExpenseAllocation,
          categoryMonthlyUnits: policy.categoryPolicy.estimatedMonthlyUnits,
          estimatedMonthlyUnits: policy.categoryPolicy.estimatedMonthlyUnits,
          expenseAllocationScope: "CATEGORY",
          marginPercent: commercial.recommendedMarginPercent,
          minProfitAmount: commercial.recommendedMinProfitAmount,
          roundingRule: policy.categoryPolicy.roundingRule as any,
        });
        suggestedPriceForBranchCost = suggestion.suggestedPrice;
        proposedActionJson = {
          productId: setting.productId,
          branchId: setting.branchId,
          currentPrice: price,
          suggestedPrice: suggestion.suggestedPrice,
          reason: "PRICE_BELOW_EFFECTIVE_COST",
          calculationSnapshot: suggestion,
        };
      }
      // prompt-precios-vigilancia-movimiento.md — "sobre todo lo que más
      // se mueve": mismo escalón de severidad/confianza que el resto del
      // detector para un producto clase A.
      const { severity: branchCostSeverity, confidenceScore: branchCostConfidence } = marginDecisionSeverity(cost > price, "HIGH", commercial?.abcClass === "A", 0.9);
      decisions.push({
        category: "PRICING",
        severity: branchCostSeverity,
        title: `Costo de sucursal supera precio: ${setting.product.sku}`,
        description: `${setting.branch.code} tiene costo ${cost.toFixed(2)} y precio ${price.toFixed(2)}.${commercial?.abcClass === "A" ? " Es uno de los productos que más se mueve (clase A)." : ""}`,
        recommendation: "Actualizar precio o revisar costo de sucursal antes de continuar ventas.",
        branchId: setting.branchId,
        productId: setting.productId,
        confidenceScore: branchCostConfidence,
        impactAmount: stockQty * Math.max(0, cost - price),
        riskScore: riskScoreFor(branchCostSeverity, branchCostConfidence),
        proposedActionType: "REVIEW_BRANCH_COST_PRICE",
        proposedActionJson,
        evidenceJson: {
          effectiveCost: cost,
          effectivePrice: price,
          priceSource: effective.priceSource,
          costSource: effective.costSource,
          suggestedPrice: suggestedPriceForBranchCost,
          stockAtRisk: stockQty,
          marginActual: Number(marginPct(price, cost).toFixed(1)),
          marginObjetivo: policy?.categoryPolicy.targetMarginPercent ?? null,
          // A.1 — costo sospechoso: branchCost es un override manual, sin la
          // trazabilidad a compras que sí tiene effectiveCost.
          branchCost: branchCostNum,
          referenceCost,
          costLooksWrong,
          referenceSource,
          abcClass: commercial?.abcClass ?? null,
        },
        sourceJson: { detector: "pricing-detector" },
        fingerprintParts: ["pricing", "branch-cost-above-price", setting.branchId, setting.productId],
      });
    }
  }

  // 1.2 (prompt-motor-precios-lote-herencia-gobierno.md) — la señal que
  // evita que un producto se venda meses al precio viejo después de una
  // compra que subió el costo: el costo se movió DESPUÉS de la última vez
  // que alguien fijó el precio de esta sucursal, o nunca se registró cuándo
  // se fijó pero sí hay un branchPrice puesto (mismo "ciego" que reporta el
  // script de la Fase 0).
  for (const setting of branchSettings) {
    const costUpdatedAt = setting.product.costUpdatedAt;
    if (!costUpdatedAt) continue;
    const branchPrice = setting.branchPrice === null ? null : n(setting.branchPrice);
    if (!isPriceStaleAgainstCost({ branchPrice, costUpdatedAt, lastPriceUpdateAt: setting.lastPriceUpdateAt, priceReviewedAt: setting.priceReviewedAt })) continue;

    const key = `${setting.branchId}:${setting.productId}`;
    const effective = pricingByKey.get(key);
    const policy = policyByKey.get(key);
    const commercial = commercialByKey.get(key);
    if (!effective || !policy || !commercial) continue;
    const cost = effective.effectiveCost === null ? n(setting.branchCost) : n(effective.effectiveCost);
    const price = n(effective.effectivePrice);
    if (cost <= 0 || price <= 0) continue;

    // Parte C.3 — misma revisión vigente que respeta REVIEW_PRICE_MARGIN_POLICY:
    // "lo mantuviste" sigue valiendo mientras el costo no se mueva más que la tolerancia.
    const tolerance = toleranceByBranch.get(setting.branchId) ?? DEFAULT_REVIEW_TOLERANCE;
    if (isReviewStillValid({
      priceReviewedAt: setting.priceReviewedAt,
      priceReviewedPrice: setting.priceReviewedPrice === null ? null : n(setting.priceReviewedPrice),
      priceReviewedCost: setting.priceReviewedCost === null ? null : n(setting.priceReviewedCost),
      effectivePrice: price,
      effectiveCost: cost,
      reviewCostTolerancePercent: tolerance,
    })) continue;

    const currentMargin = marginPct(price, cost);
    const minMargin = policy.categoryPolicy.minMarginPercent;
    const targetMargin = policy.categoryPolicy.targetMarginPercent;
    // No hay snapshot histórico del costo al momento en que se fijó el
    // precio, así que "el costo subió" se aproxima con el síntoma que sí es
    // verificable hoy: el margen efectivo actual ya cayó bajo el mínimo de
    // la política de categoría.
    const baseSeverity = currentMargin < minMargin ? "HIGH" : "MEDIUM";
    // prompt-precios-vigilancia-movimiento.md — "sobre todo lo que más se mueve".
    const { severity, confidenceScore } = escalateForTopMover(baseSeverity, commercial.abcClass === "A", 0.8);

    const suggestion = calculatePricingSuggestion({
      mode: "ADVANCED",
      baseCost: cost,
      includeTaxInCost: false,
      monthlyOperatingExpenses: policy.categoryPolicy.monthlyExpenseAllocation,
      categoryMonthlyUnits: policy.categoryPolicy.estimatedMonthlyUnits,
      estimatedMonthlyUnits: policy.categoryPolicy.estimatedMonthlyUnits,
      expenseAllocationScope: "CATEGORY",
      marginPercent: commercial.recommendedMarginPercent,
      minProfitAmount: commercial.recommendedMinProfitAmount,
      roundingRule: policy.categoryPolicy.roundingRule as any,
    });
    const suggestedPrice = suggestion.suggestedPrice;
    const stockQty = n(balanceByKey.get(key)?.quantityOnHand);
    // impactAmount en córdobas: la brecha de margen (esperado − actual, en
    // puntos porcentuales) convertida a córdobas por unidad al precio
    // actual, multiplicada por el stock en riesgo — mismo principio de
    // "stock x pérdida unitaria en córdobas" que el resto del detector.
    const marginGapPercent = Math.max(0, targetMargin - currentMargin);
    const unitImpact = price * (marginGapPercent / 100);
    // D.1.4 — mismo criterio que el bloque de margen bajo: un costo
    // sospechoso excluye esta fila del total en riesgo.
    const staleSuspicions = suspicionsByKey.get(key) ?? [];
    const staleCostLooksWrong = staleSuspicions.length > 0;

    decisions.push({
      category: "PRICING",
      severity,
      title: `Costo actualizado, precio sin tocar: ${setting.product.sku} - ${setting.product.name}`,
      // Parte C.3 — si había una revisión ("mantener precio") que ya no
      // cubre el costo de hoy (por eso llegamos acá pese a isReviewStillValid),
      // decirlo con el antes/después del costo en vez del genérico de siempre.
      description: setting.priceReviewedAt && setting.priceReviewedCost !== null
        ? `${setting.branch.code}: lo mantuviste en C$ ${n(setting.priceReviewedPrice).toFixed(2)} el ${setting.priceReviewedAt.toISOString().slice(0, 10)}; el costo pasó de C$ ${n(setting.priceReviewedCost).toFixed(2)} a C$ ${cost.toFixed(2)}. Margen efectivo hoy: ${currentMargin.toFixed(1)}%.${commercial.abcClass === "A" ? " Es uno de los productos que más se mueve (clase A)." : ""}`
        : `${setting.branch.code}: el costo cambió el ${costUpdatedAt.toISOString().slice(0, 10)}${setting.lastPriceUpdateAt ? `, después de la última actualización de precio (${setting.lastPriceUpdateAt.toISOString().slice(0, 10)})` : " y este precio nunca registró cuándo se fijó"}. Margen efectivo hoy: ${currentMargin.toFixed(1)}%.${commercial.abcClass === "A" ? " Es uno de los productos que más se mueve (clase A)." : ""}`,
      recommendation: staleCostLooksWrong ? "Costo dudoso: revisar antes de confiar en este margen." : "Recalcular el precio con el costo actual y aplicar la sugerencia.",
      branchId: setting.branchId,
      productId: setting.productId,
      confidenceScore,
      impactAmount: staleCostLooksWrong ? 0 : stockQty * unitImpact,
      riskScore: riskScoreFor(severity, confidenceScore),
      proposedActionType: "COST_CHANGED_PRICE_STALE",
      proposedActionJson: {
        productId: setting.productId,
        branchId: setting.branchId,
        currentPrice: price,
        suggestedPrice,
        reason: "COST_CHANGED_PRICE_STALE",
        calculationSnapshot: suggestion,
      },
      evidenceJson: {
        price,
        effectivePrice: price,
        effectiveCost: cost,
        cost,
        currentPrice: price,
        suggestedPrice,
        costUpdatedAt: costUpdatedAt.toISOString(),
        lastPriceUpdateAt: setting.lastPriceUpdateAt ? setting.lastPriceUpdateAt.toISOString() : null,
        marginActual: Number(currentMargin.toFixed(1)),
        marginObjetivo: targetMargin,
        policyMinMarginPercent: minMargin,
        priceSource: effective.priceSource,
        costSource: effective.costSource,
        // Parte C.2 — mismo campo que REVIEW_PRICE_MARGIN_POLICY, para un
        // desglose uniforme del sugerido sin ramificar por tipo de decisión.
        marginDelta: commercial.marginDelta,
        commercialClass: commercial.combinedClass,
        abcClass: commercial.abcClass,
        stockAtRisk: stockQty,
        costLooksWrong: staleCostLooksWrong,
        costSuspicionMessage: staleSuspicions[0]?.message ?? null,
      },
      sourceJson: { detector: "pricing-detector" },
      fingerprintParts: ["pricing", "cost-stale", setting.branchId, setting.productId],
    });
  }

  const { rows: suspiciousCalculations, truncated: calcsTruncated } = await paginateAll(
    (cursor) => prisma.productPricing.findMany({
      where: {
        ...(ctx.branchId ? { branchId: ctx.branchId } : {}),
        totalMonthlyExpenses: { gte: 5000 },
        estimatedMonthlyUnits: { lt: 50 },
      },
      include: {
        branch: { select: { id: true, code: true, name: true } },
        product: { select: { id: true, sku: true, name: true } },
      },
      orderBy: { id: "asc" },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),
    (row) => row.id,
    { pageSize: 500, deadlineAt: readDeadline(0.2) },
  );
  if (calcsTruncated) ctx.markTruncated("pricing:productPricing");

  for (const calculation of suspiciousCalculations) {
    const purchaseCost = n(calculation.purchaseCost);
    const operatingExpensePerUnit = n(calculation.operatingExpensePerUnit);
    if (purchaseCost <= 0 || operatingExpensePerUnit <= purchaseCost * 5) continue;
    decisions.push({
      category: "PRICING",
      severity: "HIGH",
      title: `Prorrateo sospechoso: ${calculation.product.sku}`,
      description: "Posible mezcla de gasto global con unidades de producto. El precio sugerido puede estar inflado.",
      recommendation: "Recalcular usando ambito CATEGORY o gasto manual por unidad.",
      branchId: calculation.branchId,
      productId: calculation.productId,
      confidenceScore: 0.86,
      riskScore: riskScoreFor("HIGH", 0.86),
      proposedActionType: "PRICING_SCOPE_MISCONFIGURATION",
      evidenceJson: {
        totalMonthlyExpenses: n(calculation.totalMonthlyExpenses),
        estimatedMonthlyUnits: n(calculation.estimatedMonthlyUnits),
        purchaseCost,
        operatingExpensePerUnit,
        suggestedPrice: n(calculation.suggestedPrice),
        calculatedAt: calculation.calculatedAt.toISOString(),
      },
      sourceJson: { detector: "pricing-detector" },
      // Sin calculation.id: cada recálculo de precio generaba un fingerprint
      // nuevo y por tanto una decisión duplicada del mismo producto.
      fingerprintParts: ["pricing", "scope-misconfiguration", calculation.branchId, calculation.productId],
    });
  }

  // prompt-costos-precios-fusion.md §2.3/§5 — coherencia de costo/precio en
  // FUSIONES: COST_BASIS_CONFLICT, PRICE_BASIS_CONFLICT, PLACEHOLDER_COST y
  // el extremo ALTO de MARGIN_OUTLIER. Los dos bloques de arriba (balance-
  // por-balance, setting-por-setting) ya cubren margen bajo/costo>=precio,
  // pero solo para productos con su PROPIA fila de InventoryBalance o
  // BranchProductSetting — un miembro derivado sin override (sin fila
  // propia de ninguna de las dos) nunca pasa por ninguno de los dos loops.
  // checkStockGroupPricingHealth sí cubre TODOS los miembros de cada grupo,
  // vía el mismo motor (getEffectiveProductPricingBatch) — es la única
  // manera de que Brain vea el override desviado que "no rompe nada
  // visible" (el caso piedrín) o el costo de relleno del canónico.
  const { rows: activeGroups, truncated: groupsTruncated } = await paginateAll(
    (cursor) => prisma.productStockGroup.findMany({
      where: { isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { id: "asc" },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    }),
    (row) => row.id,
    { pageSize: 500, deadlineAt: readDeadline(0.1) },
  );
  if (groupsTruncated) ctx.markTruncated("pricing:productStockGroup");
  const severityForFusionIssue = (kind: FusionPricingIssueKind) =>
    kind === "UNSELLABLE" || kind === "COST_BASIS_CONFLICT" || kind === "PLACEHOLDER_COST" ? "HIGH" : "MEDIUM";
  const titleForFusionIssue = (kind: FusionPricingIssueKind) =>
    kind === "UNSELLABLE" ? "Fusion invendible" : kind === "COST_BASIS_CONFLICT" ? "Costo inconsistente en fusion" : kind === "PRICE_BASIS_CONFLICT" ? "Precio inconsistente en fusion" : kind === "PLACEHOLDER_COST" ? "Costo de relleno en fusion" : "Margen atipico en fusion";
  const recommendationForFusionIssue = (kind: FusionPricingIssueKind) =>
    kind === "UNSELLABLE"
      ? "El guard ya bloquea la venta en el mostrador — corregir costo o precio del canonico."
      : kind === "PLACEHOLDER_COST"
        ? "Corregir el costo del producto canonico con un valor real de adquisicion (no 0 ni 1.00)."
        : kind === "COST_BASIS_CONFLICT"
          ? "Los campos de costo propios de los miembros derivados quedaron obsoletos (ya no se leen para vender) — limpiarlos evita confusion en reportes."
          : kind === "PRICE_BASIS_CONFLICT"
            ? "Revisar si el override de precio es intencional; si no, alinearlo al precio implicito de fusion (canonico x factor)."
            : "Revisar el costo: un margen fuera de rango casi siempre significa un costo de relleno, no un producto genuinamente asi de rentable.";

  for (const group of activeGroups) {
    const health = await checkStockGroupPricingHealth(prisma, {
      stockGroupId: group.id,
      branchIds: ctx.branchId ? [ctx.branchId] : undefined,
    });
    for (const issue of health.issues) {
      const severity = severityForFusionIssue(issue.kind);
      decisions.push({
        category: "PRICING",
        severity,
        title: `${titleForFusionIssue(issue.kind)}: ${group.code}`,
        description: `${group.name}: ${issue.detail}`,
        recommendation: recommendationForFusionIssue(issue.kind),
        branchId: issue.branchId,
        // COST_BASIS_CONFLICT / PRICE_BASIS_CONFLICT implican varios miembros — su
        // productId es una lista "id1, id2", no un producto único.
        productId: issue.productId.includes(",") ? undefined : issue.productId,
        confidenceScore: 0.8,
        riskScore: riskScoreFor(severity, 0.8),
        proposedActionType: `REVIEW_FUSION_${issue.kind}`,
        evidenceJson: { stockGroupId: group.id, stockGroupCode: group.code, ...issue },
        sourceJson: { detector: "pricing-detector", checker: "checkStockGroupPricingHealth" },
        fingerprintParts: ["pricing", "fusion-coherence", issue.kind, group.id, issue.branchId, issue.productId],
      });
    }
  }

  return decisions;
}
