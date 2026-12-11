import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { generateSkuForProduct, normalizeManualSku } from "@/modules/catalog/sku-generator";
import { normalizeScannedCode, buildInternalBarcode } from "@/modules/catalog/barcode";
import { BarcodeAlreadyExistsError } from "@/modules/catalog/barcode-errors";
import { addBarcode, replacePrimaryBarcode, classifyBackfillBarcode } from "@/modules/catalog/product-barcode-service";
import { resolveEffectivePricingFromParts } from "@/modules/catalog/effective-pricing";
import { isWacDrivesCostChainEnabled } from "@/modules/catalog/cost-chain-config";
import { formatDualStock, convertBaseQtyToSaleQty, convertBaseUnitCostToSaleUnitCost, getProductStockConversion } from "@/modules/inventory/unit-conversion";
import type { ProductStockConversion } from "@/modules/inventory/unit-conversion";
import { detectPackageCostAsUnitCost, maxPackageFactorForSanityCheck } from "@/modules/inventory/wac";
import { assertPriceNotBelowCost } from "@/modules/pricing/price-guard";
import { productSearchSql, rankProductMatches, groupProductsByFamily, type FamilyGroup } from "@/modules/catalog/product-search";
import { aggregateWeightedAverageCost, updateStockGroup } from "@/modules/catalog/stock-group-crud";
import { getVisibleProductIdsForBranch } from "@/modules/catalog/branch-visible-products-cache";
import { refreshProductStateTx } from "@/modules/catalog-inventory/product-state-service";
import { canonicalizePresentationUnit } from "@/modules/catalog/presentation-units";
import { attachNewProductAsPresentationTx, type PresentationOfInput } from "@/modules/catalog/fusion-wizard-service";
import { getSaleKits, saleKitUnitsAvailable, SALE_KIT_RECIPE_TYPE } from "@/modules/sales/sale-kits";
import { composeProductName, normalizeBrand, normalizeSize } from "@/modules/catalog/brand-name";
import { upsertBrandOption } from "@/modules/catalog/brand-options";

/**
 * "el precio de venta no se mueva solo" — umbral de desvío contra el precio
 * IMPLÍCITO de fusión (canónico × factor) para la edición de standardSalePrice
 * (Parte A.2). Deliberadamente MÁS estrecho que FUSION_PRICE_OVERRIDE_THRESHOLD
 * (20%, effective-pricing.ts — branchPrice por sucursal, un ajuste puntual):
 * standardSalePrice es el precio GENERAL de la presentación, la decisión de
 * fondo, no una excepción local — un desvío de esa magnitud merece confirmarse
 * con un umbral más bajo. Mismo patrón y mecanismo (throw con mensaje que
 * incluye la cifra, flag de confirmación) que ya usa branchPrice — no un
 * mecanismo nuevo.
 */
export const PRODUCT_PRICE_DEVIATION_THRESHOLD = 0.15;

/**
 * Pura, sin DB — aislada para poder probar el cálculo de desvío y el
 * mensaje (incluida la Parte A.3, la pérdida por unidad) sin base de
 * datos, mismo principio que detectExcessiveWacJump (inventory/wac.ts).
 * Decide SI hay que avisar y CON QUÉ mensaje — updateProduct sigue siendo
 * quien resuelve los datos (canónico, WAC) y decide throw vs continuar.
 */
export function evaluatePriceDeviationFromFusion(input: {
  enteredPrice: number;
  canonicalStandardSalePrice: number;
  conversionFactor: number;
  /** Costo efectivo de ESTA presentación (network-wide, WAC-aware, ya factor-escalado) — null si no se puede calcular. */
  effectiveCost: number | null;
  confirmed?: boolean;
}): { deviates: boolean; impliedPrice: number; deviationPercent: number | null; message: string | null } {
  const impliedPrice = input.canonicalStandardSalePrice * input.conversionFactor;
  const deviation = impliedPrice > 0 ? Math.abs(input.enteredPrice - impliedPrice) / impliedPrice : null;
  const deviates = deviation !== null && deviation > PRODUCT_PRICE_DEVIATION_THRESHOLD && !input.confirmed;

  if (!deviates) {
    return { deviates: false, impliedPrice, deviationPercent: deviation !== null ? deviation * 100 : null, message: null };
  }

  const pct = Math.round(deviation! * 100);
  let message = `PRICE_DEVIATES_FROM_FUSION: El precio implícito de esta presentación (canónico × factor) es ${impliedPrice.toFixed(2)}; ` +
    `estás guardando ${input.enteredPrice.toFixed(2)}, un ${pct}% de desvío. Confirma si es intencional.`;

  // A.3 — si además el precio tecleado queda bajo el costo efectivo, el
  // mensaje lo dice con el monto por unidad, no solo el porcentaje.
  if (input.effectiveCost !== null && input.enteredPrice < input.effectiveCost) {
    const loss = input.effectiveCost - input.enteredPrice;
    message += ` A C$${input.enteredPrice.toFixed(2)} perdés C$${loss.toFixed(2)} en cada unidad (costo C$${input.effectiveCost.toFixed(2)}).`;
  }

  return { deviates: true, impliedPrice, deviationPercent: deviation! * 100, message };
}

type CatalogProductWithBranchPricing = {
  id: string;
  unit: string;
  standardSalePrice: Prisma.Decimal;
  globalCost?: Prisma.Decimal | null;
  averageCost?: Prisma.Decimal | null;
  lastPurchaseCost?: Prisma.Decimal | null;
  branchProductSettings?: Array<{ branchId: string; branchPrice: Prisma.Decimal | null; branchCost: Prisma.Decimal | null }>;
  inventoryBalances?: Array<{
    branchId: string;
    quantityOnHand?: Prisma.Decimal;
    closedPackageQuantity?: Prisma.Decimal;
    looseUnitQuantity?: Prisma.Decimal;
    weightedAverageCost: Prisma.Decimal;
  }>;
  category?: { id: string; code?: string; name: string } | null;
  // prompt-codigos-y-duplicados.md Fase 1 — todos los códigos del producto
  // (principal + secundarios), para que el caché del POS pueda resolver un
  // escaneo de cualquiera de ellos sin pedir de vuelta al servidor.
  barcodes?: Array<{ code: string }>;
};

type StockGroupMemberRow = {
  productId: string;
  saleUnit: string;
  conversionFactor: Prisma.Decimal;
  isCanonical: boolean;
  isPackagePresentation: boolean;
  stockGroup: {
    id: string;
    code: string;
    name: string;
    baseUnit: string;
    packageUnit: string | null;
    conversionFactorToBase: Prisma.Decimal | null;
    tracksPackages: boolean;
    approximateFactor: boolean;
    minimumClosedPackageReserve: Prisma.Decimal;
    autoOpenForUnitSale: boolean;
    products: Array<{ productId: string; isCanonical: boolean; conversionFactor: Prisma.Decimal }>;
  };
};

type InventoryBalanceRow = {
  branchId: string;
  productId: string;
  quantityOnHand: Prisma.Decimal;
  closedPackageQuantity: Prisma.Decimal;
  looseUnitQuantity: Prisma.Decimal;
  weightedAverageCost: Prisma.Decimal;
};

function buildConversionFromMember(member: StockGroupMemberRow): ProductStockConversion {
  const canonical = member.stockGroup.products.find((p) => p.isCanonical)
    ?? member.stockGroup.products.find((p) => new Prisma.Decimal(p.conversionFactor).eq(1))
    ?? member;
  return {
    stockGroupId: member.stockGroup.id,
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
  };
}

/**
 * Batch-load stock conversions and inventory balances for a list of products,
 * then map each product using pre-fetched data — eliminates N+1 queries.
 *
 * Old: N×3 Promise.all calls = up to 7 DB queries per product
 * New: 2 queries total (1 stock-group batch + 1 balance batch)
 */
async function batchMapProductsWithBranchInventory<TProduct extends CatalogProductWithBranchPricing>(
  products: TProduct[],
  branchId: string,
): Promise<ReturnType<typeof mapSingleProductWithBranchInventory<TProduct>>[]> {
  if (products.length === 0) return [];

  const productIds = products.map((p) => p.id);

  // 1. Batch-fetch stock group memberships for all productIds
  const members = await prisma.productStockGroupMember.findMany({
    where: { productId: { in: productIds }, isActive: true, stockGroup: { isActive: true } },
    include: {
      stockGroup: {
        include: {
          products: {
            where: { isActive: true },
            select: { productId: true, isCanonical: true, conversionFactor: true },
            orderBy: [{ isCanonical: "desc" }, { conversionFactor: "asc" }],
          },
        },
      },
    },
  }) as StockGroupMemberRow[];

  // Build conversion map keyed by productId
  const conversionByProductId = new Map<string, ProductStockConversion>();
  for (const member of members) {
    conversionByProductId.set(member.productId, buildConversionFromMember(member));
  }

  // Collect the canonical product IDs to fetch their balances
  const canonicalIds = new Set<string>();
  for (const conversion of conversionByProductId.values()) {
    canonicalIds.add(conversion.canonicalProductId);
  }
  // Also include products without a stock group (their own ID)
  for (const pid of productIds) {
    if (!conversionByProductId.has(pid)) canonicalIds.add(pid);
  }

  // 2. Batch-fetch inventory balances for (branchId, canonicalProductId)
  const balances = await prisma.inventoryBalance.findMany({
    where: { branchId, productId: { in: Array.from(canonicalIds) } },
    select: {
      branchId: true,
      productId: true,
      quantityOnHand: true,
      closedPackageQuantity: true,
      looseUnitQuantity: true,
      weightedAverageCost: true,
    },
  }) as InventoryBalanceRow[];

  const balanceByCanonicalId = new Map<string, InventoryBalanceRow>();
  for (const bal of balances) {
    balanceByCanonicalId.set(bal.productId, bal);
  }

  // 3. Batch-fetch the CANONICAL's own cost/price fields — solo lo necesitan
  // los miembros derivados (isCanonical=false), pero se busca para todo
  // canonicalIds en un solo query igual que balances. Sin esto, el costo/
  // precio efectivo de un miembro derivado seguía saliendo de sus propios
  // campos (el bug de fondo: prompt-costos-precios-fusion.md §1/§2.1).
  const [canonicalProducts, canonicalSettings] = await Promise.all([
    prisma.product.findMany({
      where: { id: { in: Array.from(canonicalIds) } },
      select: { id: true, standardSalePrice: true, globalCost: true, averageCost: true, lastPurchaseCost: true },
    }),
    prisma.branchProductSetting.findMany({
      where: { branchId, productId: { in: Array.from(canonicalIds) } },
      select: { branchId: true, productId: true, branchCost: true, branchPrice: true },
    }),
  ]);
  const canonicalProductById = new Map(canonicalProducts.map((p) => [p.id, p]));
  const canonicalSettingById = new Map(canonicalSettings.map((s) => [s.productId, s]));
  // prompt-wac-desactivar.md — leído UNA vez para todo el batch.
  const wacEnabled = await isWacDrivesCostChainEnabled();

  return products.map((product) => {
    const conversion = conversionByProductId.get(product.id) ?? null;
    const canonicalId = conversion?.canonicalProductId ?? product.id;
    const balance = balanceByCanonicalId.get(canonicalId) ?? null;
    const canonicalProduct = conversion && !conversion.isCanonical ? canonicalProductById.get(canonicalId) ?? null : null;
    const canonicalSetting = conversion && !conversion.isCanonical ? canonicalSettingById.get(canonicalId) ?? null : null;
    return mapSingleProductWithBranchInventory(product, branchId, conversion, balance, canonicalProduct, canonicalSetting, wacEnabled);
  });
}

type CanonicalCostRow = {
  id: string;
  standardSalePrice: Prisma.Decimal;
  globalCost: Prisma.Decimal | null;
  averageCost: Prisma.Decimal | null;
  lastPurchaseCost: Prisma.Decimal | null;
};
type CanonicalBranchSettingRow = { branchId: string; productId: string; branchCost: Prisma.Decimal | null; branchPrice: Prisma.Decimal | null };

export function mapSingleProductWithBranchInventory<TProduct extends CatalogProductWithBranchPricing>(
  product: TProduct,
  branchId: string,
  conversion: ProductStockConversion | null,
  balance: InventoryBalanceRow | null,
  canonicalProduct: CanonicalCostRow | null = null,
  canonicalBranchSetting: CanonicalBranchSettingRow | null = null,
  // prompt-wac-desactivar.md/docs/WAC-DESACTIVADO.md — el único llamador
  // (batchMapProductsWithBranchInventory) lee el flag real y lo pasa
  // explícito; el default false acá es solo la red de seguridad para un
  // llamador futuro que lo olvide — nunca vuelve a depender del WAC en
  // silencio.
  wacEnabled: boolean = false,
) {
  // Effective pricing from already-fetched branchProductSettings + inventoryBalances
  const branchSetting = product.branchProductSettings?.find((s) => s.branchId === branchId);
  const isFusionMember = Boolean(conversion && !conversion.isCanonical);
  const saleUnitWac = balance?.weightedAverageCost && conversion
    ? convertBaseUnitCostToSaleUnitCost({ baseUnitCost: balance.weightedAverageCost, conversionFactor: conversion.conversionFactor })
    : balance?.weightedAverageCost ?? null;

  const effective = resolveEffectivePricingFromParts({
    productId: product.id,
    standardSalePrice: product.standardSalePrice,
    globalCost: product.globalCost ?? null,
    averageCost: product.averageCost ?? null,
    lastPurchaseCost: product.lastPurchaseCost ?? null,
    branchPrice: branchSetting?.branchPrice ?? null,
    branchCost: branchSetting?.branchCost ?? null,
    weightedAverageCost: saleUnitWac,
    fusion: isFusionMember && conversion && canonicalProduct
      ? {
          conversionFactor: conversion.conversionFactor,
          canonicalBranchCost: canonicalBranchSetting?.branchCost ?? null,
          canonicalAverageCost: canonicalProduct.averageCost,
          canonicalGlobalCost: canonicalProduct.globalCost,
          canonicalLastPurchaseCost: canonicalProduct.lastPurchaseCost,
          canonicalBaseWeightedAverageCost: balance?.weightedAverageCost ?? null,
          canonicalBranchPrice: canonicalBranchSetting?.branchPrice ?? null,
          canonicalStandardSalePrice: canonicalProduct.standardSalePrice,
        }
      : null,
  }, wacEnabled);

  // Una sola resolución: `effective` ya sale del canónico cuando corresponde
  // (fusion arriba) y tiene el respaldo al precio estándar y la prioridad de
  // costo correctos (prompt-costos-precios-sucursal.md). Antes se calculaba
  // una segunda vez con mapProductWithEffectivePricing —ciega a la fusión,
  // sin convertir el WAC por factor— y se descartaba entera: `effective` ya
  // pisaba todos sus campos de precio/costo al spreadearse después. Cómputo
  // duplicado sin efecto observable; se borra en vez de "arreglarse".
  const { branchProductSettings: _branchProductSettings, inventoryBalances: _inventoryBalances, barcodes: barcodeRows, ...productData } = product;
  const barcodes = barcodeRows?.map((b) => b.code) ?? [];

  const dualStock = conversion && balance
    ? formatDualStock({
        baseQuantity: balance.quantityOnHand,
        conversionFactor: conversion.conversionFactor,
        baseUnit: conversion.baseUnit,
        saleUnit: conversion.saleUnit,
        closedPackageQuantity: balance.closedPackageQuantity,
        looseUnitQuantity: balance.looseUnitQuantity,
        packageUnit: conversion.packageUnit,
        tracksPackages: conversion.tracksPackages,
        minimumClosedPackageReserve: conversion.minimumClosedPackageReserve,
        autoOpenForUnitSale: conversion.autoOpenForUnitSale,
      })
    : null;

  const fallbackBalance = product.inventoryBalances?.find((item) => item.branchId === branchId);
  const fallbackQty = fallbackBalance?.quantityOnHand?.toNumber() ?? 0;

  // Bug: para cualquier miembro suelto que NO sea el canónico (ej. "Libra"
  // en una fusión Caja/Unidad/Libra) esto devolvía looseUnitQuantity crudo,
  // en unidad BASE (Unidad) — nunca dividido por el conversionFactor propio
  // de esa presentación. El canónico "funcionaba" de pura coincidencia
  // (su factor es 1), pero cualquier otra presentación suelta mostraba el
  // mismo número que el canónico en vez del suyo propio — "todo sale en
  // bulto", la Libra se veía con la misma cantidad que la Unidad.
  const packageAvailableSaleStock = conversion?.tracksPackages && balance
    ? conversion.isPackagePresentation
      // La reserva aparta paquetes para vender sueltos: no se ofrecen enteros.
      ? Prisma.Decimal.max(0, balance.closedPackageQuantity.sub(conversion.minimumClosedPackageReserve)).toNumber()
      : convertBaseQtyToSaleQty({
          baseQuantity: balance.looseUnitQuantity.add(
            conversion.autoOpenForUnitSale
              ? balance.closedPackageQuantity.mul(conversion.conversionFactorToBase ?? conversion.conversionFactor)
              : 0,
          ),
          conversionFactor: conversion.conversionFactor,
        }).toNumber()
    : null;

  const displaySaleStock = packageAvailableSaleStock
    ?? dualStock?.saleQuantity
    ?? balance?.quantityOnHand.toNumber()
    ?? fallbackQty;

  return {
    ...productData,
    ...effective,
    categoryName: product.category?.name ?? null,
    barcodes,
    stockOnHand: displaySaleStock,
    availableStock: displaySaleStock,
    availableBaseStock: balance?.quantityOnHand.toNumber() ?? fallbackQty,
    availableSaleStock: displaySaleStock,
    baseUnit: conversion?.baseUnit ?? product.unit,
    saleUnit: conversion?.saleUnit ?? product.unit,
    stockConversion: conversion ? {
      stockGroupId: conversion.stockGroupId,
      stockGroupCode: conversion.stockGroupCode,
      stockGroupName: conversion.stockGroupName,
      baseUnit: conversion.baseUnit,
      saleUnit: conversion.saleUnit,
      conversionFactor: conversion.conversionFactor,
      conversionFactorToBase: conversion.conversionFactorToBase,
      tracksPackages: conversion.tracksPackages,
      packageUnit: conversion.packageUnit,
      minimumClosedPackageReserve: conversion.minimumClosedPackageReserve,
      autoOpenForUnitSale: conversion.autoOpenForUnitSale,
      isPackagePresentation: conversion.isPackagePresentation,
      isCanonical: conversion.isCanonical,
    } : null,
    sharedStock: dualStock,
  };
}

export async function listCategories() {
  return prisma.category.findMany({
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
  });
}

export async function createCategory(input: {
  code: string;
  name: string;
  parentId?: string | null;
  actorUserId: string;
}) {
  const category = await prisma.category.create({
    data: {
      code: input.code.trim().toUpperCase(),
      name: input.name.trim(),
      parentId: input.parentId ?? null,
    },
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "catalog",
    action: "CATEGORY_CREATE",
    entityType: "Category",
    entityId: category.id,
  });

  return category;
}

export async function updateCategory(categoryId: string, input: {
  code?: string;
  name?: string;
  parentId?: string | null;
  isActive?: boolean;
  actorUserId: string;
}) {
  // Validate code uniqueness if changing
  if (input.code?.trim()) {
    const normalizedCode = input.code.trim().toUpperCase();
    const existing = await prisma.category.findUnique({ where: { code: normalizedCode } });
    if (existing && existing.id !== categoryId) {
      throw new Error("VALIDATION_ERROR: El código de categoría ya existe.");
    }
  }

  const category = await prisma.category.update({
    where: { id: categoryId },
    data: {
      code: input.code?.trim().toUpperCase(),
      name: input.name?.trim(),
      parentId: input.parentId,
      isActive: input.isActive,
    },
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "catalog",
    action: "CATEGORY_UPDATE",
    entityType: "Category",
    entityId: category.id,
    metadataJson: { isActive: category.isActive },
  });

  return category;
}

/**
 * Filtro de doble conteo: identifica productos que son miembros DERIVADOS
 * (no canónicos) de una fusión activa. Su inventario vive en el producto canónico
 * y su propio balance queda en cero físico. Por eso NO deben contarse ni
 * mostrarse como stock independiente en reportes, valorización, alertas de
 * reposición ni listados operativos — solo como equivalencias.
 *
 * Uso típico (excluir derivados):
 *   where: { product: { NOT: derivedStockGroupMemberFilter() }, ... }
 * o, sobre Product directamente:
 *   where: { NOT: derivedStockGroupMemberFilter(), ... }
 */
export function derivedStockGroupMemberFilter(): Prisma.ProductWhereInput {
  return {
    stockGroupMemberships: {
      some: { isActive: true, isCanonical: false, stockGroup: { isActive: true } },
    },
  };
}

/** Excluye los miembros derivados de una fusión activa (ver derivedStockGroupMemberFilter). */
export function excludeDerivedStockGroupMembers(): Prisma.ProductWhereInput {
  return { NOT: derivedStockGroupMemberFilter() };
}

// branchProductScopeFilter vive en branch-product-scope.ts (Fase 3,
// prompt-flujo-velocidad.md) — separado de este archivo para que
// branch-visible-products-cache.ts lo pueda importar sin crear un ciclo
// (este archivo importa de vuelta esa cache más abajo, en listProducts).
export { branchProductScopeFilter } from "@/modules/catalog/branch-product-scope";

export async function listProducts(params: { q?: string; ids?: string[]; isActive?: boolean; branchId?: string; limit?: number; inStockOnly?: boolean; group?: boolean; excludeTimber?: boolean }) {
  const andClauses: Prisma.ProductWhereInput[] = [];
  if (params.excludeTimber) andClauses.push({ isTimber: false });

  // Fase 3 (prompt-flujo-velocidad.md): en vez de repetir las 4 condiciones
  // OR de branchProductScopeFilter (que Postgres reevalúa por subconsulta
  // correlacionada en cada búsqueda) se usa el set de ids ya resuelto y
  // cacheado 30s (branch-visible-products-cache.ts) — un filtro `id IN
  // (...)` directo. El resto de los llamadores de branchProductScopeFilter
  // (inventory/service.ts, replenishment-service.ts, timber/service.ts) no
  // son la ruta de búsqueda del POS — se dejan con el filtro directo.
  const textSql = params.q ? productSearchSql(params.q) : null;
  // Con búsqueda, la visibilidad va dentro de la consulta de coincidencias (abajo).
  if (params.branchId && !textSql) andClauses.push({ id: { in: await getVisibleProductIdsForBranch(params.branchId) } });

  // Parte A · Commit 2.2 (prompt-completo-pendientes-2026-10.md) — "Crear
  // carga de precios" desde Brain llega con una lista cerrada de productId
  // (?seedProductIds=), no una búsqueda de texto — un id IN directo, sin
  // tocar la lógica de búsqueda existente.
  if (params.ids && params.ids.length > 0) andClauses.push({ id: { in: params.ids } });

  // Antes de recortar: si no, los primeros por nombre sin stock tapan a los que sí tienen. Sin
  // sucursal (insumos de recetas) vale el stock de cualquiera. Un
  // derivado de fusión casi nunca tiene balance propio — su stock vive en el
  // canónico del grupo, así que también cuenta el del canónico.
  if (params.inStockOnly) {
    const hasStock: Prisma.InventoryBalanceListRelationFilter = { some: { quantityOnHand: { gt: 0 }, ...(params.branchId ? { branchId: params.branchId } : {}) } };
    andClauses.push({
      OR: [
        { inventoryBalances: hasStock },
        { stockGroupMemberships: { some: { isActive: true, stockGroup: { products: { some: { isCanonical: true, product: { inventoryBalances: hasStock } } } } } } },
        // Venta rápida: no tiene existencia propia, vale lo que alcancen sus partes (abajo).
        { recipesAsOutput: { some: { isActive: true, recipeType: SALE_KIT_RECIPE_TYPE } } },
      ],
    });
  }

  const limit = params.limit ?? 1000;
  // El stock (fusión de paquetes/sueltas) se calcula DESPUÉS de traer los
  // productos — no es expresable en el WHERE de Prisma — así que con
  // sucursal hay que sobre-pedir candidatos para no truncar de menos.
  const fetchTake = params.branchId ? Math.min(Math.max(limit * 5, 50), 500) : limit;

  // Búsqueda: primero TODOS los que coinciden (solo id/nombre, sin tildes ni
  // plural — productSearchSql), ordenados por relevancia, y recién ahí se
  // recorta. Antes se cortaba por orden alfabético y el buscado podía quedar fuera.
  let rankedIds: string[] | null = null;
  if (params.q && textSql) {
    const visibleIds = params.branchId ? await getVisibleProductIdsForBranch(params.branchId) : null;
    const matches = await prisma.$queryRaw<Array<{ id: string; name: string; sku: string }>>`
      SELECT p.id, p.name, p.sku FROM "Product" p
      WHERE ${textSql}
        ${params.isActive === undefined ? Prisma.empty : Prisma.sql`AND p."isActive" = ${params.isActive}`}
        ${params.excludeTimber ? Prisma.sql`AND p."isTimber" = false` : Prisma.empty}
        ${visibleIds ? Prisma.sql`AND p.id = ANY(${visibleIds})` : Prisma.empty}
        ${params.ids && params.ids.length > 0 ? Prisma.sql`AND p.id = ANY(${params.ids})` : Prisma.empty}
      LIMIT 3000`;
    rankedIds = rankProductMatches(matches, params.q).slice(0, fetchTake).map((m) => m.id);
    andClauses.push({ id: { in: rankedIds } });
  }

  const where: Prisma.ProductWhereInput = {
    isActive: params.isActive,
    ...(andClauses.length > 0 ? { AND: andClauses } : {}),
  };

  const products = await prisma.product.findMany({
    where,
    include: {
      category: true,
      // prompt-codigos-y-duplicados.md Fase 1 — todos los códigos del
      // producto, no solo el principal (Product.barcode), para que el
      // catálogo/POS resuelvan un escaneo o muestren el chip "+N códigos"
      // sin una consulta aparte.
      barcodes: { select: { code: true }, orderBy: { isPrimary: "desc" } },
      ...(params.branchId
        ? {
            branchProductSettings: {
              where: { branchId: params.branchId },
              select: { branchId: true, branchPrice: true, branchCost: true },
            },
            inventoryBalances: {
              where: { branchId: params.branchId },
              select: { branchId: true, quantityOnHand: true, closedPackageQuantity: true, looseUnitQuantity: true, weightedAverageCost: true },
            },
          }
        : {}),
    },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
    take: fetchTake,
  });

  // Ranking en memoria (solo tiene sentido con búsqueda activa) + agrupación
  // por familia opcional (la pide el POS via ?group=true).
  // Orden por relevancia → (con sucursal) lo que tiene existencia primero → recorte → familias.
  function finalize<T extends { id: string; name: string; sku: string; category?: { name: string } | null; availableSaleStock?: number | null }>(
    rows: T[],
  ): T[] | FamilyGroup<T>[] {
    let ordered = rows;
    if (rankedIds) {
      const position = new Map(rankedIds.map((id, i) => [id, i]));
      ordered = [...rows].sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
    } else if (params.q) {
      ordered = rankProductMatches(rows, params.q);
    }
    if (params.branchId) {
      const hasStock = (p: T) => (p.availableSaleStock ?? 0) > 0;
      // inStockOnly oculta lo que no hay; si no, igual se muestra (marcado "Sin stock") pero al final.
      ordered = params.inStockOnly ? ordered.filter(hasStock) : params.q ? [...ordered.filter(hasStock), ...ordered.filter((p) => !hasStock(p))] : ordered;
      ordered = ordered.slice(0, limit);
    }
    return params.group ? groupProductsByFamily(ordered) : ordered;
  }

  if (!params.branchId) {
    return finalize(products.map((p) => ({ ...p, barcodes: p.barcodes.map((b) => b.code) })));
  }

  // En paralelo: cada viaje a la base cuenta en cada tecla del buscador.
  const [mapped, kits] = await Promise.all([batchMapProductsWithBranchInventory(products, params.branchId), getSaleKits(products.map((p) => p.id))]);
  if (kits.size > 0) {
    const partIds = [...new Set([...kits.values()].flatMap((k) => k.components.map((c) => c.productId)))];
    const parts = await batchMapProductsWithBranchInventory(
      await prisma.product.findMany({
        where: { id: { in: partIds } },
        include: {
          branchProductSettings: { where: { branchId: params.branchId }, select: { branchId: true, branchPrice: true, branchCost: true } },
          inventoryBalances: { where: { branchId: params.branchId }, select: { branchId: true, quantityOnHand: true, closedPackageQuantity: true, looseUnitQuantity: true, weightedAverageCost: true } },
        },
      }),
      params.branchId,
    );
    const partStock = new Map(parts.map((p) => [p.id, p.availableSaleStock ?? 0]));
    for (const p of mapped) {
      const kit = kits.get(p.id);
      if (kit) Object.assign(p, { availableSaleStock: saleKitUnitsAvailable(kit, partStock), availableStock: saleKitUnitsAvailable(kit, partStock) });
    }
  }
  return finalize(mapped);
}

/**
 * Check if a SKU is available (not taken by another product).
 * Returns { available, normalizedSku, existingProductId? }
 */
export async function checkSkuAvailable(sku: string, excludeProductId?: string) {
  const normalized = normalizeManualSku(sku);
  if (!normalized) return { available: true, normalizedSku: "", existingProductId: null };

  const existing = await prisma.product.findUnique({
    where: { sku: normalized },
    select: { id: true, sku: true, name: true },
  });

  if (!existing) return { available: true, normalizedSku: normalized, existingProductId: null };
  if (excludeProductId && existing.id === excludeProductId) return { available: true, normalizedSku: normalized, existingProductId: null };

  return { available: false, normalizedSku: normalized, existingProductId: existing.id, existingProductName: existing.name };
}

// "merged_alias" — prompt-codigos-y-duplicados.md Fase 3: el SKU de un
// producto ya fusionado (Product.mergedIntoProductId) resuelve al
// producto VIVO con este matchedBy, no al fusionado (inactivo). Los
// códigos de barra no necesitan este camino — se reasignan al vivo en el
// momento de fusionar (product-merge-service.ts).
export type ProductByCodeMatch = "barcode" | "sku" | "merged_alias" | null;

export type ProductByCodeResult = {
  id: string;
  name: string;
  sku: string;
  barcode: string | null;
  unit: string;
  standardSalePrice: Prisma.Decimal;
  isActive: boolean;
  category: { id: string; code: string; name: string };
};

function selectProductByCode(db: Prisma.TransactionClient | typeof prisma, where: Prisma.ProductWhereUniqueInput) {
  return db.product.findUnique({
    where,
    select: {
      id: true,
      name: true,
      sku: true,
      mergedIntoProductId: true,
      barcode: true,
      unit: true,
      standardSalePrice: true,
      isActive: true,
      category: { select: { id: true, code: true, name: true } },
    },
  });
}

/**
 * prompt-alta-productos-qr.md Fase 1 — coincidencia EXACTA (nunca difusa:
 * un código parecido no es el mismo producto) contra barcode primero, sku
 * después. El código se normaliza con la MISMA regla que lib/scanner.ts
 * (trim + sin espacios) antes de comparar.
 */
export async function findProductByCode(
  rawCode: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<{ product: ProductByCodeResult | null; matchedBy: ProductByCodeMatch }> {
  const code = normalizeScannedCode(rawCode);
  if (!code) return { product: null, matchedBy: null };

  // prompt-codigos-y-duplicados.md Fase 1 — ProductBarcode es la fuente de
  // verdad para TODOS los códigos de un producto (principal + secundarios:
  // otro proveedor, empaque nuevo). Se busca acá PRIMERO, no solo contra
  // Product.barcode (que ahora es nada más el espejo del principal), para
  // que un código secundario también resuelva al producto correcto.
  const byBarcodeTable = await db.productBarcode.findUnique({
    where: { code },
    select: { productId: true },
  });
  if (byBarcodeTable) {
    const product = await selectProductByCode(db, { id: byBarcodeTable.productId });
    if (product) return { product, matchedBy: "barcode" };
  }

  const bySku = await selectProductByCode(db, { sku: code });
  if (bySku) {
    // Fase 3 — el SKU viejo de un producto ya FUSIONADO sigue resolviendo,
    // pero al VIVO (A), no a B (que ya no se vende). Los códigos de barra
    // de B ya se reasignaron a A al fusionar (product-merge-service.ts) —
    // esto solo cubre el caso del SKU, que B conserva tal cual.
    if (bySku.mergedIntoProductId) {
      const survivor = await selectProductByCode(db, { id: bySku.mergedIntoProductId });
      if (survivor) return { product: survivor, matchedBy: "merged_alias" };
    }
    return { product: bySku, matchedBy: "sku" };
  }

  return { product: null, matchedBy: null };
}

/**
 * prompt-alta-productos-qr.md Fase 1 — código interno (HMR-<sku>) para
 * productos sin código de fábrica. Solo se asigna si el producto NO tiene
 * barcode todavía; si ya tiene uno, se rechaza sin tocarlo (el llamador lo
 * traduce a 409).
 */
export async function assignInternalBarcode(
  productId: string,
  actorUserId: string,
  db: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const product = await db.product.findUniqueOrThrow({
    where: { id: productId },
    select: { id: true, name: true, sku: true, barcode: true },
  });
  if (product.barcode) {
    throw new Error("BARCODE_ALREADY_SET: el producto ya tiene un código de barras.");
  }

  // prompt-codigos-y-duplicados.md Fase 1 — ya no escribe Product.barcode
  // directo: delega en addBarcode (product-barcode-service.ts), que crea la
  // fila en ProductBarcode (kind INTERNAL, principal porque es la primera) y
  // refleja el mirror en Product.barcode en el mismo golpe, auditando
  // adentro del `db` recibido.
  const barcode = buildInternalBarcode(product.sku);
  const created = await addBarcode({ productId, rawCode: barcode, kind: "INTERNAL", actorUserId }, db);

  return { id: product.id, name: product.name, sku: product.sku, barcode: created.code };
}

/**
 * Preview auto-generated SKU for a product name + category.
 */
export async function previewAutoSku(input: { productName: string; categoryId: string }) {
  const category = await prisma.category.findUnique({
    where: { id: input.categoryId },
    select: { code: true, name: true },
  });
  const sku = await generateSkuForProduct(prisma, {
    productName: input.productName,
    categoryName: category?.name ?? null,
  });
  return { sku };
}

export async function suggestProductSku(input: { productName: string; categoryId: string; productId?: string }) {
  const category = await prisma.category.findUnique({
    where: { id: input.categoryId },
    select: { code: true, name: true, isActive: true },
  });
  if (!category?.isActive) throw new Error("VALIDATION_ERROR: categoria invalida o inactiva.");

  const suggestedSku = await generateSkuForProduct(prisma, {
    productName: input.productName,
    categoryName: category.name,
  });
  const availability = await checkSkuAvailable(suggestedSku, input.productId);

  return {
    suggestedSku,
    categoryCode: category.code,
    reason: `SKU sugerido por categoria ${category.name} y nombre del producto.`,
    isAvailable: availability.available,
  };
}

export { BarcodeAlreadyExistsError };

function isBarcodeUniqueViolation(error: Prisma.PrismaClientKnownRequestError): boolean {
  const target = error.meta?.target;
  if (Array.isArray(target)) return target.includes("barcode");
  if (typeof target === "string") return target.includes("barcode");
  return false;
}

export async function createProduct(input: {
  sku?: string | null;
  barcode?: string | null;
  name: string;
  brand?: string | null;
  size?: string | null;
  description?: string | null;
  categoryId: string;
  unit: string;
  allowsFraction: boolean;
  standardSalePrice: number;
  isTimber: boolean;
  presentationOf?: PresentationOfInput;
  actorUserId: string;
}) {
  const category = await prisma.category.findUnique({
    where: { id: input.categoryId },
    select: { id: true, name: true, isActive: true },
  });
  if (!category?.isActive) throw new Error("VALIDATION_ERROR: categoria invalida o inactiva.");

  // Validate manual SKU uniqueness before generation
  if (input.sku?.trim()) {
    const check = await checkSkuAvailable(input.sku);
    if (!check.available) {
      throw new Error(`VALIDATION_ERROR: El SKU "${check.normalizedSku}" ya existe (producto: ${check.existingProductName}).`);
    }
  }

  const sku = await generateSkuForProduct(prisma, {
    productName: input.name,
    categoryName: category.name,
    sku: input.sku,
  });
  if (!sku) throw new Error("VALIDATION_ERROR: no se pudo generar un SKU valido.");

  let product;
  try {
    // prompt-codigos-y-duplicados.md Fase 1 — ProductBarcode es la fuente de
    // verdad para el scan (findProductByCode ya no mira Product.barcode
    // directo); un producto creado con código tiene que nacer con su fila en
    // ProductBarcode en la MISMA transacción, o quedaría invisible al
    // escanearlo. addBarcode hace su propio chequeo de duplicados contra esa
    // tabla — el catch de P2002 de abajo sigue siendo el de Product.barcode
    // (dispara primero, dentro de product.create).
    product = await prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          sku,
          barcode: input.barcode ?? null,
          name: composeProductName(input.name, { brand: input.brand, size: input.size }),
          brand: normalizeBrand(input.brand),
          size: normalizeSize(input.size),
          description: input.description ?? null,
          categoryId: input.categoryId,
          // Como presentación, su unidad ES la de venta en la fusión.
          unit: canonicalizePresentationUnit(input.presentationOf?.saleUnit ?? input.unit),
          allowsFraction: input.allowsFraction,
          standardSalePrice: new Prisma.Decimal(input.standardSalePrice),
          isTimber: input.isTimber,
        },
      });
      if (created.brand) await upsertBrandOption(tx, { productId: created.id, brand: created.brand });
      if (input.barcode?.trim()) {
        await addBarcode(
          { productId: created.id, rawCode: input.barcode, kind: classifyBackfillBarcode(input.barcode).kind, actorUserId: input.actorUserId },
          tx,
        );
      }
      if (input.presentationOf) {
        await attachNewProductAsPresentationTx(tx, { ...input.presentationOf, newProductId: created.id, actorUserId: input.actorUserId });
      }
      try {
        await refreshProductStateTx(tx, [created.id]);
      } catch {
        // Nunca debe tumbar el alta real.
      }
      return created;
    }, input.presentationOf ? { timeout: 20000, maxWait: 10000 } : undefined); // mismo margen que editar una fusión (rebuild por sucursal)
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002" && isBarcodeUniqueViolation(error) && input.barcode) {
      const existing = await prisma.product.findUnique({
        where: { barcode: input.barcode },
        select: { id: true, name: true, sku: true, barcode: true },
      });
      if (existing?.barcode) {
        throw new BarcodeAlreadyExistsError(
          `Ya existe un producto con el código "${input.barcode}" (${existing.name}).`,
          { id: existing.id, name: existing.name, sku: existing.sku, barcode: existing.barcode },
        );
      }
    }
    throw error;
  }

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "catalog",
    action: "PRODUCT_CREATE",
    entityType: "Product",
    entityId: product.id,
  });

  return product;
}

/**
 * prompt-precios-costos-una-sola-fuente.md — pura, sin DB: aislada para
 * poder probar el sync sin base de datos, mismo principio que
 * decidePriceBandPath/isPriceStaleAgainstCost en otros módulos.
 *
 * "el margen no cuadra" — resolveCostChain (catalog/effective-pricing.ts,
 * la única resolución de costo del sistema — docs/COSTO-UNA-FUENTE.md)
 * prioriza averageCost SOBRE globalCost cuando averageCost no es null.
 * updateGlobalProductCostForReceiptTx (purchase-orders/service.ts, recibir
 * una orden de compra) SIEMPRE escribe los dos campos al mismo valor — su
 * propio test (global-cost-update.test.ts) lo deja explícito: "un solo
 * precio de compra para toda la empresa". Esta función existía en
 * updateProduct escribiendo SOLO globalCost: para cualquier producto que
 * alguna vez recibió una compra (averageCost ya no es null), la edición
 * manual de "Costo de compra" quedaba tapada para siempre por el
 * averageCost viejo — se guarda bien, el input muestra el valor nuevo, pero
 * el costo efectivo en TODAS las pantallas (Precios y costos, POS, Brain,
 * la Bandeja) seguía calculando con el costo de la última compra real.
 */
export function buildGlobalCostUpdateFields(input: { globalCost: number | null | undefined; actorUserId: string; now: Date }): {
  globalCost: Prisma.Decimal | null | undefined;
  averageCost: Prisma.Decimal | null | undefined;
  costUpdatedAt: Date | undefined;
  costUpdatedByUserId: string | undefined;
  costSource: "GLOBAL" | null | undefined;
} {
  if (input.globalCost === undefined) {
    return { globalCost: undefined, averageCost: undefined, costUpdatedAt: undefined, costUpdatedByUserId: undefined, costSource: undefined };
  }
  const decimalValue = input.globalCost === null ? null : new Prisma.Decimal(input.globalCost);
  return {
    globalCost: decimalValue,
    averageCost: decimalValue,
    costUpdatedAt: input.now,
    costUpdatedByUserId: input.actorUserId,
    costSource: decimalValue === null ? null : "GLOBAL",
  };
}

/**
 * "el ultimo costo que se meta es el que gana en las fusiones... con las
 * derivadas y la factorización equivalente al producto se ajuste" — entrar
 * el costo por CUALQUIER presentación de una fusión (no solo la canónica),
 * y que el factor YA VALIDADO de esa fusión lo convierta, en vez de
 * bloquear con FUSION_COST_WRITE_NOT_ALLOWED y obligar a hacer la división
 * a mano en otra pantalla — exactamente el tipo de conversión manual que
 * originó buena parte de los datos mal cargados de esta sesión (piedrín,
 * arena: alguien sabe el costo del quintal/metro, no el de la varilla/lata
 * suelta, y tiene que convertir en la cabeza antes de poder escribirlo).
 *
 * Pura, sin DB — aislada para probar la conversión exacta sin base de
 * datos, mismo principio que buildGlobalCostUpdateFields. Sigue habiendo
 * UNA sola fuente de verdad — el canónico — y un derivado SIGUE sin
 * guardar nunca un costo propio: "1 quintal = 780, 1 quintal = 30
 * varillas" redirige a escribir 26 en la varilla (canónico), no 780 en el
 * quintal. Esto NO es "el último que se guarda gana tal cual" (eso
 * reabriría el desfase 18.6× de arena: un valor sin convertir pisando el
 * WAC real) — es "el último que se guarda, convertido por el factor
 * conocido, es la fuente" — el canónico sigue siendo el único lugar donde
 * el costo realmente vive.
 */
export function resolveGlobalCostWriteTarget(input: {
  requestedProductId: string;
  enteredCost: number;
  conversion: { isCanonical: boolean; canonicalProductId: string; conversionFactor: Prisma.Decimal | number } | null | undefined;
}): { targetProductId: string; costForTarget: number; redirected: boolean } {
  if (!input.conversion || input.conversion.isCanonical) {
    return { targetProductId: input.requestedProductId, costForTarget: input.enteredCost, redirected: false };
  }
  const factor = Number(input.conversion.conversionFactor);
  if (!Number.isFinite(factor) || factor <= 0) {
    throw new Error("VALIDATION_ERROR: El factor de conversión de esta presentación no es válido.");
  }
  return { targetProductId: input.conversion.canonicalProductId, costForTarget: input.enteredCost / factor, redirected: true };
}

export async function updateProduct(productId: string, input: {
  sku?: string;
  skuUpdateMode?: "KEEP_CURRENT" | "USE_SUGGESTED";
  suggestedSku?: string;
  barcode?: string | null;
  name?: string;
  brand?: string | null;
  size?: string | null;
  description?: string | null;
  categoryId?: string;
  unit?: string;
  allowsFraction?: boolean;
  standardSalePrice?: number;
  isActive?: boolean;
  globalCost?: number | null;
  allowHighUnitCost?: boolean;
  /** Confirma explícitamente un standardSalePrice que se desvía >15% del precio implícito de fusión (Parte A.2) — mismo patrón que overridePriceConfirmed para branchPrice. */
  overridePriceConfirmed?: boolean;
  actorUserId: string;
}) {
  const previous = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, sku: true, name: true, brand: true, size: true, categoryId: true, category: { select: { name: true } }, standardSalePrice: true, globalCost: true },
  });
  if (!previous) throw new Error("NOT_FOUND");
  // Marca y medida: el nombre se recompone "BASE MEDIDA (MARCA)" (brand-name.ts).
  const brandTouched = input.brand !== undefined || input.size !== undefined || input.name !== undefined;
  const nextSize = input.size !== undefined ? normalizeSize(input.size) : previous.size;
  const nextBrand = input.brand !== undefined ? normalizeBrand(input.brand) : previous.brand;
  const nextName = brandTouched ? composeProductName(input.name ?? previous.name, { brand: nextBrand, size: nextSize }, previous) : undefined;
  // prompt-wac-desactivar.md/docs/WAC-DESACTIVADO.md — leído una vez,
  // usado más abajo tanto para el costo efectivo del canónico (desvío de
  // precio) como para el guard "costo de paquete como costo unitario"
  // (que compara contra el WAC — sin sentido dejarlo activo si el WAC ya
  // no es la fuente de verdad, ver Parte 2 del prompt).
  const wacEnabled = await isWacDrivesCostChainEnabled();

  // En una fusión la unidad ES la "se vende por" del miembro (y Product.unit
  // la refleja): cambiarla acá la cambia en la fusión, por updateStockGroup —
  // misma validación (no repetir unidad entre presentaciones) y el factor
  // queda igual. Antes se rechazaba y había que ir a Presentaciones.
  const nextUnit = input.unit !== undefined ? canonicalizePresentationUnit(input.unit) : undefined;
  if (nextUnit !== undefined) {
    const member = await prisma.productStockGroupMember.findFirst({
      where: { productId, isActive: true, stockGroup: { isActive: true } },
      select: { stockGroupId: true, saleUnit: true, stockGroup: { select: { products: { where: { isActive: true } } } } },
    });
    if (member && canonicalizePresentationUnit(member.saleUnit) !== nextUnit) {
      await updateStockGroup(member.stockGroupId, {
        members: member.stockGroup.products.map((m) => ({
          productId: m.productId,
          saleUnit: m.productId === productId ? nextUnit : m.saleUnit,
          conversionFactor: Number(m.conversionFactor),
          isCanonical: m.isCanonical,
          isPackagePresentation: m.isPackagePresentation,
        })),
      }, input.actorUserId);
    }
  }

  // "el ultimo costo que se meta es el que gana en las fusiones... con las
  // derivadas y la factorización equivalente al producto se ajuste" — el
  // costo de un miembro DERIVADO de una fusión sigue viviendo SOLO en el
  // canónico (prompt-costos-precios-fusion.md §2.1 — el bug de fondo era la
  // LATA DE ARENA con globalCost=1.00 tapando el WAC real del canónico, y
  // eso sigue exactamente igual de prohibido), pero ya no se rechaza el
  // pedido sin más: se REDIRIGE, convertido por el factor de esta fusión —
  // ya validado al crear/editar la fusión, no algo que se inventa acá — al
  // canónico. resolveGlobalCostWriteTarget decide a dónde y con qué valor.
  let costRedirect: { targetProductId: string; costForTarget: number } | null = null;
  const needsConversionLookup = (input.globalCost !== undefined && input.globalCost !== null) || input.standardSalePrice !== undefined;
  const conversion = needsConversionLookup ? await getProductStockConversion(prisma, productId) : null;

  // "que el WAC deje de moverse sin que nadie lo decida" ya distinguió costo
  // (un hecho físico, uno por grupo) de WAC. Esta vuelta distingue costo de
  // PRECIO: el costo de un derivado SIGUE redirigiéndose al canónico (abajo,
  // sin tocar) porque hay UN material físico y UN costo real. El precio es
  // una decisión comercial POR PRESENTACIÓN — vender el metro más barato por
  // lata que la lata suelta es descuento por volumen legítimo, no un error a
  // corregir empujándolo a todo el grupo. standardSalePrice de un derivado
  // se escribe SIEMPRE en el producto solicitado, nunca se redirige.
  //
  // Lo que SÍ se hace es avisar (no bloquear) cuando el precio tecleado se
  // desvía mucho del implícito (canónico × factor) — para que la decisión
  // sea visible, no silenciosa. Mismo mecanismo que branchPrice
  // (FUSION_PRICE_OVERRIDE_CONFIRMATION_REQUIRED, catalog-inventory/service.ts),
  // reusado acá con su propio umbral y su propio flag de confirmación.
  if (input.standardSalePrice !== undefined && conversion && !conversion.isCanonical && !input.overridePriceConfirmed) {
    const canonicalProduct = await prisma.product.findUnique({
      where: { id: conversion.canonicalProductId },
      select: { sku: true, standardSalePrice: true, globalCost: true, averageCost: true, lastPurchaseCost: true },
    });
    if (canonicalProduct) {
      const factor = Number(conversion.conversionFactor);
      const balances = await prisma.inventoryBalance.findMany({
        where: { productId: conversion.canonicalProductId },
        select: { quantityOnHand: true, weightedAverageCost: true },
      });
      const canonicalWac = aggregateWeightedAverageCost(
        balances.map((b) => ({ quantityOnHand: Number(b.quantityOnHand), weightedAverageCost: Number(b.weightedAverageCost) })),
      );
      // docs/COSTO-UNA-FUENTE.md #6 — resolveEffectivePricingFromParts (la
      // MISMA función que resuelve costo/precio efectivo en todo el motor,
      // ya usada arriba en este archivo para mapSingleProductWithBranchInventory),
      // no una cascada propia. Sin branchId: updateProduct edita
      // standardSalePrice, el precio GENERAL de la presentación, no uno por
      // sucursal — branchCost/branchPrice van en null a propósito, no una
      // sucursal inventada. effectiveCost sale igual de
      // resolveCostChain+resolveFusionMemberCost por dentro.
      // prompt-wac-desactivar.md/docs/WAC-DESACTIVADO.md — canonicalWac se
      // sigue calculando (no se borra el dato), solo se le pasa a
      // resolveCostChain condicionado al flag (leído arriba, al inicio de
      // updateProduct).
      const effective = resolveEffectivePricingFromParts({
        productId,
        standardSalePrice: previous.standardSalePrice,
        globalCost: null,
        averageCost: null,
        lastPurchaseCost: null,
        branchPrice: null,
        branchCost: null,
        weightedAverageCost: null,
        fusion: {
          conversionFactor: conversion.conversionFactor,
          canonicalBranchCost: null,
          canonicalAverageCost: canonicalProduct.averageCost,
          canonicalGlobalCost: canonicalProduct.globalCost,
          canonicalLastPurchaseCost: canonicalProduct.lastPurchaseCost,
          canonicalBaseWeightedAverageCost: canonicalWac !== null ? new Prisma.Decimal(canonicalWac) : null,
          canonicalBranchPrice: null,
          canonicalStandardSalePrice: canonicalProduct.standardSalePrice,
        },
      }, wacEnabled);
      const effectiveCostRaw = effective.effectiveCost !== null ? Number(effective.effectiveCost) : 0;
      const deviationCheck = evaluatePriceDeviationFromFusion({
        enteredPrice: input.standardSalePrice,
        canonicalStandardSalePrice: Number(canonicalProduct.standardSalePrice),
        conversionFactor: factor,
        effectiveCost: effectiveCostRaw > 0 ? effectiveCostRaw : null,
        confirmed: input.overridePriceConfirmed,
      });
      if (deviationCheck.deviates) throw new Error(deviationCheck.message!);
    }
  }

  if (input.globalCost !== undefined && input.globalCost !== null) {
    const resolved = resolveGlobalCostWriteTarget({
      requestedProductId: productId,
      enteredCost: input.globalCost,
      conversion,
    });
    if (resolved.redirected) costRedirect = { targetProductId: resolved.targetProductId, costForTarget: resolved.costForTarget };

    // "asegura el motor de mejor manera" — un producto que a veces se
    // compra suelto y a veces en bulto (HIERRO: a veces varilla, a veces
    // tercio de 30) puede terminar con el costo del BULTO tecleado a mano
    // en el campo de costo del CANÓNICO (por unidad base) — exactamente la
    // confusión que corrompe el costo derivado de todo el grupo, porque
    // TODOS los derivados calculan desde acá. wac.ts ya tiene este guard
    // (detectPackageCostAsUnitCost) para movimientos de inventario
    // (compras, ajustes) — nunca corría en esta pantalla, que edita el
    // costo directo sin pasar por un movimiento. Solo aplica al canónico
    // de un grupo con presentaciones de escala real (factor >= 4, mismo
    // umbral que el guard de movimientos) — un producto suelto o sin
    // fusión no tiene con qué confundirse. NO aplica cuando se redirige
    // desde un derivado: ahí no hay ambigüedad que atrapar — se sabe con
    // certeza qué presentación se tecleó, la conversión es exacta por el
    // factor ya validado, no una sospecha sobre un campo único que podría
    // significar dos cosas distintas.
    // prompt-wac-desactivar.md/docs/WAC-DESACTIVADO.md — este guard compara
    // el costo nuevo contra el WAC; sin sentido dejarlo activo comparando
    // contra un número que dejó de ser la fuente de verdad. wac.ts no se
    // toca — el guard sigue existiendo tal cual, solo se salta la llamada.
    if (wacEnabled && conversion?.isCanonical) {
      const siblings = await prisma.productStockGroupMember.findMany({
        where: { stockGroupId: conversion.stockGroupId, isActive: true, isCanonical: false },
        select: { conversionFactor: true },
      });
      const packageFactor = maxPackageFactorForSanityCheck(siblings.map((s) => s.conversionFactor));
      if (packageFactor) {
        const wacAgg = await prisma.inventoryBalance.aggregate({
          where: { productId },
          _max: { weightedAverageCost: true },
        });
        const referenceWac = wacAgg._max.weightedAverageCost;
        if (referenceWac) {
          detectPackageCostAsUnitCost({
            inbound: true,
            baseMovementUnitCost: new Prisma.Decimal(input.globalCost),
            existingWac: referenceWac,
            packageFactor,
            allowHighUnitCost: input.allowHighUnitCost,
          });
        }
      }
    }
  }

  // Auditoría 2026-07-22 (ALTO Catálogo): bloqueo de precio bajo costo,
  // ausente hasta ahora en la edición de producto global.
  //
  // "revisa todo completo" (bug reportado dos veces, captura de Precios y
  // costos) — este chequeo comparaba el costo nuevo contra standardSalePrice,
  // el precio GENERAL del producto. Verificado en todo el frontend: NO
  // existe ningún editor de standardSalePrice para un producto ya creado —
  // se fija una sola vez, en el formulario "Crear producto", y nunca más.
  // Cuando se edita SOLO el costo de compra (el único camino real que toca
  // este código), el bloqueo era un callejón sin salida: "corrige el costo
  // y el precio juntos" (el propósito original de este guard, ver arriba)
  // es imposible de cumplir para un precio que no tiene dónde corregirse.
  //
  // El riesgo que prevenía — una sucursal SIN precio propio vendiendo bajo
  // costo por el respaldo a standardSalePrice (STANDARD en effective-
  // pricing.ts) — sigue visible, no silenciado: son exactamente los badges
  // "Precio bajo costo" / margen en rojo que ya muestran Precios y costos,
  // Precios vigentes y la bandeja. Mismo criterio que "margen bajo la
  // política de categoría": se avisa, no se bloquea sin salida — la
  // diferencia con el resto de los casos de este guard (edición conjunta,
  // precio de sucursal, importación) es que ESOS sí tienen con qué
  // corregirse en el acto; este no.
  if (input.standardSalePrice !== undefined || input.globalCost !== undefined) {
    const nextPrice = input.standardSalePrice !== undefined ? input.standardSalePrice : Number(previous.standardSalePrice);
    const nextCost = input.globalCost !== undefined
      ? input.globalCost
      : (previous.globalCost === null ? null : Number(previous.globalCost));
    const editingCostAlone = input.standardSalePrice === undefined && input.globalCost !== undefined;
    if (!editingCostAlone) {
      assertPriceNotBelowCost({ price: nextPrice, cost: nextCost });
    }
  }

  let nextCategory: { id: string; name: string; isActive: boolean } | null = null;
  if (input.categoryId) {
    nextCategory = await prisma.category.findUnique({
      where: { id: input.categoryId },
      select: { id: true, name: true, isActive: true },
    });
    if (!nextCategory?.isActive) throw new Error("VALIDATION_ERROR: categoria invalida o inactiva.");
  }

  let nextSku: string | undefined;
  const requestedSku = input.skuUpdateMode === "USE_SUGGESTED" ? input.suggestedSku : input.sku;
  if (requestedSku !== undefined && input.skuUpdateMode !== "KEEP_CURRENT") {
    const normalizedSku = normalizeManualSku(requestedSku);
    if (!normalizedSku) throw new Error("VALIDATION_ERROR: SKU invalido.");
    const check = await checkSkuAvailable(normalizedSku, productId);
    if (!check.available) {
      throw new Error(`VALIDATION_ERROR: El SKU "${check.normalizedSku}" ya existe (producto: ${check.existingProductName}).`);
    }
    nextSku = normalizedSku;
  }

  const now = new Date();
  // El costo del producto SOLICITADO solo se toca cuando NO hay redirección
  // (producto suelto, o el propio canónico) — un derivado sigue sin guardar
  // jamás su propio costo: hay UN material físico, UN costo real. El PRECIO
  // ya no sigue esta regla (Parte A) — standardSalePrice se escribe SIEMPRE
  // en el producto solicitado, sea canónico o derivado: es una decisión
  // comercial por presentación, no un hecho físico compartido.
  const globalCostFields = costRedirect
    ? { globalCost: undefined, averageCost: undefined, costUpdatedAt: undefined, costUpdatedByUserId: undefined, costSource: undefined }
    : buildGlobalCostUpdateFields({ globalCost: input.globalCost, actorUserId: input.actorUserId, now });
  const standardSalePriceForRequested = input.standardSalePrice === undefined
    ? undefined
    : new Prisma.Decimal(input.standardSalePrice);

  // La escritura al canónico (SOLO si hubo redirección de costo) va en la
  // MISMA transacción que la del producto solicitado: si una falla, la otra
  // no debe quedar aplicada sola con un valor a medio redirigir.
  const { product, canonicalUpdate } = await prisma.$transaction(async (tx) => {
    const updated = await tx.product.update({
      where: { id: productId },
      data: {
        sku: nextSku,
        name: nextName,
        brand: input.brand !== undefined ? nextBrand : undefined,
        size: input.size !== undefined ? nextSize : undefined,
        description: input.description,
        categoryId: input.categoryId,
        unit: nextUnit,
        allowsFraction: input.allowsFraction,
        standardSalePrice: standardSalePriceForRequested,
        isActive: input.isActive,
        ...globalCostFields,
      },
    });
    if (input.brand !== undefined && nextBrand) await upsertBrandOption(tx, { productId, brand: nextBrand });

    // prompt-codigos-y-duplicados.md Fase 1 — ya no se escribe Product.barcode
    // directo acá: se delega en replacePrimaryBarcode (product-barcode-service.ts),
    // que valida duplicados contra OTRO producto (BarcodeAlreadyExistsError)
    // y mantiene ProductBarcode como fuente de verdad. El objeto devuelto
    // refleja el barcode FINAL (no el de antes de este golpe).
    let finalBarcode = updated.barcode;
    if (input.barcode !== undefined) {
      const result = await replacePrimaryBarcode(productId, input.barcode, input.actorUserId, tx);
      finalBarcode = result.code;
    }

    let canonicalUpdate: { productId: string; sku: string; newCost: number } | null = null;
    if (costRedirect) {
      const canonicalCostFields = buildGlobalCostUpdateFields({ globalCost: costRedirect.costForTarget, actorUserId: input.actorUserId, now });
      const canonicalProduct = await tx.product.update({
        where: { id: costRedirect.targetProductId },
        data: canonicalCostFields,
        select: { id: true, sku: true },
      });
      canonicalUpdate = {
        productId: canonicalProduct.id,
        sku: canonicalProduct.sku,
        newCost: costRedirect.costForTarget,
      };
    }

    try {
      const stateProductIds = canonicalUpdate ? [productId, canonicalUpdate.productId] : [productId];
      await refreshProductStateTx(tx, stateProductIds);
    } catch {
      // Nunca debe tumbar la edición real.
    }

    return { product: { ...updated, barcode: finalBarcode }, canonicalUpdate };
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "catalog",
    action: previous.categoryId !== product.categoryId && previous.sku !== product.sku
      ? "PRODUCT_CATEGORY_AND_SKU_CHANGED"
      : previous.categoryId !== product.categoryId
        ? "PRODUCT_CATEGORY_CHANGED"
        : previous.sku !== product.sku
          ? "PRODUCT_SKU_CHANGED"
          : "PRODUCT_UPDATE",
    entityType: "Product",
    entityId: product.id,
    metadataJson: {
      isActive: product.isActive,
      oldSku: previous.sku,
      newSku: product.sku,
      oldCategoryId: previous.categoryId,
      newCategoryId: product.categoryId,
      oldCategoryName: previous.category?.name ?? null,
      newCategoryName: nextCategory?.name ?? previous.category?.name ?? null,
      skuChanged: previous.sku !== product.sku,
      categoryChanged: previous.categoryId !== product.categoryId,
      skuUpdateMode: input.skuUpdateMode ?? "KEEP_CURRENT",
      ...(canonicalUpdate ? {
        costEnteredViaDerivedPresentation: true,
        canonicalProductId: canonicalUpdate.productId,
        canonicalSku: canonicalUpdate.sku,
        enteredCost: input.globalCost,
        canonicalCostApplied: canonicalUpdate.newCost,
      } : {}),
    },
  });

  // Trazabilidad del lado del canónico también — quien revise SU auditoría
  // (no la del derivado por el que se entró el dato) tiene que poder ver
  // de dónde vino el cambio, igual que ya hace updateGlobalProductCostForReceiptTx
  // para las recepciones de compra. Solo costo: el precio (Parte A) ya no
  // se redirige, así que el canónico nunca cambia de precio por esta vía.
  if (canonicalUpdate) {
    await logAuditEvent({
      actorUserId: input.actorUserId,
      module: "catalog",
      action: "PRODUCT_GLOBAL_COST_UPDATED",
      entityType: "Product",
      entityId: canonicalUpdate.productId,
      metadataJson: {
        newGlobalCost: canonicalUpdate.newCost,
        source: "DERIVED_PRESENTATION_COST_ENTRY",
        enteredViaProductId: product.id,
        enteredViaSku: product.sku,
        enteredCost: input.globalCost,
      },
    });
  }

  // Parte B.1 — "ninguna escritura de precio queda sin rastro". Toda
  // escritura de standardSalePrice, sin excepción, deja PRODUCT_PRICE_CHANGED
  // con el antes/después, quién, y el origen (esta función sirve tanto a
  // Precios y costos como al panel de Fusiones, de ahí la distinción).
  if (input.standardSalePrice !== undefined && Number(previous.standardSalePrice) !== input.standardSalePrice) {
    await logAuditEvent({
      actorUserId: input.actorUserId,
      module: "catalog",
      action: "PRODUCT_PRICE_CHANGED",
      entityType: "Product",
      entityId: product.id,
      metadataJson: {
        productId: product.id,
        sku: product.sku,
        previousPrice: Number(previous.standardSalePrice),
        newPrice: input.standardSalePrice,
        field: "standardSalePrice",
        origin: conversion && !conversion.isCanonical ? "fusion" : "catalogo",
        deviationConfirmed: Boolean(input.overridePriceConfirmed),
      },
    });
  }

  return product;
}



/**
 * Delete product if it has no sales/movements, otherwise deactivate it.
 * Returns { action: "DELETED" | "DEACTIVATED", reason: string }
 */
export async function deleteOrDeactivateProduct(productId: string, actorUserId: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, sku: true, name: true, isActive: true },
  });
  if (!product) throw new Error("NOT_FOUND");

  // Check for sales
  const salesCount = await prisma.saleOrderLine.count({ where: { productId } });
  // Check for inventory movements
  const movementsCount = await prisma.inventoryMovement.count({ where: { productId } });
  // Check for transfer lines
  const transfersCount = await prisma.transferLine.count({ where: { productId } });

  const hasDependencies = salesCount > 0 || movementsCount > 0 || transfersCount > 0;

  if (hasDependencies) {
    // Deactivate instead of deleting
    await prisma.product.update({
      where: { id: productId },
      data: { isActive: false },
    });

    const reasons: string[] = [];
    if (salesCount > 0) reasons.push(`${salesCount} venta(s)`);
    if (movementsCount > 0) reasons.push(`${movementsCount} movimiento(s)`);
    if (transfersCount > 0) reasons.push(`${transfersCount} transferencia(s)`);

    await logAuditEvent({
      actorUserId,
      module: "catalog",
      action: "PRODUCT_DEACTIVATE",
      entityType: "Product",
      entityId: productId,
      metadataJson: { reason: "has_dependencies", salesCount, movementsCount, transfersCount },
    });

    return {
      action: "DEACTIVATED" as const,
      reason: `Producto desactivado porque tiene ${reasons.join(", ")} asociadas. No se puede eliminar.`,
    };
  }

  // Safe to hard delete — clean up related records first
  await prisma.$transaction(async (tx) => {
    await tx.branchProductSetting.deleteMany({ where: { productId } });
    await tx.inventoryBalance.deleteMany({ where: { productId } });
    await tx.stockReorderPolicy.deleteMany({ where: { productId } });
    await tx.reorderAlert.deleteMany({ where: { productId } });
    await tx.reorderSuggestionLine.deleteMany({ where: { productId } });
    await tx.productPricing.deleteMany({ where: { productId } });
    await tx.productAnalytics.deleteMany({ where: { productId } });
    await tx.brainDecision.deleteMany({ where: { productId } });
    await tx.product.delete({ where: { id: productId } });
  });

  await logAuditEvent({
    actorUserId,
    module: "catalog",
    action: "PRODUCT_DELETE",
    entityType: "Product",
    entityId: productId,
    metadataJson: { sku: product.sku, name: product.name },
  });

  return {
    action: "DELETED" as const,
    reason: "Producto eliminado permanentemente (sin ventas ni movimientos).",
  };
}

/**
 * Delete category if it has no products/movements, otherwise deactivate it.
 * Returns { action: "DELETED" | "DEACTIVATED", reason: string }
 */
export async function deleteOrDeactivateCategory(categoryId: string, actorUserId: string) {
  const category = await prisma.category.findUnique({
    where: { id: categoryId },
    select: { id: true, code: true, name: true, isActive: true },
  });
  if (!category) throw new Error("NOT_FOUND");

  // Check for products in this category
  const productsCount = await prisma.product.count({ where: { categoryId } });

  if (productsCount > 0) {
    // Deactivate instead of deleting
    await prisma.category.update({
      where: { id: categoryId },
      data: { isActive: false },
    });

    await logAuditEvent({
      actorUserId,
      module: "catalog",
      action: "CATEGORY_DEACTIVATE",
      entityType: "Category",
      entityId: categoryId,
      metadataJson: { reason: "has_products", productsCount },
    });

    return {
      action: "DEACTIVATED" as const,
      reason: `Categoría desactivada porque tiene ${productsCount} producto(s) asociado(s). No se puede eliminar.`,
    };
  }

  // Safe to hard delete
  await prisma.category.delete({ where: { id: categoryId } });

  await logAuditEvent({
    actorUserId,
    module: "catalog",
    action: "CATEGORY_DELETE",
    entityType: "Category",
    entityId: categoryId,
    metadataJson: { code: category.code, name: category.name },
  });

  return {
    action: "DELETED" as const,
    reason: "Categoría eliminada permanentemente (sin productos asociados).",
  };
}

export async function getTopSellingProducts(params: { limit?: number; isActive?: boolean; branchId?: string; inStockOnly?: boolean }) {
  const limit = params.limit ?? 5;
  // Ver comentario en listProducts: se sobre-pide para no truncar de menos
  // cuando varios de los top-sellers no tienen stock en esta sucursal.
  const fetchTake = params.inStockOnly && params.branchId ? Math.min(Math.max(limit * 5, 50), 500) : limit;
  const include = {
    category: true,
    barcodes: { select: { code: true }, orderBy: { isPrimary: "desc" as const } },
    ...(params.branchId
      ? {
          branchProductSettings: {
            where: { branchId: params.branchId },
            select: { branchId: true, branchPrice: true, branchCost: true },
          },
          inventoryBalances: {
            where: { branchId: params.branchId },
            select: { branchId: true, quantityOnHand: true, closedPackageQuantity: true, looseUnitQuantity: true, weightedAverageCost: true },
          },
        }
      : {}),
  } satisfies Prisma.ProductInclude;

  // Get the top-selling product IDs by aggregating sale order lines
  const topLines = await prisma.saleOrderLine.groupBy({
    by: ["productId"],
    _sum: { quantity: true },
    orderBy: { _sum: { quantity: "desc" } },
    take: fetchTake,
  });

  if (topLines.length === 0) {
    // Fallback: return first N active products if no sales yet
    const fallbackProducts = await prisma.product.findMany({
      where: { isActive: params.isActive },
      include,
      orderBy: { name: "asc" },
      take: fetchTake,
    });
    if (!params.branchId) return fallbackProducts.map((p) => ({ ...p, barcodes: p.barcodes.map((b) => b.code) }));
    const mappedFallback = await batchMapProductsWithBranchInventory(fallbackProducts, params.branchId);
    return params.inStockOnly
      ? mappedFallback.filter((p) => (p.availableSaleStock ?? 0) > 0).slice(0, limit)
      : mappedFallback;
  }

  const productIds = topLines.map((line) => line.productId);
  const products = await prisma.product.findMany({
    where: {
      id: { in: productIds },
      ...(params.isActive !== undefined ? { isActive: params.isActive } : {}),
    },
    include,
  });

  // Sort by sales volume (same order as topLines)
  const idOrder = new Map(productIds.map((id, idx) => [id, idx]));
  products.sort((a, b) => (idOrder.get(a.id) ?? 99) - (idOrder.get(b.id) ?? 99));

  if (!params.branchId) return products.map((p) => ({ ...p, barcodes: p.barcodes.map((b) => b.code) }));
  const mapped = await batchMapProductsWithBranchInventory(products, params.branchId);
  return params.inStockOnly
    ? mapped.filter((p) => (p.availableSaleStock ?? 0) > 0).slice(0, limit)
    : mapped;
}
