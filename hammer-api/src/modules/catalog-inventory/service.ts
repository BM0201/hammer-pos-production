import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { formatDualStock } from "@/modules/inventory/unit-conversion";
import { getEffectiveProductPricing, getEffectiveProductPricingBatch, FUSION_PRICE_OVERRIDE_THRESHOLD, relativeDeviation } from "@/modules/catalog/effective-pricing";
import { assertPriceNotBelowCost } from "@/modules/pricing/price-guard";
import { setBranchPriceTx } from "@/modules/pricing/branch-price-exception-service";
import { buildProductSearchWhere, rankProductMatches } from "@/modules/catalog/product-search";
import type { CatalogInventoryQuery, UpdateBranchProductSettingInput, MassDeleteProductsInput } from "./validators";

const CRITICAL_STOCK_FALLBACK = 1;

function decimalToNumber(value: Prisma.Decimal | number | string | null | undefined) {
  if (value === null || value === undefined) return 0;
  return Number(value);
}

/**
 * Parte A (prompt-precios-vigentes-catalogo.md) — pura, exportada para test.
 * "Sin precio de verdad" es ni el general (standardSalePrice) ni el de
 * ninguna sucursal. Antes era `branchSettings.every((s) => branchPrice <= 0)`:
 * Array.every sobre un arreglo VACÍO da true, así que un producto sin
 * ninguna fila BranchProductSetting — el caso normal de un producto que
 * sigue el precio general en todas las sucursales — quedaba marcado "sin
 * precio", y la condición nunca miraba standardSalePrice, que es justo lo
 * que effective-pricing.ts resuelve como STANDARD cuando no hay branchPrice.
 * Mismo error conceptual que se corrigió en la Fase 3 para las excepciones
 * de precio: "sigue el general" no es "no tiene precio".
 */
export function computeHasNoPrice(standardSalePrice: number, branchPrices: number[]): boolean {
  const hasAnyBranchPrice = branchPrices.some((price) => price > 0);
  return standardSalePrice <= 0 && !hasAnyBranchPrice;
}

/**
 * docs/COSTO-UNA-FUENTE.md, ciclo de blindaje — pura, exportada para
 * test. Decide la sucursal de costo de toda la respuesta de
 * getCatalogInventoryCenter: `requestedBranchId` si viene, si no NETWORK
 * explícito (costBranchId null) — nunca `branches[0]`. Ese fallback era
 * el mismo bug que la Parte A-C de este documento acababa de cerrar, en
 * otra forma: un costo que no es el de ninguna sucursal real, mostrado
 * sin que la respuesta lo dijera en ningún lado. Con branches vacío, cae
 * a NETWORK igual (no hay nada de qué caer).
 */
export function resolveCostScope(
  requestedBranchId: string | null | undefined,
  branches: Array<{ id: string; name: string }>,
): { costBranchId: string | null; costScope: "BRANCH" | "NETWORK"; costBranchName: string | null } {
  const costBranchId = requestedBranchId ?? null;
  const costScope: "BRANCH" | "NETWORK" = costBranchId ? "BRANCH" : "NETWORK";
  const costBranchName = costBranchId ? branches.find((branch) => branch.id === costBranchId)?.name ?? null : null;
  return { costBranchId, costScope, costBranchName };
}

/**
 * docs/COSTO-UNA-FUENTE.md, ciclo de blindaje — pura, exportada para
 * test. effectiveCost es null (NUNCA 0) sin costBranchId o sin pricing
 * resuelto para este producto — cero es un costo válido (branchCost=0
 * declarado a propósito), null es "no aplica sin sucursal"/"no se pudo
 * calcular". hasNoCost es false (NUNCA true) sin costBranchId — "sin
 * costo" no es una conclusión que se pueda sacar sin haber consultado
 * ninguna sucursal.
 */
export function computeEffectiveCostFields(
  costBranchId: string | null,
  resolvedEffectiveCost: Prisma.Decimal | number | string | null | undefined,
): { effectiveCost: number | null; hasNoCost: boolean } {
  // Defensa en profundidad, no solo el llamador: si costBranchId es null,
  // effectiveCost es null SIN IMPORTAR qué venga en resolvedEffectiveCost
  // (aunque un llamador futuro pasara por error el costo de alguna
  // sucursal igual). El bug de branches[0] era exactamente esto en otra
  // forma — un costo real que se cuela sin que se haya pedido ninguna
  // sucursal.
  if (costBranchId === null) return { effectiveCost: null, hasNoCost: false };
  const effectiveCost = resolvedEffectiveCost != null ? Number(resolvedEffectiveCost) : null;
  const hasNoCost = effectiveCost === null || effectiveCost <= 0;
  return { effectiveCost, hasNoCost };
}

/**
 * docs/COSTO-UNA-FUENTE.md, ciclo de blindaje — pura, exportada para
 * test. Stock (existencias) es un total de RED legítimo — sumar entre
 * sucursales SÍ tiene sentido, a diferencia de un costo o un precio.
 * Independiente de costBranchId/costScope a propósito: aunque nadie haya
 * elegido sucursal, el stock total sigue siendo una respuesta honesta.
 */
export function computeStockSummary(
  balances: Array<{ quantityOnHand: Prisma.Decimal | number | string; inventoryValue: Prisma.Decimal | number | string }>,
): { totalStock: number; totalValue: number; branchesWithStock: number } {
  const totalStock = balances.reduce((sum, row) => sum + decimalToNumber(row.quantityOnHand), 0);
  const totalValue = balances.reduce((sum, row) => sum + decimalToNumber(row.inventoryValue), 0);
  const branchesWithStock = balances.filter((row) => decimalToNumber(row.quantityOnHand) > 0).length;
  return { totalStock, totalValue, branchesWithStock };
}

/**
 * Estado de existencia de una fila, en categorías que no se pisan: "sin stock" (total 0) y
 * "crítico" (algo hay pero alguna sucursal está en su punto de reorden o debajo). Un derivado
 * de fusión no tiene existencia propia (vive en el canónico, que ya se cuenta): nunca suma.
 */
export function computeStockFlags(input: {
  isDerivedMember: boolean;
  totalStock: number;
  branchRows: Array<{ quantity: number; reorderPoint: number }>;
}): { hasZeroStock: boolean; isCriticalStock: boolean; hasNegativeStock: boolean } {
  if (input.isDerivedMember) return { hasZeroStock: false, isCriticalStock: false, hasNegativeStock: false };
  const hasZeroStock = input.totalStock === 0;
  return {
    hasZeroStock,
    isCriticalStock: !hasZeroStock && input.branchRows.some((row) => row.quantity <= row.reorderPoint),
    hasNegativeStock: input.branchRows.some((row) => row.quantity < 0),
  };
}

type CatalogStockConversion = {
  stockGroupId: string;
  stockGroupCode: string;
  stockGroupName: string;
  baseUnit: string;
  packageUnit: string | null;
  saleUnit: string;
  conversionFactor: Prisma.Decimal;
  conversionFactorToBase: Prisma.Decimal | null;
  tracksPackages: boolean;
  approximateFactor: boolean;
  minimumClosedPackageReserve: Prisma.Decimal;
  autoOpenForUnitSale: boolean;
  isPackagePresentation: boolean;
  canonicalProductId: string;
  isCanonical: boolean;
};

function productWhere(params: Partial<CatalogInventoryQuery>): Prisma.ProductWhereInput {
  return {
    ...(params.categoryId ? { categoryId: params.categoryId } : {}),
    ...(params.brand ? { brand: params.brand === "__NONE__" ? null : params.brand } : {}),
    ...(params.q
      ? buildProductSearchWhere<Prisma.ProductWhereInput>(params.q, ["sku", "name", "barcode", "barcodes.code", "category.name"])
      : {}),
  };
}

export async function getCatalogInventoryCenter(params: Partial<CatalogInventoryQuery> = {}) {
  const where = productWhere(params);
  const page = params.page ?? 1;
  const limit = params.limit ?? 50;
  const hasFilter = !!params.filter;

  /* ── Shared includes for product queries ── */
  const productInclude = {
    category: { select: { id: true, name: true } },
    // prompt-codigos-y-duplicados.md Fase 2 — chip "+N códigos" por fila y
    // el filtro "Sin código" de abajo (matchesFilter).
    barcodes: { select: { code: true }, orderBy: { isPrimary: "desc" as const } },
    inventoryBalances: {
      where: params.branchId ? { branchId: params.branchId } : undefined,
      include: { branch: { select: { id: true, code: true, name: true } } },
    },
    branchProductSettings: {
      include: { branch: { select: { id: true, code: true, name: true } } },
    },
    reorderPolicies: {
      where: params.branchId ? { branchId: params.branchId } : undefined,
      include: { branch: { select: { id: true, code: true, name: true } } },
    },
  } as const;

  /* ── Helper to enrich a product row ──
     costo/margen (effectiveCost, hasNoCost — renombrado desde baseCost):
     docs/COSTO-UNA-FUENTE.md — resuelto con branchPricingByKey
     (getEffectiveProductPricingBatch), la MISMA
     fuente que branchEffectivePricing más abajo, en vez de una cascada
     propia sin branchCost. branchPricingByKey y costBranchId se calculan
     más abajo (antes de la primera llamada real a esta función) y se leen
     acá por clausura — fusión-aware, no hace falta resolverlo dos veces
     para los miembros derivados. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function enrichProduct(product: any, policyMap: Map<string, any>) {
    const productBalances: any[] = product.inventoryBalances;
    // Stock es un total de RED legítimo — sumar existencias entre
    // sucursales sí tiene sentido, a diferencia de un costo o un precio.
    // Se queda igual con o sin sucursal elegida (computeStockSummary,
    // docs/COSTO-UNA-FUENTE.md, pura y probada aparte).
    const { totalStock, totalValue, branchesWithStock } = computeStockSummary(productBalances);
    const pricing = costBranchId ? branchPricingByKey.get(`${costBranchId}:${product.id}`) : undefined;
    // effectiveCost/hasNoCost — resueltos por computeEffectiveCostFields
    // (docs/COSTO-UNA-FUENTE.md, pura y probada aparte): null/false sin
    // costBranchId, nunca 0/true por ausencia de sucursal. Antes esto
    // caía a branches[0] y volvía 0 cuando ni siquiera había pricing — el
    // mismo bug de fondo en dos formas distintas (un costo que no es el
    // que el usuario cree que ve).
    const { effectiveCost, hasNoCost: hasNoBranchCost } = computeEffectiveCostFields(costBranchId, pricing?.effectiveCost);
    // En Toda la red sí se consultaron todas las sucursales: "sin costo" = ninguna tiene costo.
    const hasNoCost = costBranchId
      ? hasNoBranchCost
      : branches.every((branch) => !(decimalToNumber(branchPricingByKey.get(`${branch.id}:${product.id}`)?.effectiveCost) > 0));
    const { hasZeroStock, isCriticalStock, hasNegativeStock } = computeStockFlags({
      isDerivedMember: derivedMemberIds.has(product.id),
      totalStock,
      branchRows: productBalances.map((row: any) => {
        const policy = policyMap.get(`${product.id}:${row.branchId}`);
        return {
          quantity: decimalToNumber(row.quantityOnHand),
          reorderPoint: policy ? decimalToNumber(policy.reorderPoint) : CRITICAL_STOCK_FALLBACK,
        };
      }),
    });
    const branchSettings: any[] = product.branchProductSettings;
    // prompt-codigos-y-duplicados.md Fase 2 — productInclude trae `barcodes`
    // como filas {code} (forma cruda de Prisma); el frontend solo necesita
    // la lista de códigos, igual que catalog/service.ts (Fase 1).
    const barcodeRows: Array<{ code: string }> = product.barcodes ?? [];
    return {
      ...product,
      barcodes: barcodeRows.map((b) => b.code),
      totalStock,
      branchesWithStock,
      inventoryValue: totalValue,
      // Renombrado desde baseCost (docs/COSTO-UNA-FUENTE.md) — "base" sonaba
      // a "el costo real de base", cuando en realidad es EL costo efectivo
      // de la sucursal en contexto (o null sin ninguna) — el mismo nombre
      // que ya usa branchEffectivePricing[].effectiveCost, para que no
      // convivan dos nombres para la misma idea en la misma respuesta.
      effectiveCost,
      basePrice: decimalToNumber(product.standardSalePrice),
      isCriticalStock,
      hasZeroStock,
      hasNegativeStock,
      hasNoCost,
      // prompt-codigos-y-duplicados.md Fase 2 — Product.barcode es el
      // espejo del código PRINCIPAL (product-barcode-service.ts); null
      // significa que este producto no tiene ningún código, ni principal
      // ni secundario (si tuviera uno, sería principal y el espejo no
      // sería null).
      hasNoCode: product.barcode === null,
      // hasNoPrice se queda igual con o sin sucursal — computeHasNoPrice ya
      // mira standardSalePrice, que es general y no depende de sucursal.
      hasNoPrice: computeHasNoPrice(
        decimalToNumber(product.standardSalePrice),
        branchSettings.map((setting: any) => decimalToNumber(setting.branchPrice)),
      ),
      // NO implica falta de precio — sigue el general, que es un estado
      // válido y esperado. Es "sin excepción propia en ESTA sucursal", no
      // "sin precio". Distinto de hasNoPrice de arriba a propósito.
      hasNoBranchPrice: params.branchId
        ? !branchSettings.some((setting: any) => setting.branchId === params.branchId && decimalToNumber(setting.branchPrice) > 0)
        : undefined,
    };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function matchesFilter(row: any) {
    if (!params.filter) return true;
    if (params.filter === "LOW_STOCK") return row.isCriticalStock;
    if (params.filter === "ZERO_STOCK") return row.hasZeroStock;
    if (params.filter === "NEGATIVE_STOCK") return row.hasNegativeStock;
    if (params.filter === "NO_COST") return row.hasNoCost;
    if (params.filter === "NO_PRICE") return row.hasNoPrice;
    if (params.filter === "NO_BRANCH_PRICE") return Boolean(row.hasNoBranchPrice);
    if (params.filter === "NO_CODE") return row.hasNoCode;
    return true;
  }

  /* ── Load reference data + balances/movements etc. in parallel ── */
  const [
    branches,
    categories,
    balances,
    movements,
    transfers,
    reorderAlerts,
    reorderPolicies,
    auditLogs,
    totalProductsRaw,
  ] = await Promise.all([
    prisma.branch.findMany({
      where: { isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: { code: "asc" },
    }),
    prisma.category.findMany({
      select: { id: true, code: true, name: true, isActive: true },
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
    }),
    prisma.inventoryBalance.findMany({
      where: params.branchId ? { branchId: params.branchId } : undefined,
      include: {
        branch: { select: { id: true, code: true, name: true } },
        product: { select: { id: true, sku: true, name: true, categoryId: true, standardSalePrice: true, isActive: true } },
      },
      orderBy: [{ product: { name: "asc" } }, { branch: { code: "asc" } }],
    }),
    prisma.inventoryMovement.findMany({
      where: params.branchId ? { branchId: params.branchId } : undefined,
      include: {
        branch: { select: { id: true, code: true, name: true } },
        product: { select: { id: true, sku: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    }),
    prisma.transfer.findMany({
      include: {
        fromBranch: { select: { id: true, code: true, name: true } },
        toBranch: { select: { id: true, code: true, name: true } },
        lines: { include: { product: { select: { id: true, sku: true, name: true } } } },
      },
      orderBy: { createdAt: "desc" },
      take: 30,
    }),
    prisma.reorderAlert.findMany({
      where: { status: "OPEN", ...(params.branchId ? { branchId: params.branchId } : {}) },
      include: {
        branch: { select: { id: true, code: true, name: true } },
        product: { select: { id: true, sku: true, name: true } },
        sourceBranch: { select: { id: true, code: true, name: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 80,
    }),
    prisma.stockReorderPolicy.findMany({
      where: { isActive: true, ...(params.branchId ? { branchId: params.branchId } : {}) },
      select: { branchId: true, productId: true, minQuantity: true, reorderPoint: true },
    }),
    prisma.auditLog.findMany({
      where: {
        module: { in: ["catalog", "inventory", "import", "import-excel", "transfers", "reorder", "catalog-inventory"] },
      },
      include: { actor: { select: { id: true, username: true, fullName: true } }, branch: { select: { id: true, code: true, name: true } } },
      orderBy: { occurredAt: "desc" },
      take: 60,
    }),
    prisma.product.count({ where }),
  ]);

  const policyByProductBranch = new Map(reorderPolicies.map((policy) => [`${policy.productId}:${policy.branchId}`, policy]));
  const allMetricProducts = await prisma.product.findMany({
    where,
    include: productInclude,
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
  });

  /* ── Costo y precio EFECTIVOS por sucursal — el mismo motor que usa la venta ──
     docs/COSTO-UNA-FUENTE.md — se calcula ACÁ, antes de enrichProduct, para
     TODOS los productos que matchean el filtro (no solo la página actual):
     tanto los KPIs (allMetricRows, sin paginar) como cada fila necesitan el
     mismo costo efectivo, y antes se calculaban con dos cascadas distintas
     (una para el KPI/columna, otra —correcta— para branchEffectivePricing).
     getEffectiveProductPricingBatch (catalog/effective-pricing.ts) ya es
     fusión-aware (branchCost > WAC > averageCost > globalCost >
     lastPurchaseCost, canónico × factor para un derivado) — no se
     reimplementa acá.

     Ciclo de blindaje (mismo doc) — SIN fallback a branches[0]: eso era el
     mismo bug en otra forma, un costo que no es el de ninguna sucursal
     real mostrado como si lo fuera, sin que la interfaz lo dijera en
     ningún lado. costScope/costBranchId/costBranchName van explícitos en
     la respuesta para que la interfaz pueda anunciar el alcance en vez de
     mentirlo. Sin params.branchId, costBranchId es null (NETWORK) — NUNCA
     un promedio entre sucursales (un costo promedio entre sucursales no
     es el costo de nada). */
  const { costBranchId, costScope, costBranchName } = resolveCostScope(params.branchId, branches);
  const allMetricProductIds = allMetricProducts.map((product) => product.id);
  const branchPricingItems = allMetricProductIds.flatMap((productId) => branches.map((branch) => ({ branchId: branch.id, productId })));
  const [branchPricingByKey, derivedMembers] = await Promise.all([
    getEffectiveProductPricingBatch(prisma, branchPricingItems),
    prisma.productStockGroupMember.findMany({
      where: { isActive: true, isCanonical: false, stockGroup: { isActive: true } },
      select: { productId: true },
    }),
  ]);
  const derivedMemberIds = new Set(derivedMembers.map((member) => member.productId));

  const allMetricRows = allMetricProducts.map((product) => enrichProduct(product, policyByProductBranch));

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let filteredProducts: any[];
  let totalFiltered: number;

  if (hasFilter) {
    /* When a computed filter is active, we must load ALL products matching the text/category
       where clause, enrich them, filter, then paginate in-memory. This is unavoidable because
       LOW_STOCK, NO_COST, etc. depend on inventory balances that can't be expressed as a Prisma WHERE. */
    const allMatching = allMetricRows.filter(matchesFilter);
    totalFiltered = allMatching.length;
    filteredProducts = allMatching.slice((page - 1) * limit, page * limit);
  } else {
    /* No computed filter → efficient DB-level offset pagination */
    const products = await prisma.product.findMany({
      where,
      include: productInclude,
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
    });
    totalFiltered = totalProductsRaw;
    filteredProducts = products.map((p) => enrichProduct(p, policyByProductBranch));
  }

  const filteredProductIds = filteredProducts.map((product) => product.id);
  const conversionByProductId = await loadStockConversions(filteredProductIds);

  const inventoryProductIds = Array.from(new Set(filteredProducts.map((product) => conversionByProductId.get(product.id)?.canonicalProductId ?? product.id)));
  const branchIds = branches.map((branch) => branch.id);
  const sharedInventoryBalances = inventoryProductIds.length > 0 && branchIds.length > 0
    ? await prisma.inventoryBalance.findMany({
        where: { productId: { in: inventoryProductIds }, branchId: { in: branchIds } },
        select: { branchId: true, productId: true, quantityOnHand: true, closedPackageQuantity: true, looseUnitQuantity: true, weightedAverageCost: true },
      })
    : [];
  const sharedBalanceByBranchProduct = new Map(sharedInventoryBalances.map((balance) => [`${balance.branchId}:${balance.productId}`, balance]));

  /* ── branchEffectivePricing (costo/precio efectivo por sucursal, TODAS
     las sucursales activas — la Vista comparativa de Precios y costos
     necesita cada una a la vez) — reusa branchPricingByKey, ya calculado
     arriba (antes de enrichProduct) para docs/COSTO-UNA-FUENTE.md. No se
     vuelve a pedir acá: filteredProducts es siempre un subconjunto de
     allMetricProducts (mismo `where`, solo paginado distinto). */
  filteredProducts = filteredProducts.map((product) => {
    const conversion = conversionByProductId.get(product.id) ?? null;
    const inventoryProductId = conversion?.canonicalProductId ?? product.id;
    const branchEffectivePricing = branches.map((branch) => {
      const pricing = branchPricingByKey.get(`${branch.id}:${product.id}`);
      return {
        branchId: branch.id,
        effectiveCost: pricing?.effectiveCost != null ? Number(pricing.effectiveCost) : null,
        costSource: pricing?.costSource ?? "NONE",
        effectivePrice: pricing?.effectivePrice != null ? Number(pricing.effectivePrice) : null,
        priceSource: pricing?.priceSource ?? "MISSING",
        branchCost: pricing?.branchCost != null ? Number(pricing.branchCost) : null,
        branchPrice: pricing?.branchPrice != null ? Number(pricing.branchPrice) : null,
        isFusionMember: pricing?.isFusionMember ?? false,
        sellability: pricing?.sellability ?? "NO_COST",
      };
    });
    const sharedBalances = branches.map((branch) => {
      const balance = sharedBalanceByBranchProduct.get(`${branch.id}:${inventoryProductId}`);
      return {
        branchId: branch.id,
        inventoryProductId,
        quantityOnHand: balance?.quantityOnHand ?? null,
        closedPackageQuantity: balance?.closedPackageQuantity ?? null,
        looseUnitQuantity: balance?.looseUnitQuantity ?? null,
        weightedAverageCost: balance?.weightedAverageCost ?? null,
      };
    });
    const selectedShared = params.branchId ? sharedBalances.find((balance) => balance.branchId === params.branchId) : null;
    const aggregateBaseQty = sharedBalances.reduce((sum, balance) => sum.add(balance.quantityOnHand ?? 0), new Prisma.Decimal(0));
    const aggregateClosedPackageQty = sharedBalances.reduce((sum, balance) => sum.add(balance.closedPackageQuantity ?? 0), new Prisma.Decimal(0));
    const aggregateLooseUnitQty = sharedBalances.reduce((sum, balance) => sum.add(balance.looseUnitQuantity ?? 0), new Prisma.Decimal(0));
    const aggregateInventoryValue = sharedBalances.reduce((sum, balance) => {
      const qty = balance.quantityOnHand ?? new Prisma.Decimal(0);
      const wac = balance.weightedAverageCost ?? new Prisma.Decimal(0);
      return sum.add(qty.mul(wac));
    }, new Prisma.Decimal(0));
    const displayedBaseQty = selectedShared?.quantityOnHand ?? aggregateBaseQty;
    const displayedClosedPackageQty = selectedShared?.closedPackageQuantity ?? aggregateClosedPackageQty;
    const displayedLooseUnitQty = selectedShared?.looseUnitQuantity ?? aggregateLooseUnitQty;
    const displayedWac = selectedShared?.weightedAverageCost ?? (aggregateBaseQty.gt(0) ? aggregateInventoryValue.div(aggregateBaseQty) : null);
    const sharedStock = conversion && displayedBaseQty
        ? formatDualStock({
            baseQuantity: displayedBaseQty,
            conversionFactor: conversion.conversionFactor,
            packageConversionFactor: conversion.conversionFactorToBase,
            baseUnit: conversion.baseUnit,
            saleUnit: conversion.saleUnit,
            closedPackageQuantity: displayedClosedPackageQty,
            looseUnitQuantity: displayedLooseUnitQty,
            packageUnit: conversion.packageUnit,
            tracksPackages: conversion.tracksPackages,
            minimumClosedPackageReserve: conversion.minimumClosedPackageReserve,
            autoOpenForUnitSale: conversion.autoOpenForUnitSale,
          })
        : null;
    return {
      ...product,
      ...(conversion ? {
        // effectiveCost/hasNoCost (renombrado desde baseCost) NO se
        // recalculan acá — ya vienen correctos de enrichProduct
        // (branchPricingByKey, fusión-aware) en el spread ...product de
        // abajo. docs/COSTO-UNA-FUENTE.md.
        totalStock: Number(displayedBaseQty),
        branchesWithStock: sharedBalances.filter((balance) => decimalToNumber(balance.quantityOnHand) > 0).length,
        inventoryValue: Number(aggregateInventoryValue),
        weightedAverageCostEstimate: displayedWac ? Number(displayedWac) : null,
        hasZeroStock: displayedBaseQty.eq(0),
        hasNegativeStock: displayedBaseQty.lt(0),
      } : {}),
      stockConversion: conversion ? {
        stockGroupId: conversion.stockGroupId,
        stockGroupCode: conversion.stockGroupCode,
        stockGroupName: conversion.stockGroupName,
        baseUnit: conversion.baseUnit,
        packageUnit: conversion.packageUnit,
        saleUnit: conversion.saleUnit,
        conversionFactor: conversion.conversionFactor,
        conversionFactorToBase: conversion.conversionFactorToBase,
        tracksPackages: conversion.tracksPackages,
        approximateFactor: conversion.approximateFactor,
        minimumClosedPackageReserve: conversion.minimumClosedPackageReserve,
        autoOpenForUnitSale: conversion.autoOpenForUnitSale,
        isPackagePresentation: conversion.isPackagePresentation,
        isCanonical: conversion.isCanonical,
      } : null,
      sharedStock,
      branchEffectivePricing,
      allSharedInventoryBalances: sharedBalances.map((balance) => ({
        branchId: balance.branchId,
        inventoryProductId: balance.inventoryProductId,
        quantityOnHand: balance.quantityOnHand?.toString() ?? null,
        closedPackageQuantity: balance.closedPackageQuantity?.toString() ?? null,
        looseUnitQuantity: balance.looseUnitQuantity?.toString() ?? null,
        weightedAverageCost: balance.weightedAverageCost?.toString() ?? null,
      })),
    };
  });

  /* ── Build balance map for KPIs (uses first page balances list) ── */
  const balanceByProduct = new Map<string, typeof balances>();
  for (const balance of balances) {
    const list = balanceByProduct.get(balance.productId) ?? [];
    list.push(balance);
    balanceByProduct.set(balance.productId, list);
  }

  /* ── KPIs: computed from the current page when no filter, or from all matching when filtered ── */
  const activeBalances = balances.filter((row) => row.product.isActive);
  const totalInventoryValue = activeBalances.reduce((sum, row) => sum + decimalToNumber(row.inventoryValue), 0);

  const kpis = {
    activeProducts: allMetricRows.filter((row) => row.isActive).length,
    skusWithoutInventory: allMetricRows.filter((row) => row.isActive && row.inventoryBalances.length === 0).length,
    criticalStockProducts: allMetricRows.filter((row) => row.isActive && row.isCriticalStock).length,
    zeroStockProducts: allMetricRows.filter((row) => row.isActive && row.hasZeroStock).length,
    totalInventoryValue,
    // Nota: las métricas financieras (ingreso potencial, margen bruto) viven ahora
    // exclusivamente en Finanzas & Contabilidad (modules/finance/service.ts →
    // getFinanceSummary). Se eliminaron de aquí por no tener consumidores.
    productsWithoutCost: allMetricRows.filter((row) => row.isActive && row.hasNoCost).length,
    productsWithoutPrice: allMetricRows.filter((row) => row.isActive && row.hasNoPrice).length,
    missingPriceCount: params.branchId
      ? allMetricRows.filter((row) => row.isActive && row.hasNoBranchPrice).length
      : allMetricRows.filter((row) => row.isActive && row.hasNoPrice).length,
  };

  const totalPages = Math.max(1, Math.ceil(totalFiltered / limit));

  // Mismo criterio de relevancia que POS/catálogo — no se rediseña la tabla,
  // solo se ordena mejor dentro de la página actual.
  const rankedProducts = params.q ? rankProductMatches(filteredProducts, params.q) : filteredProducts;

  return {
    branches,
    categories,
    kpis,
    // docs/COSTO-UNA-FUENTE.md — anuncia explícito el alcance de
    // effectiveCost/hasNoCost en products[]: "BRANCH" cuando hay una
    // sucursal en contexto (costBranchId/costBranchName la identifican),
    // "NETWORK" cuando no (costBranchId/costBranchName van null) — la
    // interfaz usa esto para no mostrar un costo como si fuera "el" costo
    // cuando en realidad es de una sucursal arbitraria, o para no mostrar
    // nada donde no hay nada que mostrar.
    costScope,
    costBranchId,
    costBranchName,
    products: rankedProducts,
    balances,
    movements,
    pagination: {
      page,
      limit,
      total: totalFiltered,
      totalPages,
    },
    transfers,
    reorderAlerts,
    auditLogs,
  };
}

/** Fusión (ProductStockGroupMember) de cada producto: unidad de venta, factor y canónico. La usan la lista y el perfil. */
async function loadStockConversions(productIds: string[]): Promise<Map<string, CatalogStockConversion>> {
  const stockGroupMembers = productIds.length > 0
    ? await prisma.productStockGroupMember.findMany({
        where: { productId: { in: productIds }, isActive: true, stockGroup: { isActive: true } },
        include: {
          stockGroup: {
            include: {
              products: {
                where: { isActive: true },
                select: { productId: true, isCanonical: true, conversionFactor: true, isPackagePresentation: true },
                orderBy: [{ isCanonical: "desc" }, { conversionFactor: "asc" }],
              },
            },
          },
        },
      })
    : [];
  const conversionByProductId = new Map<string, CatalogStockConversion>();
  for (const member of stockGroupMembers) {
    const canonical = member.stockGroup.products.find((item) => item.isCanonical)
      ?? member.stockGroup.products.find((item) => new Prisma.Decimal(item.conversionFactor).eq(1))
      ?? member;
    conversionByProductId.set(member.productId, {
      stockGroupId: member.stockGroupId,
      stockGroupCode: member.stockGroup.code,
      stockGroupName: member.stockGroup.name,
      baseUnit: member.stockGroup.baseUnit,
      packageUnit: member.stockGroup.packageUnit,
      saleUnit: member.saleUnit,
      conversionFactor: member.conversionFactor,
      conversionFactorToBase: member.stockGroup.conversionFactorToBase,
      tracksPackages: member.stockGroup.tracksPackages,
      approximateFactor: member.stockGroup.approximateFactor,
      minimumClosedPackageReserve: member.stockGroup.minimumClosedPackageReserve,
      autoOpenForUnitSale: member.stockGroup.autoOpenForUnitSale,
      isPackagePresentation: member.isPackagePresentation,
      canonicalProductId: canonical.productId,
      isCanonical: member.isCanonical,
    });
  }
  return conversionByProductId;
}

export async function getCatalogInventoryProduct(productId: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: {
      category: { select: { id: true, name: true } },
      inventoryBalances: { include: { branch: { select: { id: true, code: true, name: true } } }, orderBy: { branch: { code: "asc" } } },
      inventoryMovements: {
        include: { branch: { select: { id: true, code: true, name: true } } },
        orderBy: { createdAt: "desc" },
        take: 80,
      },
      branchProductSettings: { include: { branch: { select: { id: true, code: true, name: true } } } },
      reorderPolicies: { include: { branch: { select: { id: true, code: true, name: true } } } },
      brainDecisions: {
        orderBy: { createdAt: "desc" },
        take: 25,
        include: { branch: { select: { id: true, code: true, name: true } } },
      },
    },
  });
  if (!product) throw new Error("NOT_FOUND");

  // El panel "Editar producto" del perfil necesita la fusión para mostrar la unidad de venta real.
  const stockConversion = (await loadStockConversions([productId])).get(productId) ?? null;
  const inventoryBalances = await sharedFusionBalances(productId, stockConversion, product.inventoryBalances);

  const auditLogs = await prisma.auditLog.findMany({
    where: { entityId: productId },
    include: { actor: { select: { id: true, username: true, fullName: true } }, branch: { select: { id: true, code: true, name: true } } },
    orderBy: { occurredAt: "desc" },
    take: 60,
  });

  return { product: { ...product, inventoryBalances, stockConversion }, auditLogs };
}

/**
 * Presentación derivada de una fusión (METRO de arena/piedrín): su saldo propio
 * siempre es 0, la existencia vive en la base. El perfil muestra la base ÷ factor,
 * igual que la Lista y el POS. Solo para mostrar: no toca la BD.
 */
async function sharedFusionBalances<B extends { quantityOnHand: Prisma.Decimal; weightedAverageCost: Prisma.Decimal }>(
  productId: string,
  conversion: CatalogStockConversion | null,
  own: B[],
): Promise<B[]> {
  if (!conversion || conversion.isCanonical || conversion.canonicalProductId === productId) return own;
  const factor = new Prisma.Decimal(conversion.conversionFactor);
  if (factor.lte(0)) return own;
  const base = await prisma.inventoryBalance.findMany({
    where: { productId: conversion.canonicalProductId },
    include: { branch: { select: { id: true, code: true, name: true } } },
    orderBy: { branch: { code: "asc" } },
  });
  return base.map((b) => ({
    ...b,
    quantityOnHand: b.quantityOnHand.div(factor),
    weightedAverageCost: b.weightedAverageCost.mul(factor),
  })) as unknown as B[];
}

/**
 * El cuerpo transaccional de upsertBranchProductSetting, separado del
 * wrapper para poder probarlo con un tx en memoria (mismo patrón que
 * applySuggestedPriceTx/setBranchPriceTx) — el wrapper hace los guards que
 * SÍ necesitan el cliente global de Prisma (existencia de branch/product,
 * assertPriceNotBelowCost, desvío de fusión) antes de abrir la transacción.
 *
 * Parte B (prompt-huecos-fase1-fase3-despliegue.md) — branchPrice pasa
 * SIEMPRE por setBranchPriceTx: es el único escritor. branchPrice != null
 * exige motivo (>= 3 caracteres) — el modal de catálogo lo pide cuando el
 * usuario escribe un precio de sucursal distinto del actual; sin eso, este
 * camino creaba exactamente la divergencia silenciosa (branchPrice con
 * priceExceptionReason en null) que la Fase 3 existe para eliminar.
 * minPrice/wholesalePrice SIN branchPrice siguen disparando el bookkeeping
 * de "se tocó un precio" (priceSource/lastPriceUpdateAt/priceUpdatedByUserId)
 * como antes — eso no es competencia de setBranchPriceTx, que solo
 * administra branchPrice y su excepción.
 */
export async function upsertBranchProductSettingTx(tx: Prisma.TransactionClient, input: UpdateBranchProductSettingInput, actorUserId: string) {
  const touchesPriceBookkeeping = input.branchPrice !== undefined || input.minPrice !== undefined || input.wholesalePrice !== undefined;
  const otherFieldsData = {
    isAvailable: input.isAvailable,
    minStock: input.minStock === undefined ? undefined : input.minStock === null ? null : new Prisma.Decimal(input.minStock),
    maxStock: input.maxStock === undefined ? undefined : input.maxStock === null ? null : new Prisma.Decimal(input.maxStock),
    reorderPoint: input.reorderPoint === undefined ? undefined : input.reorderPoint === null ? null : new Prisma.Decimal(input.reorderPoint),
    minPrice: input.minPrice === undefined ? undefined : input.minPrice === null ? null : new Prisma.Decimal(input.minPrice),
    wholesalePrice: input.wholesalePrice === undefined ? undefined : input.wholesalePrice === null ? null : new Prisma.Decimal(input.wholesalePrice),
    marginPercent: input.marginPercent === undefined ? undefined : input.marginPercent === null ? null : new Prisma.Decimal(input.marginPercent),
  };

  if (input.branchPrice !== undefined) {
    await setBranchPriceTx(tx, {
      branchId: input.branchId,
      productId: input.productId,
      branchPrice: input.branchPrice === null ? null : new Prisma.Decimal(input.branchPrice),
      exceptionReason: input.priceExceptionReason ?? null,
      priceSource: "MANUAL",
      actorUserId,
      origin: "catalogo",
    });
    return tx.branchProductSetting.update({
      where: { branchId_productId: { branchId: input.branchId, productId: input.productId } },
      data: otherFieldsData,
    });
  }

  // branchPrice no se toca — sin cambios respecto al comportamiento
  // previo: minPrice/wholesalePrice solos también bumpean el bookkeeping.
  const data = {
    ...otherFieldsData,
    priceSource: touchesPriceBookkeeping ? "MANUAL" : undefined,
    lastPriceUpdateAt: touchesPriceBookkeeping ? new Date() : undefined,
    priceUpdatedByUserId: touchesPriceBookkeeping ? actorUserId : undefined,
  };
  return tx.branchProductSetting.upsert({
    where: { branchId_productId: { branchId: input.branchId, productId: input.productId } },
    create: { branchId: input.branchId, productId: input.productId, ...data },
    update: data,
  });
}

export async function upsertBranchProductSetting(input: UpdateBranchProductSettingInput, actorUserId: string) {
  const [branch, product] = await Promise.all([
    prisma.branch.findUnique({ where: { id: input.branchId }, select: { id: true } }),
    prisma.product.findUnique({ where: { id: input.productId }, select: { id: true } }),
  ]);
  if (!branch) throw new Error("INVALID_INPUT: branchId no existe.");
  if (!product) throw new Error("INVALID_INPUT: productId no existe.");

  // Auditoría 2026-07-22 (ALTO Catálogo): bloqueo de precio bajo costo,
  // ausente hasta ahora en la edición inline de precio por sucursal.
  if (input.branchPrice !== undefined && input.branchPrice !== null) {
    const pricing = await getEffectiveProductPricing(prisma, { branchId: input.branchId, productId: input.productId });
    assertPriceNotBelowCost({
      price: input.branchPrice,
      cost: pricing.effectiveCost === null ? null : Number(pricing.effectiveCost),
    });

    // prompt-costos-precios-fusion.md §2.2: el override sigue permitido (hay
    // razones legítimas — vender por metro más barato que por lata suelta),
    // pero deja de ser invisible. Un desvío grande respecto al precio
    // implícito de fusión exige confirmación explícita en vez de guardarse
    // como "un precio suelto más".
    if (pricing.isFusionMember && pricing.impliedFusionPrice !== null) {
      const deviation = relativeDeviation(new Prisma.Decimal(input.branchPrice), pricing.impliedFusionPrice);
      if (deviation !== null && deviation > FUSION_PRICE_OVERRIDE_THRESHOLD && !input.overridePriceConfirmed) {
        const pct = Math.round(deviation * 100);
        throw new Error(
          `FUSION_PRICE_OVERRIDE_CONFIRMATION_REQUIRED: El precio implícito de esta presentación (canónico × factor) es ${pricing.impliedFusionPrice.toFixed(2)}; estás guardando ${input.branchPrice.toFixed(2)}, un ${pct}% de desvío. Confirma si es intencional.`,
        );
      }
    }
  }

  const setting = await prisma.$transaction((tx) => upsertBranchProductSettingTx(tx, input, actorUserId));

  await logAuditEvent({
    actorUserId,
    branchId: input.branchId,
    module: "catalog-inventory",
    action: input.branchPrice !== undefined || input.minPrice !== undefined || input.wholesalePrice !== undefined
      ? "BRANCH_PRICE_UPDATED"
      : "BRANCH_PRODUCT_SETTING_UPSERT",
    entityType: "BranchProductSetting",
    entityId: setting.id,
    metadataJson: {
      productId: input.productId,
      branchPrice: input.branchPrice ?? null,
      minPrice: input.minPrice ?? null,
      wholesalePrice: input.wholesalePrice ?? null,
      marginPercent: input.marginPercent ?? null,
      priceExceptionReason: input.branchPrice ? (input.priceExceptionReason ?? null) : null,
    },
  });

  return setting;
}

export async function massDeleteAllProducts(input: MassDeleteProductsInput, actorUserId: string) {
  const totalProducts = await prisma.product.count();

  /* ── Safety: esta herramienta borra en cascada el historial de ventas e
   * inventario completo (ver más abajo) — es para resetear datos de prueba
   * ANTES de operar con clientes reales, nunca después. Una vez que existe
   * al menos un pago POSTED (una venta real cobrada), queda bloqueada de
   * forma permanente e incondicional: ninguna frase de confirmación puede
   * saltarse esto. */
  const postedPaymentsCount = await prisma.payment.count({ where: { status: "POSTED" } });
  if (postedPaymentsCount > 0) {
    throw new Error(
      "INVALID_INPUT: No se puede borrar — el sistema ya tiene pagos reales registrados (histórico de ventas). Esta herramienta solo está disponible antes de operar con datos reales.",
    );
  }

  /* ── Safety: verify the confirmation phrase matches ── */
  const expectedPhrase = `Borrar los ${totalProducts} productos`;
  if (input.confirmation !== expectedPhrase) {
    throw new Error("INVALID_INPUT: La frase de confirmación no coincide.");
  }
  if (input.expectedCount !== totalProducts) {
    throw new Error("INVALID_INPUT: La cantidad esperada no coincide con el total actual de productos.");
  }

  /* ── Delete all related records then products in a transaction ── */
  const result = await prisma.$transaction(async (tx) => {
    await tx.brainDecision.deleteMany({});
    await tx.productAnalytics.deleteMany({});
    await tx.productPricing.deleteMany({});
    await tx.reorderSuggestionLine.deleteMany({});
    await tx.reorderAlert.deleteMany({});
    await tx.stockReorderPolicy.deleteMany({});
    await tx.branchProductSetting.deleteMany({});
    await tx.inventoryMovement.deleteMany({});
    await tx.inventoryBalance.deleteMany({});
    await tx.transferLine.deleteMany({});
    await tx.transfer.deleteMany({});
    await tx.saleOrderLine.deleteMany({});
    await tx.saleOrder.deleteMany({});
    const deleted = await tx.product.deleteMany({});
    return deleted.count;
  });

  await logAuditEvent({
    actorUserId,
    module: "catalog-inventory",
    action: "MASS_DELETE_ALL_PRODUCTS",
    entityType: "Product",
    entityId: "ALL",
    metadataJson: { deletedCount: result, confirmation: input.confirmation },
  });

  return { deleted: result };
}
