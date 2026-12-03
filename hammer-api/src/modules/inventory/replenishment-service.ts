import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getEffectiveProductPricingBatch } from "@/modules/catalog/effective-pricing";
import { buildCommercialIntelligenceBatch } from "@/modules/pricing/commercial-intelligence";
import { resolveReplenishmentParamsBatch, getInboundQuantities, type ReplenishmentMode, type InboundDocument } from "@/modules/inventory/replenishment-params-service";
import { branchProductScopeFilter, excludeDerivedStockGroupMembers } from "@/modules/catalog/service";
import {
  allocateTransfers,
  evaluateBranchProduct,
  type BranchProductResult,
  type DemandSource,
  type ReplenishmentSeverity,
} from "@/modules/inventory/replenishment-allocation";

// isTimber es un flag independiente de la categoria — se marca en el alta
// general de producto, no se deriva de categoryId. Un producto categoria
// "Madera" creado sin pasar por el flujo dedicado de viajes (timber/service.ts)
// puede quedar con isTimber=false y colarse en el motor general. Se excluye
// por AMBOS criterios — mismo heuristico que ya usa el detector de Brain
// (inventory-detector.ts) para esta misma discrepancia — para que "categoria
// madera" nunca aparezca ahi, sin importar si el flag esta bien puesto.
const WOOD_PRODUCT_FILTER: Prisma.ProductWhereInput = {
  OR: [
    { isTimber: true },
    { category: { code: { startsWith: "MAD", mode: "insensitive" } } },
    { category: { name: { contains: "MADERA", mode: "insensitive" } } },
  ],
};

function daysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

function finiteNumber(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) ? n : fallback;
}

function money(value: number) {
  return Math.round(value * 100) / 100;
}

function xyzSafetyDays(xyzClass: string) {
  if (xyzClass === "X") return 5;
  if (xyzClass === "Y") return 10;
  return 15;
}

function abcSafetyDays(abcClass: string) {
  if (abcClass === "A") return 5;
  if (abcClass === "B") return 2;
  return 0;
}

function defaultCoverageDays(combinedClass: string) {
  const matrix: Record<string, number> = {
    AX: 30,
    AY: 21,
    AZ: 14,
    BX: 21,
    BY: 14,
    BZ: 10,
    CX: 14,
    CY: 10,
    CZ: 0,
  };
  return matrix[combinedClass] ?? 14;
}

const SOLD_STATUSES = ["PAID", "DISPATCH_PENDING", "DISPATCHED"] as const;

async function getSalesByProduct(branchId: string, productIds: string[], days: number) {
  const rows = await prisma.saleOrderLine.groupBy({
    by: ["productId"],
    where: { productId: { in: productIds }, saleOrder: { branchId, status: { in: [...SOLD_STATUSES] }, createdAt: { gte: daysAgo(days) } } },
    _sum: { quantity: true },
  });
  return new Map(rows.map((row) => [row.productId, finiteNumber(row._sum.quantity)]));
}

type GroupExpansion = Map<string, Array<{ productId: string; conversionFactor: number; saleUnit: string }>>;

/**
 * Fusión de Inventario: un producto puede venderse bajo varias presentaciones
 * (ej. hierro por Quintal o por Varilla) que son PRODUCTOS DISTINTOS en el
 * catálogo, cada uno con su propio SaleOrderLine.productId — pero comparten
 * un solo InventoryBalance bajo el producto canónico. Sumar ventas filtrando
 * solo por el productId canónico ignora por completo lo vendido bajo las
 * presentaciones hermanas: la demanda calculada "se desconecta" de la
 * demanda real, y la reposición llega tarde aunque el stock total (que sí
 * esta bien consolidado) se vea "alto" en unidades base.
 *
 * Devuelve, por cada producto canónico candidato, la lista de TODOS los
 * miembros de su grupo (incluido el mismo) con su factor de conversión a
 * unidad base — para sumar ventas de todas las presentaciones convertidas a
 * una escala comun antes de compararlas contra el stock (que ya esta en
 * unidad base).
 */
async function getGroupExpansionForCanonicalIds(canonicalIds: string[]): Promise<GroupExpansion> {
  const expansion: GroupExpansion = new Map();
  if (canonicalIds.length === 0) return expansion;

  const rows = await prisma.productStockGroupMember.findMany({
    where: { productId: { in: canonicalIds }, isCanonical: true, isActive: true, stockGroup: { isActive: true } },
    select: {
      productId: true,
      stockGroup: {
        select: {
          products: { where: { isActive: true }, select: { productId: true, conversionFactor: true, saleUnit: true } },
        },
      },
    },
  });
  for (const row of rows) {
    expansion.set(row.productId, row.stockGroup.products.map((p) => ({ productId: p.productId, conversionFactor: finiteNumber(p.conversionFactor, 1), saleUnit: p.saleUnit })));
  }
  return expansion;
}

/** Suma ventas de todas las presentaciones de un grupo, convertidas a unidad base. Sin grupo, se comporta igual que antes (solo su propio productId, factor 1). */
function sumGroupBaseUnits(rawMap: Map<string, number>, canonicalId: string, expansion: GroupExpansion): number {
  const members = expansion.get(canonicalId);
  if (!members) return rawMap.get(canonicalId) ?? 0;
  let total = 0;
  for (const member of members) total += (rawMap.get(member.productId) ?? 0) * member.conversionFactor;
  return total;
}

type ReplenishmentSourceType = "TRANSFER" | "PRODUCTION" | "PURCHASE";

type ReplenishmentSignalSource = {
  type: ReplenishmentSourceType;
  quantity: number;
  branchId?: string;
  branchName?: string;
  supplierId?: string | null;
  supplierName?: string | null;
};

export type ReplenishmentSignal = {
  productId: string;
  sku: string;
  name: string;
  branchId: string;
  mode: ReplenishmentMode;
  stockOnHand: number;
  averageDailyDemand: number;
  demandSource: DemandSource;
  abcClass: "A" | "B" | "C";
  xyzClass: "X" | "Y" | "Z";
  combinedClass: string;
  leadTimeDays: number;
  coverageDaysRemaining: number | null;
  reorderPoint: number;
  targetQuantity: number;
  inboundQuantity: number;
  inboundDocuments: InboundDocument[];
  grossNeed: number;
  netNeed: number;
  estimatedCost: number | null;
  severity: ReplenishmentSeverity;
  sources: ReplenishmentSignalSource[];
  message: string;
  warnings: string[];
};

export type ReplenishmentProduct = {
  productId: string;
  sku: string;
  name: string;
  unit: string | null;
  /** Presentación por paquete de la fusión (ej. quintal = 14 varillas), para mostrar el equivalente. */
  packageUnit: { label: string; factor: number } | null;
  /** Cuánto hay y cuánto sobra en cada sucursal activa. */
  stocks: Array<{ branchId: string; stock: number; surplus: number }>;
  /** Solo las sucursales donde falta o ya viene en camino. */
  signals: ReplenishmentSignal[];
};

export type ReplenishmentNetwork = {
  generatedAt: string;
  /** sells=false: bodega, sin ventas propias en 90 días. */
  branches: Array<{ id: string; code: string; name: string; sells: boolean }>;
  products: ReplenishmentProduct[];
};

/**
 * Reposición de toda la red en una sola pasada: cada sucursal se evalúa con
 * sus propias ventas y después se reparte el sobrante entre las que les
 * falta. Nada se crea ni se mueve aquí; solo son sugerencias.
 */
export async function getReplenishmentNetwork(): Promise<ReplenishmentNetwork> {
  const regularProduct: Prisma.ProductWhereInput = { isActive: true, AND: [{ NOT: WOOD_PRODUCT_FILTER }, excludeDerivedStockGroupMembers()] };
  const branches = await prisma.branch.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } });
  const branchIds = branches.map((b) => b.id);

  const [balances, sellingRows, ...scopedByBranch] = await Promise.all([
    prisma.inventoryBalance.findMany({
      where: { branchId: { in: branchIds }, product: regularProduct },
      select: { branchId: true, productId: true, quantityOnHand: true },
    }),
    prisma.saleOrder.groupBy({
      by: ["branchId"],
      where: { status: { in: [...SOLD_STATUSES] }, createdAt: { gte: daysAgo(90) } },
      _count: { _all: true },
    }),
    // Productos que la sucursal maneja aunque nunca hayan tenido existencias ahí.
    ...branchIds.map((branchId) => prisma.product.findMany({ where: { AND: [regularProduct, branchProductScopeFilter(branchId)] }, select: { id: true } })),
  ]);
  const sellingBranchIds = new Set(sellingRows.map((r) => r.branchId));
  const stockByKey = new Map(balances.map((b) => [`${b.branchId}:${b.productId}`, finiteNumber(b.quantityOnHand)]));
  const candidateKeys = new Set(stockByKey.keys());
  scopedByBranch.forEach((products, i) => products.forEach((p) => candidateKeys.add(`${branchIds[i]}:${p.id}`)));

  const productIds = [...new Set([...candidateKeys].map((key) => key.slice(key.indexOf(":") + 1)))];
  const pairs = [...candidateKeys].map((key) => ({ branchId: key.slice(0, key.indexOf(":")), productId: key.slice(key.indexOf(":") + 1) }));
  const expansion = await getGroupExpansionForCanonicalIds(productIds);
  const memberIds = [...new Set(productIds.flatMap((id) => expansion.get(id)?.map((m) => m.productId) ?? [id]))];

  const [productRows, recipeRows, pricingByKey, commercialByKey, settingRows, outgoingLines, perBranch] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true, sku: true, name: true, unit: true } }),
    prisma.productionRecipe.findMany({ where: { finishedProductId: { in: productIds }, isActive: true }, select: { finishedProductId: true } }),
    getEffectiveProductPricingBatch(prisma, pairs),
    buildCommercialIntelligenceBatch(pairs),
    prisma.branchProductSetting.findMany({
      where: { branchId: { in: branchIds }, productId: { in: productIds } },
      select: { branchId: true, productId: true, minStock: true, maxStock: true, reorderPoint: true },
    }),
    prisma.transferLine.findMany({
      where: { productId: { in: memberIds }, transfer: { status: { in: ["DRAFT", "APPROVED"] } } },
      select: { productId: true, quantityRequested: true, transfer: { select: { fromBranchId: true } } },
    }),
    Promise.all(branchIds.map(async (branchId) => {
      const [last30, last90, params, inbound] = await Promise.all([
        getSalesByProduct(branchId, memberIds, 30),
        getSalesByProduct(branchId, memberIds, 90),
        resolveReplenishmentParamsBatch(branchId, productIds),
        getInboundQuantities(branchId, memberIds),
      ]);
      return { branchId, last30, last90, params, inbound, inboundQty: new Map([...inbound].map(([id, v]) => [id, v.totalQuantity])) };
    })),
  ]);
  const recipes = new Set(recipeRows.map((r) => r.finishedProductId));
  const settingByKey = new Map(settingRows.map((s) => [`${s.branchId}:${s.productId}`, s]));
  const outgoingByBranch = new Map<string, Map<string, number>>();
  for (const line of outgoingLines) {
    const map = outgoingByBranch.get(line.transfer.fromBranchId) ?? new Map<string, number>();
    map.set(line.productId, (map.get(line.productId) ?? 0) + finiteNumber(line.quantityRequested));
    outgoingByBranch.set(line.transfer.fromBranchId, map);
  }
  const branchById = new Map(branches.map((b) => [b.id, b]));

  const products: ReplenishmentProduct[] = [];
  for (const product of productRows.sort((a, b) => a.name.localeCompare(b.name, "es"))) {
    const ownDemand = new Map(perBranch.map((b) => {
      const sold30 = sumGroupBaseUnits(b.last30, product.id, expansion);
      const sold90 = sumGroupBaseUnits(b.last90, product.id, expansion);
      return [b.branchId, sold30 > 0 ? sold30 / 30 : sold90 / 90];
    }));
    const demands = [...ownDemand.values()].filter((d) => d > 0);
    const networkDailyDemand = demands.length > 0 ? demands.reduce((a, b) => a + b, 0) / demands.length : 0;

    const rows: Array<{ branchId: string; stock: number; result: BranchProductResult; inboundQuantity: number }> = [];
    for (const b of perBranch) {
      const key = `${b.branchId}:${product.id}`;
      const commercial = commercialByKey.get(key);
      if (!candidateKeys.has(key) || !commercial) continue;
      const params = b.params.get(product.id);
      const setting = settingByKey.get(key);
      const inboundQuantity = sumGroupBaseUnits(b.inboundQty, product.id, expansion);
      const stock = stockByKey.get(key) ?? 0;
      rows.push({
        branchId: b.branchId,
        stock,
        inboundQuantity,
        result: evaluateBranchProduct({
          stock,
          ownDailyDemand: ownDemand.get(b.branchId) ?? 0,
          networkDailyDemand,
          branchSells: sellingBranchIds.has(b.branchId),
          safetyDays: xyzSafetyDays(commercial.xyzClass) + abcSafetyDays(commercial.abcClass),
          coverageDays: defaultCoverageDays(commercial.combinedClass),
          mode: params?.mode ?? "AUTO",
          manual: params?.mode === "MANUAL_OVERRIDE"
            ? { reorderPoint: params.reorderPoint ?? 0, targetQuantity: params.targetQuantity ?? 0, safetyStock: params.safetyStock ?? 0, leadTimeDays: params.leadTimeDays }
            : undefined,
          floorReorderPoint: Math.max(finiteNumber(setting?.reorderPoint), finiteNumber(setting?.minStock)),
          floorMaxStock: finiteNumber(setting?.maxStock),
          inbound: inboundQuantity,
          outgoing: sumGroupBaseUnits(outgoingByBranch.get(b.branchId) ?? new Map(), product.id, expansion),
        }),
      });
    }

    const allocations = allocateTransfers(rows.map((r) => ({
      branchId: r.branchId,
      sells: sellingBranchIds.has(r.branchId),
      need: r.result.netNeed,
      surplus: r.result.surplus,
      daysLeft: r.result.demandSource === "OWN" ? r.result.daysLeft : null,
    })));

    const signals: ReplenishmentSignal[] = [];
    for (const row of rows) {
      const { result } = row;
      if (!result.severity) continue;
      const key = `${row.branchId}:${product.id}`;
      const commercial = commercialByKey.get(key)!;
      const pricing = pricingByKey.get(key);
      const branchData = perBranch.find((b) => b.branchId === row.branchId)!;
      const params = branchData.params.get(product.id);

      const sources: ReplenishmentSignalSource[] = allocations
        .filter((a) => a.toBranchId === row.branchId)
        .map((a) => ({ type: "TRANSFER", quantity: a.quantity, branchId: a.fromBranchId, branchName: branchById.get(a.fromBranchId)?.name }));
      const remaining = Math.ceil(result.netNeed) - sources.reduce((sum, s) => sum + s.quantity, 0);
      if (remaining > 0) {
        sources.push(recipes.has(product.id)
          ? { type: "PRODUCTION", quantity: remaining }
          : { type: "PURCHASE", quantity: remaining, supplierId: params?.preferredSupplierId ?? null, supplierName: params?.preferredSupplierName ?? null });
      }

      let message: string;
      if (result.severity === "COVERED") message = `${product.name}: ya vienen ${money(row.inboundQuantity)} en camino.`;
      else {
        const transfers = sources.filter((s) => s.type === "TRANSFER").map((s) => `${s.quantity} en ${s.branchName}`);
        message = `${product.name}: quedan ${money(row.stock)}, faltan ${Math.ceil(result.netNeed)}.${transfers.length > 0 ? ` Se pueden mandar ${transfers.join(" y ")}.` : ""}`;
      }

      const members = expansion.get(product.id) ?? [{ productId: product.id, conversionFactor: 1 }];
      signals.push({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        branchId: row.branchId,
        mode: params?.mode ?? "AUTO",
        stockOnHand: row.stock,
        averageDailyDemand: Number(result.dailyDemand.toFixed(4)),
        demandSource: result.demandSource,
        abcClass: commercial.abcClass,
        xyzClass: commercial.xyzClass,
        combinedClass: commercial.combinedClass,
        leadTimeDays: result.leadTimeDays,
        coverageDaysRemaining: result.daysLeft === null ? null : Number(result.daysLeft.toFixed(2)),
        reorderPoint: result.reorderPoint,
        targetQuantity: result.targetQuantity,
        inboundQuantity: money(row.inboundQuantity),
        inboundDocuments: members.flatMap((m) => (branchData.inbound.get(m.productId)?.documents ?? []).map((d) => ({ ...d, pendingQuantity: d.pendingQuantity * m.conversionFactor }))),
        grossNeed: result.grossNeed,
        netNeed: result.netNeed,
        estimatedCost: !pricing || pricing.effectiveCost === null ? null : money(Number(pricing.effectiveCost) * result.netNeed),
        severity: result.severity,
        sources,
        message,
        warnings: !pricing || pricing.effectivePrice === null ? ["Producto sin precio de venta asignado en esta sucursal."] : [],
      });
    }
    if (signals.length === 0) continue;

    const packageMember = expansion.get(product.id)?.find((m) => m.conversionFactor > 1);
    products.push({
      productId: product.id,
      sku: product.sku,
      name: product.name,
      unit: product.unit,
      packageUnit: packageMember ? { label: packageMember.saleUnit, factor: packageMember.conversionFactor } : null,
      stocks: branchIds.map((branchId) => {
        const row = rows.find((r) => r.branchId === branchId);
        return { branchId, stock: row?.stock ?? 0, surplus: row?.result.surplus ?? 0 };
      }),
      signals,
    });
  }

  return {
    generatedAt: new Date().toISOString(),
    branches: branches.map((b) => ({ ...b, sells: sellingBranchIds.has(b.id) })),
    products,
  };
}

type TimberReplenishmentItem = {
  productId: string;
  sku: string;
  name: string;
  branchId: string;
  stockOnHand: number;
  unitsSoldLast30Days: number;
  unitsSoldLast90Days: number;
  lastSoldAt: string | null;
};

/**
 * Reposición de Madera — deliberadamente APARTE del motor general
 * (getReplenishmentNetwork la excluye por completo via WOOD_PRODUCT_FILTER).
 * La madera se compra por pedido especial (viaje/trip con dimensiones
 * específicas), no por punto de reposición automático como el resto del
 * catálogo — mezclarla ahí llevaba a que apareciera en los buscadores
 * manuales de Plan/Traslados como si fuera un producto de compra rutinaria.
 * Esta señal es intencionalmente simple: solo productos de madera con stock
 * en cero en la sucursal, con su contexto de venta reciente para dimensionar
 * el viaje — sin ABC/XYZ ni punto de reposición, no aplican al patrón de
 * compra de madera.
 */
export async function getTimberReplenishmentSignals(branchId: string) {
  const balances = await prisma.inventoryBalance.findMany({
    where: { branchId, product: { isActive: true, ...WOOD_PRODUCT_FILTER } },
    include: { product: { select: { id: true, sku: true, name: true } } },
    orderBy: { quantityOnHand: "asc" },
  });

  const productIds = balances.map((b) => b.productId);
  const [last30, last90, lastSales] = await Promise.all([
    getSalesByProduct(branchId, productIds, 30),
    getSalesByProduct(branchId, productIds, 90),
    prisma.saleOrderLine.findMany({
      where: { productId: { in: productIds }, saleOrder: { branchId, status: { in: [...SOLD_STATUSES] } } },
      select: { productId: true, saleOrder: { select: { createdAt: true } } },
      orderBy: { saleOrder: { createdAt: "desc" } },
      distinct: ["productId"],
    }),
  ]);
  const lastSoldAt = new Map(lastSales.map((row) => [row.productId, row.saleOrder.createdAt.toISOString()]));

  const items: TimberReplenishmentItem[] = balances
    .map((b) => ({
      productId: b.productId,
      sku: b.product.sku,
      name: b.product.name,
      branchId,
      stockOnHand: finiteNumber(b.quantityOnHand),
      unitsSoldLast30Days: last30.get(b.productId) ?? 0,
      unitsSoldLast90Days: last90.get(b.productId) ?? 0,
      lastSoldAt: lastSoldAt.get(b.productId) ?? null,
    }))
    .filter((item) => item.stockOnHand <= 0);

  return { branchId, generatedAt: new Date().toISOString(), items };
}
