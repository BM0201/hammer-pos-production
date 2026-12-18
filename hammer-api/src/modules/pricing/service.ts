import { CashMovementType, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { OUTSIDE_OPERATION_CATEGORIES } from "@/modules/finance/expense-groups";
import { logAuditEvent } from "@/modules/audit/service";
import { calculatePricingSuggestion, calculateSuggestedPrice, type PricingSuggestionInput, type SuggestedPriceResult } from "./calculator";
import type { ApplyPricingInput, CreateExpenseInput, UpdateExpenseInput, UpsertPricingConfigInput } from "./validators";
import { getEffectiveProductPricing } from "@/modules/catalog/effective-pricing";
import { resolvePolicyForProduct } from "@/modules/pricing/category-policy-service";
import { buildCommercialIntelligenceForProduct } from "@/modules/pricing/commercial-intelligence";
import { getActiveCashSession, syncCashSessionSnapshotTx, userCanOperateCashSessionTx } from "@/modules/cash-session/service";
import { setBranchPriceTx } from "@/modules/pricing/branch-price-exception-service";
import { conceptMatchesCategory } from "@/modules/pricing/expense-kind";

/* ══════════════════════════════════════════════════════
 *  OPERATING EXPENSES
 * ══════════════════════════════════════════════════════ */

export type CreateOperatingExpenseOptions = {
  /**
   * Cuando es true, además de registrar el gasto se genera automáticamente un
   * CashMovement (EXPENSE_OUT) en la caja abierta de la sucursal y se enlaza al
   * gasto. Así el gasto cuenta como "gasto real pagado" y mueve el % ejecutado
   * del presupuesto (antes el gasto solo alimentaba el presupuesto y jamás se
   * reflejaba como egreso real). Si no hay caja abierta, el gasto se crea igual
   * pero sin egreso de caja (cashApplied=false, reason=NO_OPEN_SESSION).
   */
  registerCashMovement?: boolean;
  /** Camión al que corresponde el gasto (pagos del camión desde Camiones). */
  truckId?: string | null;
};

export type CreateOperatingExpenseResult = Prisma.OperatingExpenseGetPayload<{}> & {
  cashApplied: boolean;
  cashReason?: string;
};

export async function createOperatingExpense(
  input: CreateExpenseInput,
  actorUserId: string,
  options: CreateOperatingExpenseOptions = {},
): Promise<CreateOperatingExpenseResult> {
  // prompt-caja-gastos-pos-cobro.md Commit 1 — "Otro gasto" ya no cae directo
  // en OTHER sin más: si de verdad no encaja en ninguna categoría real, la
  // descripción tiene que explicar qué fue (mínimo 10 caracteres), no un
  // "Otro" vacío que nadie puede auditar después.
  if (input.category === "OTHER" && input.description.trim().length < 10) {
    throw new Error("VALIDATION_ERROR: describe qué fue el gasto (mínimo 10 caracteres) cuando no encaja en ninguna categoría.");
  }

  if (input.conceptId) {
    const concept = await prisma.expenseConcept.findUnique({ where: { id: input.conceptId }, select: { category: true } });
    if (!concept || !conceptMatchesCategory(concept.category, input.category)) {
      throw new Error("VALIDATION_ERROR: el concepto no corresponde a esa categoría.");
    }
  }

  const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : new Date();
  const now = new Date();

  // prompt-gastos-semana-quincena.md Fase 1 — registerCashMovement:true es
  // SIEMPRE "estoy pagando esto hoy" (lo dispara /api/branch/expenses, que
  // lo manda incondicional): PAID, con effectiveTo=effectiveFrom sin
  // importar qué haya mandado el caller — un gasto pagado nunca es un rango
  // de vigencia mensual, aunque no haya caja abierta para descontarlo.
  const kindFields = options.registerCashMovement
    ? { kind: "PAID" as const, effectiveTo: effectiveFrom, paidAt: now }
    : { kind: "RECURRING" as const, effectiveTo: input.effectiveTo ? new Date(input.effectiveTo) : null, paidAt: null };

  const baseData = {
    branchId: input.branchId,
    category: input.category as any,
    description: input.description,
    amount: new Prisma.Decimal(input.amount),
    effectiveFrom,
    createdByUserId: actorUserId,
    conceptId: input.conceptId ?? null,
    payee: input.payee ?? null,
    receiptNumber: input.receiptNumber ?? null,
    receiptPhotoUrl: input.receiptPhotoUrl ?? null,
    truckId: options.truckId ?? null,
    ...kindFields,
  };

  // Camino simple (presupuesto): sin egreso de caja.
  if (!options.registerCashMovement) {
    const expense = await prisma.operatingExpense.create({ data: baseData });
    await auditExpenseCreated(actorUserId, input, expense.id, false);
    return { ...expense, cashApplied: false };
  }

  // Camino con egreso real: intenta descontar de la caja abierta de la sucursal.
  const activeSession = await getActiveCashSession({ branchId: input.branchId });
  if (!activeSession) {
    const expense = await prisma.operatingExpense.create({ data: baseData });
    await auditExpenseCreated(actorUserId, input, expense.id, false);
    return { ...expense, cashApplied: false, cashReason: "NO_OPEN_SESSION" };
  }

  const result = await prisma.$transaction(async (tx) => {
    // Auditoría 2026-07-22 (ALTO Finanzas): registrar un gasto con salida de
    // caja no validaba que el actor fuera el operador asignado de esa sesión
    // — cualquier usuario autenticado podía generar un EXPENSE_OUT en la caja
    // de otro. Mismo guard ya usado en createCashMovement (cash-session/service.ts).
    if (!(await userCanOperateCashSessionTx(tx, {
      cashSessionId: activeSession.id,
      userId: actorUserId,
      branchId: input.branchId,
    }))) {
      throw new Error("CASH_SESSION_OPERATOR_REQUIRED");
    }

    const movement = await tx.cashMovement.create({
      data: {
        cashSessionId: activeSession.id,
        type: CashMovementType.EXPENSE_OUT,
        amount: new Prisma.Decimal(input.amount),
        reason: input.description,
        createdByUserId: actorUserId,
      },
    });

    const expense = await tx.operatingExpense.create({
      data: { ...baseData, cashMovementId: movement.id },
    });

    // Recalcula el efectivo esperado de la sesión tras el egreso.
    await syncCashSessionSnapshotTx(tx, activeSession.id);

    return { expense, movementId: movement.id };
  });

  await auditExpenseCreated(actorUserId, input, result.expense.id, true, result.movementId);
  return { ...result.expense, cashApplied: true };
}

async function auditExpenseCreated(
  actorUserId: string,
  input: CreateExpenseInput,
  expenseId: string,
  cashApplied: boolean,
  cashMovementId?: string,
) {
  await logAuditEvent({
    actorUserId,
    branchId: input.branchId,
    module: "expenses",
    action: "EXPENSE_CREATED",
    entityType: "OperatingExpense",
    entityId: expenseId,
    metadataJson: {
      category: input.category,
      description: input.description,
      amount: input.amount,
      cashApplied,
      ...(cashMovementId ? { cashMovementId } : {}),
    },
  });
}

export async function updateOperatingExpense(
  id: string,
  input: UpdateExpenseInput,
  actorUserId: string,
) {
  const existing = await prisma.operatingExpense.findUniqueOrThrow({ where: { id } });

  const data: Prisma.OperatingExpenseUpdateInput = {};
  if (input.category !== undefined) data.category = input.category as any;
  if (input.description !== undefined) data.description = input.description;
  if (input.amount !== undefined) data.amount = new Prisma.Decimal(input.amount);
  if (input.isActive !== undefined) data.isActive = input.isActive;
  if (input.effectiveFrom !== undefined) data.effectiveFrom = new Date(input.effectiveFrom);
  if (input.effectiveTo !== undefined) data.effectiveTo = input.effectiveTo ? new Date(input.effectiveTo) : null;

  const updated = await prisma.operatingExpense.update({ where: { id }, data });

  await logAuditEvent({
    actorUserId,
    branchId: existing.branchId,
    module: "expenses",
    action: "EXPENSE_UPDATED",
    entityType: "OperatingExpense",
    entityId: id,
    metadataJson: { changes: input },
  });

  return updated;
}

export async function deleteOperatingExpense(id: string, actorUserId: string) {
  const existing = await prisma.operatingExpense.findUniqueOrThrow({ where: { id } });

  // Soft delete
  await prisma.operatingExpense.update({
    where: { id },
    data: { isActive: false },
  });

  await logAuditEvent({
    actorUserId,
    branchId: existing.branchId,
    module: "expenses",
    action: "EXPENSE_DELETED",
    entityType: "OperatingExpense",
    entityId: id,
    metadataJson: { category: existing.category, amount: existing.amount.toString() },
  });
}

export async function listExpensesByBranch(
  branchId: string,
  opts?: { effectiveFromGte?: Date; effectiveFromLt?: Date },
) {
  return prisma.operatingExpense.findMany({
    where: {
      branchId,
      isActive: true,
      ...(opts?.effectiveFromGte || opts?.effectiveFromLt
        ? {
            effectiveFrom: {
              ...(opts.effectiveFromGte ? { gte: opts.effectiveFromGte } : {}),
              ...(opts.effectiveFromLt ? { lt: opts.effectiveFromLt } : {}),
            },
          }
        : {}),
    },
    include: { branch: { select: { id: true, code: true, name: true } } },
    orderBy: [{ category: "asc" }, { description: "asc" }],
  });
}

export async function getMonthlyExpensesByBranch(branchId: string, db: typeof prisma = prisma): Promise<Prisma.Decimal> {
  const expenses = await db.operatingExpense.findMany({
    where: {
      branchId,
      isActive: true,
      // prompt-gastos-semana-quincena.md Fase 1 — presupuesto mensual: RECURRING
      // (alquiler) y PAYROLL_SYNC (costo laboral del mes, siempre fue parte de
      // este total) cuentan; PAID (un gasto puntual pagado en caja) no — ese es
      // el bug de fondo (ver computeOperatingExpenses, finance/service.ts).
      kind: { not: "PAID" },
      // Equipo/mejoras y personal del dueño no son gasto del mes (expense-groups.ts).
      category: { notIn: [...OUTSIDE_OPERATION_CATEGORIES] },
      effectiveFrom: { lte: new Date() },
      OR: [
        { effectiveTo: null },
        { effectiveTo: { gte: new Date() } },
      ],
    },
    select: { amount: true },
  });

  return expenses.reduce(
    (sum, e) => sum.add(e.amount),
    new Prisma.Decimal(0),
  );
}

export async function getExpenseSummaryByBranch(branchId: string, db: typeof prisma = prisma) {
  // Mismo filtro de vigencia que getMonthlyExpensesByBranch: sin esto, un gasto
  // (en especial la sincronización automática de planilla, que crea un registro
  // nuevo por mes y nunca desactiva los anteriores) se sigue sumando para siempre
  // aunque su período ya haya terminado.
  const now = new Date();
  const expenses = await db.operatingExpense.findMany({
    where: {
      branchId,
      isActive: true,
      kind: { not: "PAID" },
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
    },
    include: { branch: { select: { id: true, code: true, name: true } } },
    orderBy: [{ category: "asc" }, { description: "asc" }],
  });

  const byCategory: Record<string, { total: number; count: number; items: typeof expenses }> = {};
  let grandTotal = 0;

  for (const exp of expenses) {
    const cat = exp.category;
    if (!byCategory[cat]) byCategory[cat] = { total: 0, count: 0, items: [] };
    const amount = Number(exp.amount);
    byCategory[cat].total += amount;
    byCategory[cat].count += 1;
    byCategory[cat].items.push(exp);
    grandTotal += amount;
  }

  return { byCategory, grandTotal, totalExpenses: expenses.length };
}

/**
 * Resumen consolidado de gastos operativos de TODAS las sucursales activas
 * (vista "Todas las sucursales" del manager — solo lectura, para análisis).
 * Un solo groupBy por sucursal+categoría, sin N+1.
 */
export async function getExpenseSummaryAllBranches(db: typeof prisma = prisma) {
  const now = new Date();
  const [grouped, branches] = await Promise.all([
    db.operatingExpense.groupBy({
      by: ["branchId", "category"],
      where: {
        isActive: true,
        kind: { not: "PAID" },
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
      },
      _sum: { amount: true },
    }),
    db.branch.findMany({
      where: { isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { code: "asc" },
    }),
  ]);

  const totalsByBranch = new Map<string, { byCategory: Record<string, number>; total: number }>();
  const totalsByCategory = new Map<string, number>();
  let grandTotal = 0;

  for (const row of grouped) {
    const amount = Number(row._sum.amount ?? 0);
    let entry = totalsByBranch.get(row.branchId);
    if (!entry) {
      entry = { byCategory: {}, total: 0 };
      totalsByBranch.set(row.branchId, entry);
    }
    entry.byCategory[row.category] = Math.round(((entry.byCategory[row.category] ?? 0) + amount) * 100) / 100;
    entry.total += amount;
    totalsByCategory.set(row.category, (totalsByCategory.get(row.category) ?? 0) + amount);
    grandTotal += amount;
  }

  const topCategory =
    [...totalsByCategory.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  const byBranch = branches
    .map((b) => {
      const entry = totalsByBranch.get(b.id);
      return {
        branchId: b.id,
        branchCode: b.code,
        branchName: b.name,
        byCategory: entry?.byCategory ?? {},
        total: Math.round((entry?.total ?? 0) * 100) / 100,
      };
    })
    .sort((a, b) => b.total - a.total);

  return {
    grandTotal: Math.round(grandTotal * 100) / 100,
    branchesWithExpenses: byBranch.filter((b) => b.total > 0).length,
    totalBranches: branches.length,
    topCategory,
    byBranch,
  };
}

/* ══════════════════════════════════════════════════════
 *  PRICING CONFIGURATION
 * ══════════════════════════════════════════════════════ */

export async function upsertPricingConfig(
  input: UpsertPricingConfigInput,
  actorUserId: string,
) {
  // Parte C.3 — los 5 campos nuevos son opcionales en el schema (compat con
  // callers viejos que no los mandan); solo se tocan cuando vienen, para no
  // pisar un valor ya configurado con undefined en cada guardado del
  // formulario viejo (margen/unidades/prorrateo).
  const newFields = {
    ...(input.alertMinMarginPercent !== undefined ? { alertMinMarginPercent: new Prisma.Decimal(input.alertMinMarginPercent) } : {}),
    ...(input.targetMarginPercent !== undefined ? { targetMarginPercent: new Prisma.Decimal(input.targetMarginPercent) } : {}),
    ...(input.reviewCostTolerancePercent !== undefined ? { reviewCostTolerancePercent: new Prisma.Decimal(input.reviewCostTolerancePercent) } : {}),
    ...(input.abcXyzAdjustmentEnabled !== undefined ? { abcXyzAdjustmentEnabled: input.abcXyzAdjustmentEnabled } : {}),
    ...(input.abcXyzMarginDeltaJson !== undefined ? { abcXyzMarginDeltaJson: input.abcXyzMarginDeltaJson === null ? Prisma.JsonNull : input.abcXyzMarginDeltaJson } : {}),
  };
  const config = await prisma.pricingConfig.upsert({
    where: { branchId: input.branchId },
    create: {
      branchId: input.branchId,
      desiredMarginPercent: new Prisma.Decimal(input.desiredMarginPercent),
      prorationMethod: (input.prorationMethod ?? "BY_QUANTITY") as any,
      estimatedMonthlyUnits: new Prisma.Decimal(input.estimatedMonthlyUnits),
      updatedByUserId: actorUserId,
      ...newFields,
    },
    update: {
      desiredMarginPercent: new Prisma.Decimal(input.desiredMarginPercent),
      ...(input.prorationMethod ? { prorationMethod: input.prorationMethod as any } : {}),
      estimatedMonthlyUnits: new Prisma.Decimal(input.estimatedMonthlyUnits),
      updatedByUserId: actorUserId,
      ...newFields,
    },
  });

  await logAuditEvent({
    actorUserId,
    branchId: input.branchId,
    module: "pricing",
    action: "PRICING_CONFIG_UPDATED",
    entityType: "PricingConfig",
    entityId: config.id,
    metadataJson: {
      desiredMarginPercent: input.desiredMarginPercent,
      estimatedMonthlyUnits: input.estimatedMonthlyUnits,
      prorationMethod: input.prorationMethod,
      alertMinMarginPercent: input.alertMinMarginPercent,
      targetMarginPercent: input.targetMarginPercent,
      reviewCostTolerancePercent: input.reviewCostTolerancePercent,
      abcXyzAdjustmentEnabled: input.abcXyzAdjustmentEnabled,
    },
  });

  return config;
}

export async function getPricingConfig(branchId: string) {
  return prisma.pricingConfig.findUnique({
    where: { branchId },
    include: { branch: { select: { id: true, code: true, name: true } } },
  });
}

export async function listAllPricingConfigs() {
  return prisma.pricingConfig.findMany({
    include: { branch: { select: { id: true, code: true, name: true } } },
    orderBy: { branch: { name: "asc" } },
  });
}

/* ══════════════════════════════════════════════════════
 *  SUGGESTED PRICE CALCULATION
 * ══════════════════════════════════════════════════════ */

export async function calculateSuggestedPriceForProduct(params: {
  branchId: string;
  purchaseCostPerUnit: number;
  productId?: string;
  actorUserId?: string;
}): Promise<SuggestedPriceResult & { configExists: boolean }> {
  const config = await getPricingConfig(params.branchId);

  // If no config, use defaults
  const marginPercent = config
    ? config.desiredMarginPercent
    : new Prisma.Decimal(30);
  const estimatedUnits = config
    ? config.estimatedMonthlyUnits
    : new Prisma.Decimal(1000);

  const totalMonthlyExpenses = await getMonthlyExpensesByBranch(params.branchId);

  const result = calculateSuggestedPrice({
    purchaseCostPerUnit: new Prisma.Decimal(params.purchaseCostPerUnit),
    totalMonthlyExpenses,
    estimatedMonthlyUnits: estimatedUnits,
    desiredMarginPercent: marginPercent,
  });

  // Save to history if productId is provided
  if (params.productId) {
    await prisma.productPricing.create({
      data: {
        productId: params.productId,
        branchId: params.branchId,
        purchaseCost: result.purchaseCost,
        operatingExpensePerUnit: result.operatingExpensePerUnit,
        totalCostPerUnit: result.totalCostPerUnit,
        marginPercent: result.marginPercent,
        suggestedPrice: result.suggestedPrice,
        totalMonthlyExpenses: result.totalMonthlyExpenses,
        estimatedMonthlyUnits: result.estimatedMonthlyUnits,
        calculatedByUserId: params.actorUserId,
      },
    });
  }

  return { ...result, configExists: !!config };
}

export async function calculatePricingSuggestionForBranch(params: PricingSuggestionInput & {
  branchId?: string;
  productId?: string;
  actorUserId?: string;
  useCategoryPolicy?: boolean;
  forcePolicyValues?: boolean;
  useCommercialIntelligence?: boolean;
  forceCommercialValues?: boolean;
}) {
  let configExists = false;
  let monthlyOperatingExpenses = params.monthlyOperatingExpenses;
  let estimatedMonthlyUnits = params.estimatedMonthlyUnits;
  let marginPercent = params.marginPercent;
  let prorateMethod = params.prorateMethod;
  let expenseAllocationScope = params.expenseAllocationScope;
  let branchMonthlyUnits = params.branchMonthlyUnits;
  let categoryMonthlyUnits = params.categoryMonthlyUnits;
  let productMonthlyUnits = params.productMonthlyUnits;
  const serviceWarnings: string[] = [];
  let policyApplied = false;
  let policySource: "CATEGORY" | "VIRTUAL_DEFAULT" | undefined;
  let categoryPolicySnapshot: Awaited<ReturnType<typeof resolvePolicyForProduct>>["categoryPolicy"] | undefined;
  let commercialIntelligenceApplied = false;
  let commercialIntelligenceSnapshot: Awaited<ReturnType<typeof buildCommercialIntelligenceForProduct>> | undefined;

  if (params.useCategoryPolicy && params.branchId && params.productId) {
    const resolved = await resolvePolicyForProduct({ branchId: params.branchId, productId: params.productId });
    categoryPolicySnapshot = resolved.categoryPolicy;
    policyApplied = true;
    policySource = categoryPolicySnapshot.isVirtualDefault ? "VIRTUAL_DEFAULT" : "CATEGORY";
    const force = params.forcePolicyValues === true;
    if (force || expenseAllocationScope === undefined) expenseAllocationScope = "CATEGORY";
    if (force || marginPercent === undefined) marginPercent = categoryPolicySnapshot.targetMarginPercent;
    if (force || params.minProfitAmount === undefined) params.minProfitAmount = categoryPolicySnapshot.minProfitAmount;
    if (force || monthlyOperatingExpenses === undefined) monthlyOperatingExpenses = categoryPolicySnapshot.monthlyExpenseAllocation;
    if (force || categoryMonthlyUnits === undefined) categoryMonthlyUnits = categoryPolicySnapshot.estimatedMonthlyUnits;
    if (force || estimatedMonthlyUnits === undefined) estimatedMonthlyUnits = categoryPolicySnapshot.estimatedMonthlyUnits;
    if (force || params.estimatedMonthlySalesValue === undefined) params.estimatedMonthlySalesValue = categoryPolicySnapshot.estimatedMonthlySalesValue ?? undefined;
    if (force || params.roundingRule === undefined) params.roundingRule = categoryPolicySnapshot.roundingRule as any;
    serviceWarnings.push("La politica de categoria usa gasto asignado a categoria, no gasto total de sucursal.");
  }

  if (params.branchId) {
    const config = await getPricingConfig(params.branchId);
    configExists = Boolean(config);
    monthlyOperatingExpenses ??= await getMonthlyExpensesByBranch(params.branchId);
    estimatedMonthlyUnits ??= config?.estimatedMonthlyUnits ?? new Prisma.Decimal(1000);
    marginPercent ??= config?.desiredMarginPercent ?? new Prisma.Decimal(30);
    prorateMethod ??= (config?.prorationMethod as "BY_QUANTITY" | "BY_VALUE" | undefined) ?? "BY_QUANTITY";
  }

  if (params.useCommercialIntelligence && params.branchId && params.productId) {
    commercialIntelligenceSnapshot = await buildCommercialIntelligenceForProduct({
      branchId: params.branchId,
      productId: params.productId,
    });
    commercialIntelligenceApplied = true;
    const force = params.forceCommercialValues === true;
    if (force || params.marginPercent === undefined) marginPercent = commercialIntelligenceSnapshot.recommendedMarginPercent;
    if (force || params.minProfitAmount === undefined) params.minProfitAmount = commercialIntelligenceSnapshot.recommendedMinProfitAmount;
    if (!expenseAllocationScope) {
      expenseAllocationScope = ["CZ", "BZ", "CY"].includes(commercialIntelligenceSnapshot.combinedClass) ? "CATEGORY" : "BRANCH";
    }
    if (commercialIntelligenceSnapshot.combinedClass === "CZ" && expenseAllocationScope === "PRODUCT") {
      serviceWarnings.push("Producto CZ: evita prorratear como stock normal con gasto global; considera categoria, manual por unidad o bajo pedido.");
    }
  }

  const result = calculatePricingSuggestion({
    ...params,
    monthlyOperatingExpenses: monthlyOperatingExpenses ?? 0,
    estimatedMonthlyUnits: estimatedMonthlyUnits ?? 1,
    branchMonthlyUnits,
    categoryMonthlyUnits,
    productMonthlyUnits,
    expenseAllocationScope,
    marginPercent,
    prorateMethod,
    abcClass: commercialIntelligenceSnapshot?.abcClass ?? null,
  });
  result.warnings.push(...serviceWarnings);
  result.scopeWarnings.push(...serviceWarnings);

  if (params.branchId && params.productId) {
    await prisma.productPricing.create({
      data: {
        productId: params.productId,
        branchId: params.branchId,
        purchaseCost: result.baseCost,
        operatingExpensePerUnit: result.operatingExpensePerUnit,
        totalCostPerUnit: result.totalInternalCost,
        marginPercent: result.marginPercent,
        suggestedPrice: result.suggestedPrice,
        totalMonthlyExpenses: result.monthlyOperatingExpenses,
        estimatedMonthlyUnits: result.estimatedMonthlyUnits,
        calculatedByUserId: params.actorUserId,
      },
    });
  }

  return {
    ...result,
    configExists,
    policyApplied,
    policySource,
    categoryPolicySnapshot,
    commercialIntelligenceApplied,
    commercialIntelligenceSnapshot,
  };
}

export async function getProductPricingContext(input: { productId: string; branchId: string }) {
  const product = await prisma.product.findUniqueOrThrow({
    where: { id: input.productId },
    select: { id: true, sku: true, name: true, categoryId: true, category: { select: { name: true } } },
  });
  const pricing = await getEffectiveProductPricing(prisma, input);
  const policy = await resolvePolicyForProduct(input);
  const commercialIntelligence = await buildCommercialIntelligenceForProduct(input);

  return {
    productId: product.id,
    branchId: input.branchId,
    sku: product.sku,
    name: product.name,
    categoryId: product.categoryId,
    categoryName: product.category.name,
    standardSalePrice: Number(pricing.standardSalePrice),
    branchPrice: pricing.branchPrice === null ? null : Number(pricing.branchPrice),
    effectivePrice: pricing.effectivePrice === null ? null : Number(pricing.effectivePrice),
    priceSource: pricing.priceSource,
    branchCost: pricing.branchCost === null ? null : Number(pricing.branchCost),
    weightedAverageCost: pricing.weightedAverageCost === null ? null : Number(pricing.weightedAverageCost),
    effectiveCost: pricing.effectiveCost === null ? null : Number(pricing.effectiveCost),
    costSource: pricing.costSource,
    categoryPolicy: policy.categoryPolicy,
    commercialIntelligence,
  };
}

/**
 * Pura (sin DB) — valida que el precio se pueda aplicar (bloqueo por precio
 * bajo el costo interno / conflicto de mercado) y devuelve los warnings no
 * bloqueantes. Aislada para que la Fase 1 (aplicar desde la bandeja, en
 * lote — pricing/tray-service.ts) reuse EXACTAMENTE el mismo guard que el
 * apply individual: el bloqueo existe por una razón y aplicar en lote no lo
 * suspende.
 */
export function assertPriceApplicable(input: {
  suggestedPrice: number;
  minPrice?: number;
  maxPrice?: number | null;
  totalInternalCost?: number;
  canApplyPrice?: boolean;
  applyBlockReason?: string | null;
  calculationSnapshot?: unknown;
}): string[] {
  const warnings: string[] = [];
  const snapshot = input.calculationSnapshot;
  const snapshotRecord = snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
    ? snapshot as Record<string, any>
    : null;
  const snapshotBlockReason = typeof snapshotRecord?.applyBlockReason === "string"
    ? snapshotRecord.applyBlockReason
    : null;
  const snapshotCanApplyPrice = typeof snapshotRecord?.canApplyPrice === "boolean"
    ? snapshotRecord.canApplyPrice
    : undefined;
  const snapshotMarketConflictType = typeof snapshotRecord?.marketConflict?.type === "string"
    ? snapshotRecord.marketConflict.type
    : null;
  const blockReason = input.applyBlockReason ?? snapshotBlockReason ?? snapshotMarketConflictType;
  const cannotApply = input.canApplyPrice === false
    || snapshotCanApplyPrice === false
    || blockReason === "MARKET_MAX_BELOW_MIN_PRICE"
    || (input.minPrice !== undefined && input.maxPrice !== undefined && input.maxPrice !== null && input.maxPrice < input.minPrice)
    || (input.totalInternalCost !== undefined && input.suggestedPrice < input.totalInternalCost);

  if (cannotApply) {
    const error = new Error("PRICE_APPLICATION_BLOCKED");
    (error as any).details = {
      reason: blockReason ?? "PRICE_BELOW_PROFITABLE_MINIMUM",
      minPrice: input.minPrice ?? null,
      maxPrice: input.maxPrice ?? null,
      totalInternalCost: input.totalInternalCost ?? null,
      suggestedPrice: input.suggestedPrice,
    };
    throw error;
  }

  if (input.maxPrice !== undefined && input.maxPrice !== null && input.suggestedPrice > input.maxPrice) {
    warnings.push("El precio sugerido supera el precio maximo de mercado indicado.");
  }
  return warnings;
}

export type ApplyPriceBranchResult = {
  branchId: string;
  previousPrice: number | null;
  newPrice: number;
  applied: boolean;
  error?: string;
  /** El margen que ESTE precio produce con el costo y la política de ESTA sucursal — nunca el de la sucursal donde se calculó (§2.2). */
  marginPercent: number | null;
  minMarginPercent: number | null;
  belowMinMargin: boolean;
};

/**
 * Fase 2 — a qué sucursales aplica según applyScope. ALL_BRANCHES solo
 * activas: aplicar un precio a una sucursal deshabilitada no tiene efecto
 * de venta y ensucia el audit log con ruido. `db` genérico (mismo patrón
 * que listBranchPeopleForCashHandover/getLastDepositCutoff) para poder
 * probarla con un db en memoria.
 */
export async function resolveTargetBranchIds(db: Prisma.TransactionClient | typeof prisma, input: ApplyPricingInput): Promise<string[]> {
  if (input.applyScope === "BRANCH") return [input.branchId!];
  if (input.applyScope === "SELECTED_BRANCHES") return input.branchIds!;
  const branches = await db.branch.findMany({ where: { isActive: true }, select: { id: true } });
  return branches.map((b) => b.id);
}

/**
 * El bucle "aplicar en cada sucursal, que una falla no tumbe las demás",
 * extraído con `applyOneBranch` inyectable para poder probar la
 * ORQUESTACIÓN (aislamiento por sucursal, applied vs failed) sin abrir
 * transacciones reales — mismo principio de extracción que el resto de
 * este módulo.
 */
export async function applyPriceAcrossBranches(
  branchIds: string[],
  suggestedPrice: number,
  applyOneBranch: (branchId: string) => Promise<{ previousPrice: number | null; newPrice: number; marginPercent: number | null; minMarginPercent: number | null }>,
): Promise<{ results: ApplyPriceBranchResult[] }> {
  const results: ApplyPriceBranchResult[] = [];
  for (const branchId of branchIds) {
    try {
      // Una transacción POR SUCURSAL — que una falle no tumba las demás.
      const r = await applyOneBranch(branchId);
      results.push({
        branchId,
        previousPrice: r.previousPrice,
        newPrice: r.newPrice,
        applied: true,
        marginPercent: r.marginPercent,
        minMarginPercent: r.minMarginPercent,
        belowMinMargin: r.marginPercent !== null && r.minMarginPercent !== null && r.marginPercent < r.minMarginPercent,
      });
    } catch (error) {
      results.push({
        branchId,
        previousPrice: null,
        newPrice: suggestedPrice,
        applied: false,
        error: error instanceof Error ? error.message : "UNKNOWN_ERROR",
        marginPercent: null,
        minMarginPercent: null,
        belowMinMargin: false,
      });
    }
  }
  return { results };
}

/**
 * "aplicar un precio a varias sucursales" (Fase 2). CUIDADO: el
 * suggestedPrice viene calculado con los gastos/unidades de UNA sucursal —
 * aplicar el mismo número a las demás no recalcula un precio propio para
 * cada una (el motor de cálculo no se toca), pero SÍ reporta, por
 * sucursal, el margen real que ese número produce con SU costo y SU
 * política — nunca bloquea a las que quedan bajo su mínimo, solo las
 * marca para que la interfaz las muestre en ámbar.
 */
export async function marginForAppliedPrice(branchId: string, productId: string, suggestedPrice: number): Promise<{ marginPercent: number | null; minMarginPercent: number | null }> {
  try {
    const [effective, policy] = await Promise.all([
      getEffectiveProductPricing(prisma, { branchId, productId }),
      resolvePolicyForProduct({ branchId, productId }),
    ]);
    const cost = effective.effectiveCost === null ? null : Number(effective.effectiveCost);
    const minMarginPercent = Number(policy.categoryPolicy.minMarginPercent);
    const marginPercent = cost !== null && suggestedPrice > 0 ? ((suggestedPrice - cost) / suggestedPrice) * 100 : null;
    return { marginPercent, minMarginPercent };
  } catch {
    // Sin costo/política resoluble para esa sucursal, el margen informativo
    // queda en null — no impide aplicar (ni, en dryRun, previsualizar).
    return { marginPercent: null, minMarginPercent: null };
  }
}

export async function applySuggestedPrice(input: ApplyPricingInput & { actorUserId: string }): Promise<{ results: ApplyPriceBranchResult[] }> {
  const warnings = assertPriceApplicable(input);
  const branchIds = await resolveTargetBranchIds(prisma, input);

  return applyPriceAcrossBranches(branchIds, input.suggestedPrice, async (branchId) => {
    // dryRun (§2.3) — la previsualización antes de un apply irreversible en
    // la práctica: mismo cálculo de margen, sin escribir nada.
    if (input.dryRun) {
      const existing = await prisma.branchProductSetting.findUnique({
        where: { branchId_productId: { branchId, productId: input.productId } },
        select: { branchPrice: true },
      });
      const { marginPercent, minMarginPercent } = await marginForAppliedPrice(branchId, input.productId, input.suggestedPrice);
      return {
        previousPrice: existing?.branchPrice ? Number(existing.branchPrice) : null,
        newPrice: input.suggestedPrice,
        marginPercent,
        minMarginPercent,
      };
    }

    const applyResult = await prisma.$transaction((tx) => applySuggestedPriceTx(tx, input, branchId, warnings));
    const { marginPercent, minMarginPercent } = await marginForAppliedPrice(branchId, input.productId, input.suggestedPrice);
    return { previousPrice: applyResult.previousPrice, newPrice: applyResult.newPrice, marginPercent, minMarginPercent };
  });
}

/**
 * El cuerpo transaccional de applySuggestedPrice, separado del wrapper para
 * poder probarlo con un tx en memoria (mismo patrón que
 * sendCashOutToCustodyTx/postponeCashDepositTx) y para que la Fase 2
 * (aplicar a varias sucursales) pueda llamarlo una vez POR SUCURSAL dentro
 * de su propia transacción. Las validaciones de bloqueo (cannotApply) viven
 * en el wrapper porque no tocan `tx`.
 */
export async function applySuggestedPriceTx(
  tx: Prisma.TransactionClient,
  input: ApplyPricingInput & { actorUserId: string },
  branchId: string,
  warnings: string[],
) {
  const newPrice = new Prisma.Decimal(input.suggestedPrice);

  // Parte B (prompt-huecos-fase1-fase3-despliegue.md) — el único escritor
  // de branchPrice; branchPrice != null exige un motivo, así que este
  // camino (que trae snapshot completo y ya deja rastro en el audit log de
  // abajo) usa el `reason` que applyPricingSchema ya acepta, o "Precio
  // calculado" por defecto. "CALCULATED" lo distingue del editor manual
  // inline (catalog-inventory/service.ts, que escribe "MANUAL"). Sin
  // lastPriceUpdateAt/priceUpdatedByUserId, la Fase 1 no puede detectar
  // "el costo cambió y el precio no" — es la señal más valiosa de la
  // bandeja de precios.
  const { previousPrice } = await setBranchPriceTx(tx, {
    branchId,
    productId: input.productId,
    branchPrice: newPrice,
    exceptionReason: input.reason?.trim() || "Precio calculado",
    priceSource: "CALCULATED",
    actorUserId: input.actorUserId,
    origin: "calculadora",
  });
  // marginPercent es responsabilidad de este llamador, no de setBranchPriceTx
  // (que solo toca precio/excepción) — mismo valor que escribía antes.
  await tx.branchProductSetting.update({
    where: { branchId_productId: { branchId, productId: input.productId } },
    data: { marginPercent: input.marginPercent ?? null },
  });
  const priceSourceAfter: "BRANCH" = "BRANCH";

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId,
      module: "pricing",
      action: "PRICE_APPLIED",
      entityType: "Product",
      entityId: input.productId,
      metadataJson: {
        productId: input.productId,
        branchId,
        applyScope: input.applyScope,
        previousPrice: previousPrice?.toString() ?? null,
        newPrice: newPrice.toString(),
        minPrice: input.minPrice ?? null,
        maxPrice: input.maxPrice ?? null,
        totalInternalCost: input.totalInternalCost ?? null,
        effectiveCost: input.effectiveCost ?? null,
        marginPercent: input.marginPercent ?? null,
        grossMarginPercent: input.grossMarginPercent ?? null,
        markupPercent: input.markupPercent ?? null,
        roundingRule: input.roundingRule ?? null,
        reason: input.reason ?? null,
        warnings,
        calculationSnapshot: input.calculationSnapshot ?? null,
      } as Prisma.InputJsonValue,
    },
  });

  return {
    productId: input.productId,
    branchId,
    applyScope: input.applyScope,
    previousPrice: previousPrice === null ? null : Number(previousPrice),
    newPrice: Number(newPrice),
    priceSourceAfter,
    warnings,
  };
}
