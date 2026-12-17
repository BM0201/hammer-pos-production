import { Prisma, ProductionBatchStatus, PrismaClient } from "@prisma/client";
import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { createInventoryMovementTx } from "@/modules/inventory/service";
import {
  convertBaseQtyToSaleQty,
  convertBaseUnitCostToSaleUnitCost,
  getProductStockConversion,
  getSharedInventoryBalance,
} from "@/modules/inventory/unit-conversion";
import { buildProductSearchWhere } from "@/modules/catalog/product-search";
import { resolveGlobalCostWriteTarget } from "@/modules/catalog/service";
import { resolveCostChain } from "@/modules/catalog/effective-pricing";
import { isWacDrivesCostChainEnabled } from "@/modules/catalog/cost-chain-config";
import { calculateTargetMarginPrice, computeBatchCostSummary, applyWasteFactor } from "./calculations";
import { getPricingConfig, recalcTimberSalePrice } from "@/modules/timber/pricing-config";
import { reserveBatchInputsTx, releaseBatchInputsTx, getProductionReservedBaseQtyTx, type ReservationResult } from "./reservations";
import type {
  CreateRecipeInput,
  UpdateRecipeInput,
  CreateBatchInput,
  UpdateBatchInput,
  CompleteBatchInput,
  CalculateCostInput,
  ReverseBatchInput,
} from "./validators";

type DbClient = PrismaClient | Prisma.TransactionClient;

// ═══════════════════════════════════════════════════════════════════════════
// PRICING CONFIG (Producción v2 Fase 3 — configuración como datos)
// ═══════════════════════════════════════════════════════════════════════════

export type ProductionPricingConfig = {
  defaultTargetMarginPct: Prisma.Decimal;
  priceApprovalDeltaPct: Prisma.Decimal;
  priceRoundingMultiple: Prisma.Decimal;
};

const DEFAULT_PRODUCTION_PRICING_CONFIG: ProductionPricingConfig = {
  defaultTargetMarginPct: new Prisma.Decimal(0.3),
  priceApprovalDeltaPct: new Prisma.Decimal(0.15),
  priceRoundingMultiple: new Prisma.Decimal(1),
};

/**
 * `db` opcional (default: el singleton `prisma`) — prompt-produccion-
 * materiales.md Fase 1: completeBatchTx/buildProductionInjectionPreview
 * necesitan poder llamarla con un `tx` fake para ser testeables sin una DB
 * real (mismo patrón que isWacDrivesCostChainEnabled).
 */
async function getProductionPricingConfig(db: DbClient = prisma): Promise<ProductionPricingConfig> {
  const cfg = await db.productionPricingConfig.findFirst({ orderBy: { updatedAt: "desc" } });
  if (!cfg) return DEFAULT_PRODUCTION_PRICING_CONFIG;
  return {
    defaultTargetMarginPct: cfg.defaultTargetMarginPct,
    priceApprovalDeltaPct: cfg.priceApprovalDeltaPct,
    priceRoundingMultiple: cfg.priceRoundingMultiple,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// UNIT VALIDATION (Producción v2 Fase 1.3)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * La cantidad de un insumo de receta SIEMPRE se interpreta en la unidad de
 * venta propia del producto (así es como createInventoryMovementTx convierte
 * a base internamente). Antes `unit` era texto libre nunca verificado — un
 * insumo cargado con una unidad que no coincide con su unidad real de venta
 * producía un descuadre silencioso de inventario sin ningún error. Se
 * rechaza aquí, al guardar la receta, no en cada cierre de lote.
 */
export async function validateRecipeInputUnitTx(
  db: DbClient,
  input: { inputProductId: string; unit: string },
): Promise<void> {
  const product = await db.product.findUnique({
    where: { id: input.inputProductId },
    select: { unit: true, name: true, sku: true },
  });
  if (!product) throw new Error(`INVALID_INPUT: Producto de insumo ${input.inputProductId} no encontrado.`);

  const conversion = await getProductStockConversion(db, input.inputProductId);
  const expectedUnit = (conversion?.saleUnit ?? product.unit).trim().toUpperCase();
  const providedUnit = input.unit.trim().toUpperCase();
  if (expectedUnit !== providedUnit) {
    throw new Error(
      `INVALID_INPUT: La unidad "${input.unit}" no coincide con la unidad de venta de ${product.sku} (${product.name}): "${conversion?.saleUnit ?? product.unit}".`,
    );
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// RECIPES
// ═══════════════════════════════════════════════════════════════════════════

export async function getRecipes(params: { isActive?: boolean; q?: string; recipeType?: string; recipeFamily?: string }) {
  const where: Prisma.ProductionRecipeWhereInput = {};
  if (params.isActive !== undefined) where.isActive = params.isActive;
  if (params.recipeType) where.recipeType = params.recipeType;
  if (params.recipeFamily) where.recipeFamily = params.recipeFamily;
  if (params.q) {
    Object.assign(where, buildProductSearchWhere<Prisma.ProductionRecipeWhereInput>(params.q, ["name", "code"]));
  }

  return prisma.productionRecipe.findMany({
    where,
    include: {
      finishedProduct: { select: { id: true, sku: true, name: true, unit: true } },
      inputs: {
        include: {
          inputProduct: { select: { id: true, sku: true, name: true, unit: true } },
        },
      },
      createdBy: { select: { id: true, fullName: true } },
      _count: { select: { batches: true } },
    },
    orderBy: [{ isActive: "desc" }, { name: "asc" }],
  });
}

export async function getRecipeById(id: string) {
  const recipe = await prisma.productionRecipe.findUnique({
    where: { id },
    include: {
      finishedProduct: { select: { id: true, sku: true, name: true, unit: true } },
      secondGradeProduct: { select: { id: true, sku: true, name: true, unit: true } },
      byproductProduct: { select: { id: true, sku: true, name: true, unit: true } },
      inputs: {
        include: {
          inputProduct: { select: { id: true, sku: true, name: true, unit: true } },
        },
      },
      createdBy: { select: { id: true, fullName: true } },
      batches: {
        take: 10,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          batchNumber: true,
          status: true,
          plannedQuantity: true,
          producedGoodQuantity: true,
          totalCost: true,
          unitCost: true,
          standardUnitCost: true,
          createdAt: true,
        },
      },
    },
  });
  if (!recipe) throw new Error("RECIPE_NOT_FOUND");
  return recipe;
}

export async function createRecipe(input: CreateRecipeInput & { actorUserId: string }) {
  const product = await prisma.product.findUnique({ where: { id: input.finishedProductId } });
  if (!product) throw new Error("INVALID_INPUT: Producto terminado no encontrado");

  const inputProductIds = input.inputs.map((i) => i.inputProductId);
  const inputProducts = await prisma.product.findMany({
    where: { id: { in: inputProductIds } },
    select: { id: true },
  });
  if (inputProducts.length !== inputProductIds.length) {
    throw new Error("INVALID_INPUT: Uno o más productos de insumo no existen");
  }

  for (const i of input.inputs) {
    await validateRecipeInputUnitTx(prisma, { inputProductId: i.inputProductId, unit: i.unit });
  }

  if (input.secondGradeProductId) {
    const secondGradeProduct = await prisma.product.findUnique({ where: { id: input.secondGradeProductId } });
    if (!secondGradeProduct) throw new Error("INVALID_INPUT: Producto de segunda calidad no encontrado");
  }
  if (input.byproductProductId) {
    if (input.byproductProductId === input.finishedProductId) throw new Error("INVALID_INPUT: El subproducto no puede ser el mismo producto terminado");
    const byproduct = await prisma.product.findUnique({ where: { id: input.byproductProductId }, select: { id: true } });
    if (!byproduct) throw new Error("INVALID_INPUT: Subproducto no encontrado");
    if (!input.byproductQuantity || input.byproductQuantity <= 0) throw new Error("VALIDATION_ERROR: Indicá cuántas unidades del subproducto salen por receta.");
    if (input.byproductCostShare == null || input.byproductCostShare <= 0 || input.byproductCostShare >= 1) throw new Error("VALIDATION_ERROR: La parte del costo del subproducto debe estar entre 0 y 100 % (sin llegar a ninguno).");
  }

  const recipe = await prisma.productionRecipe.create({
    data: {
      name: input.name.trim(),
      code: input.code,
      description: input.description ?? null,
      finishedProductId: input.finishedProductId,
      expectedQuantity: input.expectedQuantity,
      expectedUnit: input.expectedUnit.trim(),
      recipeType: input.recipeType,
      recipeFamily: input.recipeFamily,
      targetMarginPct: input.targetMarginPct ?? null,
      yieldPercent: input.yieldPercent ?? null,
      wastePercent: input.wastePercent ?? null,
      laborEnabled: input.laborEnabled,
      laborCostPerBatch: input.laborCostPerBatch ?? null,
      overheadMode: input.overheadMode,
      processingCostPerBatch: input.processingCostPerBatch ?? null,
      notes: input.notes ?? null,
      secondGradeProductId: input.secondGradeProductId ?? null,
      byproductProductId: input.byproductProductId ?? null,
      byproductQuantity: input.byproductProductId ? input.byproductQuantity ?? null : null,
      byproductCostShare: input.byproductProductId ? input.byproductCostShare ?? null : null,
      createdByUserId: input.actorUserId,
      inputs: {
        create: input.inputs.map((i) => ({
          inputProductId: i.inputProductId,
          quantity: i.quantity,
          unit: i.unit.trim(),
          notes: i.notes ?? null,
        })),
      },
    },
    include: {
      finishedProduct: { select: { id: true, sku: true, name: true } },
      inputs: {
        include: {
          inputProduct: { select: { id: true, sku: true, name: true } },
        },
      },
    },
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "production",
    action: "RECIPE_CREATE",
    entityType: "ProductionRecipe",
    entityId: recipe.id,
  });

  return recipe;
}

export async function updateRecipe(
  id: string,
  input: UpdateRecipeInput & { actorUserId: string },
) {
  const existing = await prisma.productionRecipe.findUnique({
    where: { id },
    include: { _count: { select: { batches: true } } },
  });
  if (!existing) throw new Error("RECIPE_NOT_FOUND");

  if (input.finishedProductId && input.finishedProductId !== existing.finishedProductId) {
    if (existing._count.batches > 0) {
      throw new Error("INVALID_INPUT: No se puede cambiar el producto terminado de una receta que ya tiene lotes. Desactívala y crea una nueva.");
    }
    const product = await prisma.product.findUnique({ where: { id: input.finishedProductId } });
    if (!product) throw new Error("INVALID_INPUT: Producto terminado no encontrado");
  }

  if (input.code && input.code !== existing.code) {
    const taken = await prisma.productionRecipe.findUnique({ where: { code: input.code }, select: { id: true } });
    if (taken) throw new Error(`INVALID_INPUT: Ya existe otra receta con el código ${input.code}.`);
  }

  if (input.inputs) {
    for (const i of input.inputs) {
      await validateRecipeInputUnitTx(prisma, { inputProductId: i.inputProductId, unit: i.unit });
    }
  }

  if (input.secondGradeProductId) {
    const secondGradeProduct = await prisma.product.findUnique({ where: { id: input.secondGradeProductId } });
    if (!secondGradeProduct) throw new Error("INVALID_INPUT: Producto de segunda calidad no encontrado");
  }
  if (input.byproductProductId) {
    if (input.byproductProductId === input.finishedProductId) throw new Error("INVALID_INPUT: El subproducto no puede ser el mismo producto terminado");
    const byproduct = await prisma.product.findUnique({ where: { id: input.byproductProductId }, select: { id: true } });
    if (!byproduct) throw new Error("INVALID_INPUT: Subproducto no encontrado");
    if (!input.byproductQuantity || input.byproductQuantity <= 0) throw new Error("VALIDATION_ERROR: Indicá cuántas unidades del subproducto salen por receta.");
    if (input.byproductCostShare == null || input.byproductCostShare <= 0 || input.byproductCostShare >= 1) throw new Error("VALIDATION_ERROR: La parte del costo del subproducto debe estar entre 0 y 100 % (sin llegar a ninguno).");
  }

  const recipe = await prisma.$transaction(async (tx) => {
    if (input.inputs) {
      await tx.productionRecipeInput.deleteMany({ where: { recipeId: id } });
      await tx.productionRecipeInput.createMany({
        data: input.inputs.map((i) => ({
          recipeId: id,
          inputProductId: i.inputProductId,
          quantity: i.quantity,
          unit: i.unit.trim(),
          notes: i.notes ?? null,
        })),
      });
    }

    return tx.productionRecipe.update({
      where: { id },
      data: {
        name: input.name?.trim(),
        code: input.code,
        description: input.description,
        finishedProductId: input.finishedProductId,
        expectedQuantity: input.expectedQuantity,
        expectedUnit: input.expectedUnit?.trim(),
        recipeType: input.recipeType,
        recipeFamily: input.recipeFamily,
        targetMarginPct: input.targetMarginPct,
        yieldPercent: input.yieldPercent,
        wastePercent: input.wastePercent,
        laborEnabled: input.laborEnabled,
        laborCostPerBatch: input.laborCostPerBatch,
        overheadMode: input.overheadMode,
        processingCostPerBatch: input.processingCostPerBatch,
        isActive: input.isActive,
        notes: input.notes,
        secondGradeProductId: input.secondGradeProductId,
        byproductProductId: input.byproductProductId,
        ...(input.byproductProductId === null ? { byproductQuantity: null, byproductCostShare: null } : {}),
        ...(input.byproductProductId ? { byproductQuantity: input.byproductQuantity, byproductCostShare: input.byproductCostShare } : {}),
      },
      include: {
        finishedProduct: { select: { id: true, sku: true, name: true } },
        inputs: {
          include: {
            inputProduct: { select: { id: true, sku: true, name: true } },
          },
        },
      },
    });
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "production",
    action: "RECIPE_UPDATE",
    entityType: "ProductionRecipe",
    entityId: recipe.id,
  });

  return recipe;
}

// ═══════════════════════════════════════════════════════════════════════════
// STANDARD MATERIALS COST — núcleo compartido entre el preview de
// planificación (calculateCost), el preview de inyección al cerrar
// (buildProductionInjectionPreview) y el cierre real (completeBatch). Una
// sola función que lee el WAC del sistema por insumo — nunca un costo
// enviado por el cliente (Producción v2 Fase 1).
// ═══════════════════════════════════════════════════════════════════════════

/**
 * WAC apagado (docs/WAC-DESACTIVADO.md) — este sitio no estaba en el barrido
 * original (documento lo listaba como "fuera de alcance a propósito", lectura
 * que resultó incorrecta: un WAC contaminado acá se cuela como costo del
 * insumo hacia adentro del producto terminado vía PRODUCTION_OUTPUT). Con el
 * flag apagado, el insumo se costea con la MISMA cadena que el resto del
 * catálogo (resolveCostChain, effective-pricing.ts) sobre el producto
 * canónico — branchCost > averageCost > globalCost > lastPurchaseCost, WAC
 * excluido. Con el flag prendido, sigue exactamente igual que siempre: WAC
 * directo del balance, sin fallback.
 */
export async function getInputWacTx(
  db: DbClient,
  params: { branchId: string; productId: string; excludeBatchId?: string },
): Promise<{ wacSaleUnit: Prisma.Decimal; stockSaleUnit: Prisma.Decimal }> {
  const shared = await getSharedInventoryBalance(db, params);
  const wacEnabled = await isWacDrivesCostChainEnabled(db);

  let wacSaleUnit: Prisma.Decimal;
  if (wacEnabled) {
    wacSaleUnit = shared.balance
      ? shared.conversion
        ? convertBaseUnitCostToSaleUnitCost({ baseUnitCost: shared.balance.weightedAverageCost, conversionFactor: shared.conversion.conversionFactor })
        : shared.balance.weightedAverageCost
      : new Prisma.Decimal(0);
  } else {
    const [inputProduct, branchSetting] = await Promise.all([
      db.product.findUnique({
        where: { id: shared.inventoryProductId },
        select: { averageCost: true, globalCost: true, lastPurchaseCost: true },
      }),
      db.branchProductSetting.findUnique({
        where: { branchId_productId: { branchId: params.branchId, productId: shared.inventoryProductId } },
        select: { branchCost: true },
      }),
    ]);
    const { cost } = resolveCostChain(
      {
        branchCost: branchSetting?.branchCost ?? null,
        averageCost: inputProduct?.averageCost ?? null,
        globalCost: inputProduct?.globalCost ?? null,
        lastPurchaseCost: inputProduct?.lastPurchaseCost ?? null,
        weightedAverageCost: null,
      },
      false,
    );
    const baseUnitCost = cost ?? new Prisma.Decimal(0);
    wacSaleUnit = shared.conversion
      ? convertBaseUnitCostToSaleUnitCost({ baseUnitCost, conversionFactor: shared.conversion.conversionFactor })
      : baseUnitCost;
  }

  const physicalStockSaleUnit = shared.balance
    ? shared.conversion
      ? convertBaseQtyToSaleQty({ baseQuantity: shared.balance.quantityOnHand, conversionFactor: shared.conversion.conversionFactor })
      : shared.balance.quantityOnHand
    : new Prisma.Decimal(0);
  // Producción v2 Fase 2: lo reservado por OTROS lotes PLANNED/IN_PROGRESS no
  // está disponible para este — así como el POS ve menos stock, un segundo
  // lote no puede planificar sobre lo que el primero ya apartó.
  const reservedByOthersBaseQty = await getProductionReservedBaseQtyTx(db as Prisma.TransactionClient, {
    branchId: params.branchId,
    productId: params.productId,
    excludeBatchId: params.excludeBatchId,
  });
  const reservedByOthersSaleQty = shared.conversion
    ? convertBaseQtyToSaleQty({ baseQuantity: reservedByOthersBaseQty, conversionFactor: shared.conversion.conversionFactor })
    : reservedByOthersBaseQty;
  const stockSaleUnit = Prisma.Decimal.max(0, physicalStockSaleUnit.sub(reservedByOthersSaleQty));
  return { wacSaleUnit, stockSaleUnit };
}

export type MaterialLine = {
  inputProductId: string;
  productName: string;
  productSku: string;
  recipeQtyPerBatch: number;
  neededQuantity: Prisma.Decimal;
  unit: string;
  wacSaleUnit: Prisma.Decimal;
  stockSaleUnit: Prisma.Decimal;
  lineCost: Prisma.Decimal;
  hasEnoughStock: boolean;
};

async function computeStandardMaterialsLinesTx(
  db: DbClient,
  params: {
    branchId: string;
    multiplier: Prisma.Decimal;
    recipeInputs: Array<{ inputProductId: string; quantity: number; unit: string; inputProduct: { name: string; sku: string } }>;
    /** Excluye la propia reserva del lote que se está previsualizando (no cuenta contra sí mismo). */
    excludeBatchId?: string;
  },
): Promise<{ lines: MaterialLine[]; totalCost: Prisma.Decimal }> {
  const lines: MaterialLine[] = [];
  for (const ri of params.recipeInputs) {
    const { wacSaleUnit, stockSaleUnit } = await getInputWacTx(db, { branchId: params.branchId, productId: ri.inputProductId, excludeBatchId: params.excludeBatchId });
    const neededQuantity = new Prisma.Decimal(ri.quantity).mul(params.multiplier);
    const lineCost = neededQuantity.mul(wacSaleUnit);
    lines.push({
      inputProductId: ri.inputProductId,
      productName: ri.inputProduct.name,
      productSku: ri.inputProduct.sku,
      recipeQtyPerBatch: ri.quantity,
      neededQuantity,
      unit: ri.unit,
      wacSaleUnit,
      stockSaleUnit,
      lineCost,
      hasEnoughStock: stockSaleUnit.gte(neededQuantity),
    });
  }
  const totalCost = lines.reduce((sum, l) => sum.add(l.lineCost), new Prisma.Decimal(0));
  return { lines, totalCost };
}

/** Mano de obra (fija, informativa por defecto) + overhead (según recipe.overheadMode) del lote. */
function computeLaborAndOverhead(
  recipe: { laborEnabled: boolean; laborCostPerBatch: Prisma.Decimal | null; overheadMode: string; processingCostPerBatch: Prisma.Decimal | null },
  materialsCost: Prisma.Decimal,
): { laborCost: Prisma.Decimal; overheadCost: Prisma.Decimal } {
  const laborCost = recipe.laborEnabled && recipe.laborCostPerBatch != null
    ? new Prisma.Decimal(recipe.laborCostPerBatch)
    : new Prisma.Decimal(0);

  let overheadCost = new Prisma.Decimal(0);
  if (recipe.overheadMode === "FIXED" && recipe.processingCostPerBatch != null) {
    overheadCost = new Prisma.Decimal(recipe.processingCostPerBatch);
  } else if (recipe.overheadMode === "PCT_MAT" && recipe.processingCostPerBatch != null) {
    overheadCost = materialsCost.mul(new Prisma.Decimal(recipe.processingCostPerBatch));
  }
  return { laborCost, overheadCost };
}

// ═══════════════════════════════════════════════════════════════════════════
// BATCHES
// ═══════════════════════════════════════════════════════════════════════════

async function generateBatchNumber(): Promise<string> {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `PROD-${year}-${month}-`;

  const lastBatch = await prisma.productionBatch.findFirst({
    where: { batchNumber: { startsWith: prefix } },
    orderBy: { batchNumber: "desc" },
    select: { batchNumber: true },
  });

  let seq = 1;
  if (lastBatch) {
    const parts = lastBatch.batchNumber.split("-");
    const last = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(last)) seq = last + 1;
  }

  return `${prefix}${String(seq).padStart(3, "0")}`;
}

export async function getBatches(params: {
  status?: ProductionBatchStatus;
  branchId?: string;
  recipeId?: string;
  limit?: number;
}) {
  const where: Prisma.ProductionBatchWhereInput = {};
  if (params.status) where.status = params.status;
  if (params.branchId) where.branchId = params.branchId;
  if (params.recipeId) where.recipeId = params.recipeId;

  return prisma.productionBatch.findMany({
    where,
    include: {
      recipe: { select: { id: true, name: true, code: true } },
      branch: { select: { id: true, code: true, name: true } },
      createdBy: { select: { id: true, fullName: true } },
      _count: { select: { inputs: true } },
    },
    orderBy: { createdAt: "desc" },
    take: params.limit ?? 50,
  });
}

export async function getBatchById(id: string) {
  const batch = await prisma.productionBatch.findUnique({
    where: { id },
    include: {
      recipe: {
        include: {
          finishedProduct: { select: { id: true, sku: true, name: true, unit: true } },
          secondGradeProduct: { select: { id: true, sku: true, name: true, unit: true } },
      byproductProduct: { select: { id: true, sku: true, name: true, unit: true } },
          inputs: {
            include: {
              inputProduct: { select: { id: true, sku: true, name: true, unit: true } },
            },
          },
        },
      },
      branch: { select: { id: true, code: true, name: true } },
      createdBy: { select: { id: true, fullName: true } },
      inputs: {
        include: {
          inputProduct: { select: { id: true, sku: true, name: true, unit: true } },
        },
      },
    },
  });
  if (!batch) throw new Error("BATCH_NOT_FOUND");
  return batch;
}

export async function createBatch(input: CreateBatchInput & { actorUserId: string }) {
  const recipe = await prisma.productionRecipe.findUnique({
    where: { id: input.recipeId },
    include: { inputs: true },
  });
  if (!recipe) throw new Error("INVALID_INPUT: Receta no encontrada");
  if (!recipe.isActive) throw new Error("INVALID_INPUT: Receta inactiva");

  const branch = await prisma.branch.findUnique({ where: { id: input.branchId } });
  if (!branch) throw new Error("INVALID_INPUT: Sucursal no encontrada");

  const batchNumber = await generateBatchNumber();
  const baseMultiplier = new Prisma.Decimal(input.plannedQuantity).div(recipe.expectedQuantity);
  // prompt-produccion-materiales.md Fase 2 — la foto de insumos reserva de
  // más si la receta tiene merma esperada, para no quedarse corta cuando
  // esa merma realmente ocurre. El batch.plannedQuantity (output) NO se
  // infla — solo lo que se reserva de cada insumo.
  const multiplier = applyWasteFactor(baseMultiplier, recipe.wastePercent);

  const batch = await prisma.productionBatch.create({
    data: {
      batchNumber,
      recipeId: input.recipeId,
      branchId: input.branchId,
      plannedQuantity: input.plannedQuantity,
      notes: input.notes ?? null,
      createdByUserId: input.actorUserId,
      inputs: {
        create: recipe.inputs.map((ri) => ({
          inputProductId: ri.inputProductId,
          plannedQuantity: new Prisma.Decimal(ri.quantity).mul(multiplier).toNumber(),
          unit: ri.unit,
        })),
      },
    },
    include: {
      recipe: { select: { id: true, name: true, code: true } },
      branch: { select: { id: true, code: true, name: true } },
      inputs: {
        include: {
          inputProduct: { select: { id: true, sku: true, name: true } },
        },
      },
    },
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "production",
    action: "BATCH_CREATE",
    entityType: "ProductionBatch",
    entityId: batch.id,
    metadataJson: { batchNumber, recipeId: input.recipeId, branchId: input.branchId },
  });

  return batch;
}

/**
 * prompt-produccion-materiales.md Fase 1 (fix Bug 1) — mismo patrón que
 * completeBatchTx/reverseBatchTx: antes, el estado se leía y validaba sin
 * lock, la reserva/liberación corría en SU PROPIA transacción aparte, y el
 * update final de status/plannedQuantity/notes/pricePolicy era una llamada
 * suelta fuera de cualquier transacción — tres pasos no atómicos donde dos
 * updateBatch concurrentes (p.ej. "Planificar" con doble click) podían
 * reservar dos veces o pisarse el status. Ahora todo vive en un solo
 * $transaction con el lock primero.
 */
async function updateBatchTx(
  tx: Prisma.TransactionClient,
  id: string,
  input: UpdateBatchInput & { actorUserId: string },
) {
  await tx.$queryRaw`SELECT id FROM "ProductionBatch" WHERE id = ${id} FOR UPDATE`;

  const existing = await tx.productionBatch.findUnique({ where: { id } });
  if (!existing) throw new Error("BATCH_NOT_FOUND");

  if (existing.status === "COMPLETED" || existing.status === "CANCELLED" || existing.status === "REVERSED") {
    throw new Error("BATCH_ALREADY_PROCESSED");
  }

  if (input.status) {
    const validTransitions: Record<string, string[]> = {
      DRAFT: ["PLANNED", "IN_PROGRESS", "CANCELLED"],
      PLANNED: ["IN_PROGRESS", "CANCELLED"],
      IN_PROGRESS: ["CANCELLED"],
    };
    const allowed = validTransitions[existing.status] ?? [];
    if (!allowed.includes(input.status)) {
      throw new Error("INVALID_TRANSITION");
    }
  }

  // Producción v2 Fase 2: entrar a PLANNED reserva lo disponible de cada
  // insumo (el faltante no bloquea, solo se reporta). Cancelar libera.
  let reservation: ReservationResult[] | null = null;
  if (input.status === "PLANNED" || (input.status === "IN_PROGRESS" && existing.status === "DRAFT")) {
    reservation = await reserveBatchInputsTx(tx, { batchId: id, branchId: existing.branchId });
  }
  if (input.status === "CANCELLED") {
    await releaseBatchInputsTx(tx, id);
  }

  const updateData: Prisma.ProductionBatchUpdateInput = {};
  if (input.plannedQuantity !== undefined) updateData.plannedQuantity = input.plannedQuantity;
  if (input.notes !== undefined) updateData.notes = input.notes;
  if (input.pricePolicy !== undefined) updateData.pricePolicy = input.pricePolicy;

  if (input.status) {
    updateData.status = input.status;
    if (input.status === "IN_PROGRESS") updateData.startedAt = new Date();
    if (input.status === "CANCELLED") updateData.cancelledAt = new Date();
  }

  const updateResult = await tx.productionBatch.updateMany({
    where: { id, status: existing.status },
    data: updateData,
  });
  if (updateResult.count === 0) throw new Error("BATCH_ALREADY_PROCESSED");

  const batch = await tx.productionBatch.findUniqueOrThrow({
    where: { id },
    include: {
      recipe: { select: { id: true, name: true, code: true } },
      branch: { select: { id: true, code: true, name: true } },
    },
  });

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      module: "production",
      action: "BATCH_UPDATE",
      entityType: "ProductionBatch",
      entityId: batch.id,
      metadataJson: { status: batch.status, reservation } as unknown as Prisma.InputJsonValue,
    },
  });

  return { ...batch, reservation };
}

export async function updateBatch(
  id: string,
  input: UpdateBatchInput & { actorUserId: string },
) {
  return prisma.$transaction((tx) => updateBatchTx(tx, id, input));
}

// ═══════════════════════════════════════════════════════════════════════════
// COST INJECTION (Producción v2 Fase 3 — "nadie inyecta sin ver")
// ═══════════════════════════════════════════════════════════════════════════

export type ProductionCostInjectionSnapshot = {
  unitCost: number | null;
  standardSalePrice: number | null;
  branchCost: number | null;
  branchPrice: number | null;
};

/**
 * Resuelve el precio siguiente según la política del lote — función pura,
 * sin acceso a datos, para que el preview (solo lectura) y la aplicación
 * real (applyProductionCostsTx) calculen exactamente lo mismo sin duplicar
 * la lógica de política.
 *   RECALC_TARGET_MARGIN → costo / (1 − margen), redondeado hacia arriba.
 *   KEEP_CURRENT          → conserva el precio actual, solo actualiza costo.
 *   APPROVAL_IF_DELTA     → si el precio recalculado se desvía más de X% del
 *                           actual, no se aplica hasta aprobación explícita
 *                           (priceOverrideReason) — el lote queda marcado.
 */
export function resolveProductionPricing(input: {
  pricePolicy: string;
  unitCost: Prisma.Decimal;
  currentPrice: Prisma.Decimal | null;
  targetMarginPct: Prisma.Decimal | null;
  roundingMultiple: Prisma.Decimal;
  priceApprovalDeltaPct: Prisma.Decimal;
  priceOverrideReason?: string | null;
}): { nextPrice: Prisma.Decimal; priceApprovalRequired: boolean } {
  if (input.pricePolicy === "KEEP_CURRENT") {
    return { nextPrice: input.currentPrice ?? input.unitCost, priceApprovalRequired: false };
  }

  const recalculated = input.targetMarginPct != null
    ? calculateTargetMarginPrice(input.unitCost, input.targetMarginPct, input.roundingMultiple)
    : input.unitCost;

  if (input.pricePolicy === "APPROVAL_IF_DELTA" && input.currentPrice != null && input.currentPrice.gt(0)) {
    const deltaPct = recalculated.sub(input.currentPrice).abs().div(input.currentPrice);
    if (deltaPct.gt(input.priceApprovalDeltaPct) && !input.priceOverrideReason?.trim()) {
      return { nextPrice: input.currentPrice, priceApprovalRequired: true };
    }
  }

  return { nextPrice: recalculated, priceApprovalRequired: false };
}

/**
 * Madera: un lote NO recalcula el precio por margen (eso puso la regla 1x2x5 de
 * MGA a C$100.335). Conserva el precio de la sucursal si ya tiene uno real (> C$1;
 * C$1 es el relleno de "sin precio"); si no, usa la pulgada de la sucursal
 * (pricing-config). null = no es madera → manda la política del lote.
 */
export async function timberBatchPrice(db: DbClient, branchId: string, productId: string, isTimber: boolean | undefined, branchPrice: Prisma.Decimal | null): Promise<Prisma.Decimal | null> {
  if (!isTimber) return null;
  const tp = await db.timberProduct.findUnique({ where: { productId } });
  if (!tp) return null;
  if (branchPrice && branchPrice.gt(1)) return branchPrice;
  const { newPrice } = recalcTimberSalePrice(
    { timberType: tp.timberType, thickness: tp.thickness.toNumber(), width: tp.width.toNumber(), varaLength: tp.varaLength },
    await getPricingConfig(branchId),
  );
  return new Prisma.Decimal(newPrice);
}

/**
 * Escribe SIEMPRE los destinos del costo/precio del producto terminado — el
 * costo (WAC vía el movimiento, y branchCost) se actualiza incondicionalmente;
 * el precio (standardSalePrice/branchPrice) solo si la política lo permite.
 * Este es el corazón del fix de Fase 3: antes, completeBatch calculaba
 * costs.unitCost y solo emitía advertencias — Product.standardSalePrice y
 * BranchProductSetting.branchCost/branchPrice nunca se tocaban.
 */
export async function applyProductionCostsTx(
  tx: Prisma.TransactionClient,
  input: {
    actorUserId?: string;
    branchId: string;
    finishedProductId: string;
    unitCostSaleUnit: Prisma.Decimal;
    pricePolicy: string;
    targetMarginPct: Prisma.Decimal | null;
    roundingMultiple: Prisma.Decimal;
    priceApprovalDeltaPct: Prisma.Decimal;
    priceOverrideReason?: string | null;
    /** prompt-produccion-materiales.md Fase 1 — qué lote disparó esta inyección,
     * para que reverseBatch pueda encontrar SU PROPIO evento (antes no había
     * forma de distinguir el before/after de este lote del de otro lote del
     * mismo producto) y decidir si restaurar antes es seguro. */
    batchId?: string | null;
  },
): Promise<{ before: ProductionCostInjectionSnapshot; after: ProductionCostInjectionSnapshot; priceApprovalRequired: boolean }> {
  const [productBefore, branchSettingBefore] = await Promise.all([
    tx.product.findUnique({ where: { id: input.finishedProductId }, select: { standardSalePrice: true, isTimber: true } }),
    tx.branchProductSetting.findUnique({
      where: { branchId_productId: { branchId: input.branchId, productId: input.finishedProductId } },
      select: { branchCost: true, branchPrice: true },
    }),
  ]);

  const before: ProductionCostInjectionSnapshot = {
    unitCost: branchSettingBefore?.branchCost?.toNumber() ?? null,
    standardSalePrice: productBefore?.standardSalePrice?.toNumber() ?? null,
    branchCost: branchSettingBefore?.branchCost?.toNumber() ?? null,
    branchPrice: branchSettingBefore?.branchPrice?.toNumber() ?? null,
  };

  const currentPrice = branchSettingBefore?.branchPrice ?? productBefore?.standardSalePrice ?? null;
  const timberPrice = await timberBatchPrice(tx, input.branchId, input.finishedProductId, productBefore?.isTimber, branchSettingBefore?.branchPrice ?? null);
  const { nextPrice, priceApprovalRequired } = timberPrice ? { nextPrice: timberPrice, priceApprovalRequired: false } : resolveProductionPricing({
    pricePolicy: input.pricePolicy,
    unitCost: input.unitCostSaleUnit,
    currentPrice,
    targetMarginPct: input.targetMarginPct,
    roundingMultiple: input.roundingMultiple,
    priceApprovalDeltaPct: input.priceApprovalDeltaPct,
    priceOverrideReason: input.priceOverrideReason,
  });

  // Madera: el precio general no se toca (el lote es de una sola sucursal).
  if (!priceApprovalRequired && !timberPrice) {
    await tx.product.update({
      where: { id: input.finishedProductId },
      data: { standardSalePrice: nextPrice },
    });
  }

  // "revisa todo... para evitar bugs" — si el producto terminado es un
  // miembro DERIVADO de una fusión, escribir branchCost en su propia fila
  // quedaba ignorado (resolveEffectivePricing solo lee la del canónico)
  // — dato fantasma. El precio SÍ se queda siempre en finishedProductId
  // (los precios de venta por presentación son individuales).
  const finishedConversion = await getProductStockConversion(tx, input.finishedProductId);
  const costTarget = resolveGlobalCostWriteTarget({
    requestedProductId: input.finishedProductId,
    enteredCost: input.unitCostSaleUnit.toNumber(),
    conversion: finishedConversion,
  });
  const branchCostForTarget = new Prisma.Decimal(costTarget.costForTarget);

  await tx.branchProductSetting.upsert({
    where: { branchId_productId: { branchId: input.branchId, productId: input.finishedProductId } },
    create: {
      branchId: input.branchId,
      productId: input.finishedProductId,
      branchPrice: nextPrice,
      priceSource: "PRODUCTION_BATCH",
      lastPriceUpdateAt: new Date(),
      priceUpdatedByUserId: input.actorUserId,
      ...(costTarget.redirected ? {} : { branchCost: branchCostForTarget }),
    },
    update: priceApprovalRequired
      ? (costTarget.redirected ? {} : { branchCost: branchCostForTarget })
      : {
          priceSource: "PRODUCTION_BATCH",
          lastPriceUpdateAt: new Date(),
          priceUpdatedByUserId: input.actorUserId,
          branchPrice: nextPrice,
          ...(costTarget.redirected ? {} : { branchCost: branchCostForTarget }),
        },
  });
  if (costTarget.redirected) {
    await tx.branchProductSetting.upsert({
      where: { branchId_productId: { branchId: input.branchId, productId: costTarget.targetProductId } },
      create: { branchId: input.branchId, productId: costTarget.targetProductId, branchCost: branchCostForTarget },
      update: { branchCost: branchCostForTarget },
    });
  }

  const after: ProductionCostInjectionSnapshot = {
    unitCost: input.unitCostSaleUnit.toNumber(),
    standardSalePrice: priceApprovalRequired || timberPrice ? before.standardSalePrice : nextPrice.toNumber(),
    branchCost: input.unitCostSaleUnit.toNumber(),
    branchPrice: priceApprovalRequired ? before.branchPrice : nextPrice.toNumber(),
  };

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: input.branchId,
      module: "production",
      action: "PRODUCTION_COST_INJECTED",
      entityType: "Product",
      entityId: input.finishedProductId,
      metadataJson: { before, after, pricePolicy: input.pricePolicy, priceApprovalRequired, batchId: input.batchId ?? null } as unknown as Prisma.InputJsonValue,
    },
  });

  return { before, after, priceApprovalRequired };
}

export type ProductionInjectionPreview = {
  batchId: string;
  batchNumber: string;
  pricePolicy: string;
  consumptionMode: string;
  lines: Array<{
    inputProductId: string;
    productName: string;
    productSku: string;
    /** Fase 2 — el consumo TEÓRICO (receta × multiplicador), siempre calculado, para comparar contra neededQuantity. */
    standardQuantity: number;
    /** Lo que de verdad se va a consumir: actualInputs si se capturó para este insumo, si no, igual a standardQuantity. */
    neededQuantity: number;
    unit: string;
    wacSaleUnit: number;
    stockSaleUnit: number;
    lineCost: number;
    hasEnoughStock: boolean;
  }>;
  materialsCost: number;
  laborCost: number;
  overheadCost: number;
  totalCost: number;
  unitCost: number;
  standardMaterialsCost: number;
  standardUnitCost: number;
  variancePct: number | null;
  yieldPct: number | null;
  materialVarianceCost: number;
  yieldVariancePct: number | null;
  warnings: string[];
  inject: { before: ProductionCostInjectionSnapshot; after: ProductionCostInjectionSnapshot; priceApprovalRequired: boolean };
  /** Subproducto bueno de la receta: cuánto entra y a qué costo (su parte del costo de materiales). null sin subproducto. */
  byproduct: { productId: string; productName: string; quantity: number; cost: number; unitCost: number } | null;
  hash: string;
};

/**
 * Preview de inyección (Producción v2 Fase 3) — costo/precio proyectados
 * ANTES→DESPUÉS del producto terminado, SIN escribir nada. completeBatch
 * exige el hash de un preview fresco para aplicar: si el WAC de algún
 * insumo cambió entre medias (otra venta, otro lote), el hash no coincide y
 * el cierre se rechaza en vez de inyectar un costo obsoleto.
 */
export async function buildProductionInjectionPreview(
  db: DbClient,
  params: {
    batchId: string;
    producedGoodQuantity: number;
    producedBadQuantity: number;
    /** Fase 2 — consumo real por insumo, capturado al cerrar. Sin esto (o para
     * los insumos que no aparecen acá), el consumo es el estándar de siempre. */
    actualInputs?: Array<{ inputProductId: string; actualQuantity: number }>;
    /** Subproducto bueno que de verdad salió; null/undefined = el de la receta, escalado a las buenas. */
    byproductQuantity?: number | null;
  },
): Promise<ProductionInjectionPreview> {
  const batch = await db.productionBatch.findUnique({
    where: { id: params.batchId },
    include: {
      recipe: { include: { finishedProduct: true, byproductProduct: { select: { id: true, name: true } }, inputs: { include: { inputProduct: true } } } },
      inputs: { include: { inputProduct: true } },
    },
  });
  if (!batch) throw new Error("BATCH_NOT_FOUND");

  const warnings: string[] = [];

  // Subproducto bueno: por defecto lo que dice la receta, escalado a las
  // buenas (1 tabla → 1 regla 1x4x5 + 1 regla 1x2x5). Sin unidades, no se
  // lleva costo: el terminado se queda con todo.
  const recipeByproduct = batch.recipe.byproductProduct;
  const byproductQuantity = recipeByproduct
    ? Math.round((params.byproductQuantity ?? (batch.recipe.expectedQuantity > 0 ? (batch.recipe.byproductQuantity ?? 0) * params.producedGoodQuantity / batch.recipe.expectedQuantity : 0)) * 10000) / 10000
    : 0;
  const byproductCostShare = recipeByproduct && byproductQuantity > 0 ? batch.recipe.byproductCostShare : null;

  // prompt-produccion-materiales.md Fase 1 (fix Bug 2) — el lote consume
  // según SU PROPIA foto de insumos (batch.inputs, congelada al crearlo),
  // no según la receta de HOY (batch.recipe.inputs): si la receta se edita
  // con el lote abierto, antes reservaba una cosa y consumía otra.
  // basisQuantity es el denominador de "cantidad por unidad de producto" —
  // con la foto, eso es batch.plannedQuantity (bi.plannedQuantity ya es
  // "cantidad total para este lote", no "por expectedQuantity de receta"),
  // así que recipeExpectedQuantity=plannedQuantity dentro de
  // computeBatchCostSummary da standardMultiplier=1 y aplica el real/estándar
  // correctamente sobre la cantidad ya escalada de la foto.
  // Lotes viejos sin foto (creados antes de este fix): fallback a la receta
  // actual, con advertencia — es lo único que hay.
  const usingSnapshot = batch.inputs.length > 0;
  if (!usingSnapshot) {
    warnings.push("Este lote no tiene una foto de insumos guardada (se creó antes de esta corrección) — se usa la receta actual, que puede no coincidir con lo reservado.");
  }
  const costInputs = usingSnapshot
    ? batch.inputs.map((bi) => ({ inputProductId: bi.inputProductId, quantity: bi.plannedQuantity, unit: bi.unit, inputProduct: bi.inputProduct }))
    : batch.recipe.inputs;
  const basisQuantity = usingSnapshot ? batch.plannedQuantity : batch.recipe.expectedQuantity;

  // Mientras el lote no esté COMPLETED, editar la receta no lo afecta: la
  // mano de obra/overhead SÍ se leen de la receta de hoy (no están
  // congelados en ninguna foto — son configuración del lote, no insumos
  // reservados), a diferencia de los insumos de arriba.
  //
  // WAC/stock actual de cada insumo, sin escalar (multiplicador=1) — el
  // núcleo puro computeBatchCostSummary aplica los multiplicadores
  // real/estándar sobre esta misma lectura, una sola vez.
  const resolved = await computeStandardMaterialsLinesTx(db, {
    branchId: batch.branchId,
    multiplier: new Prisma.Decimal(1),
    recipeInputs: costInputs,
    excludeBatchId: batch.id,
  });

  const laborCostValue = batch.recipe.laborEnabled && batch.recipe.laborCostPerBatch != null
    ? batch.recipe.laborCostPerBatch
    : new Prisma.Decimal(0);

  // Fase 2 — consumo real por insumo (actualInputs), si se capturó.
  const actualByProduct = new Map((params.actualInputs ?? []).map((a) => [a.inputProductId, a.actualQuantity]));
  const consumptionMode = actualByProduct.size > 0 ? "ACTUAL" : "STANDARD";

  const summary = computeBatchCostSummary({
    recipeExpectedQuantity: basisQuantity,
    plannedQuantity: batch.plannedQuantity,
    producedGoodQuantity: params.producedGoodQuantity,
    producedBadQuantity: params.producedBadQuantity,
    inputLines: resolved.lines.map((l) => ({
      quantity: l.recipeQtyPerBatch,
      wacSaleUnit: l.wacSaleUnit,
      actualQuantity: actualByProduct.get(l.inputProductId) ?? null,
    })),
    laborCost: laborCostValue,
    overheadMode: batch.recipe.overheadMode,
    overheadValue: batch.recipe.processingCostPerBatch,
    targetMarginPct: batch.recipe.targetMarginPct,
    targetYieldPct: batch.recipe.yieldPercent,
    byproductCostShare,
  });
  const byproduct = recipeByproduct
    ? { productId: recipeByproduct.id, productName: recipeByproduct.name, quantity: byproductQuantity, cost: summary.byproductCost.toNumber(), unitCost: byproductQuantity > 0 ? summary.byproductCost.div(byproductQuantity).toNumber() : 0 }
    : null;

  const totalAttempted = params.producedGoodQuantity + params.producedBadQuantity;
  const realMultiplier = new Prisma.Decimal(basisQuantity).gt(0)
    ? new Prisma.Decimal(totalAttempted).div(basisQuantity)
    : new Prisma.Decimal(0);

  const lines = resolved.lines.map((l) => {
    const standardQuantity = new Prisma.Decimal(l.recipeQtyPerBatch).mul(realMultiplier);
    const actualOverride = actualByProduct.get(l.inputProductId);
    const neededQuantity = actualOverride != null ? new Prisma.Decimal(actualOverride) : standardQuantity;
    return {
      inputProductId: l.inputProductId,
      productName: l.productName,
      productSku: l.productSku,
      standardQuantity: standardQuantity.toNumber(),
      neededQuantity: neededQuantity.toNumber(),
      unit: l.unit,
      wacSaleUnit: l.wacSaleUnit.toNumber(),
      stockSaleUnit: l.stockSaleUnit.toNumber(),
      lineCost: neededQuantity.mul(l.wacSaleUnit).toNumber(),
      hasEnoughStock: l.stockSaleUnit.gte(neededQuantity),
    };
  });

  for (const line of lines) {
    if (!line.hasEnoughStock) {
      warnings.push(`Stock insuficiente de ${line.productSku} para el consumo ${line.neededQuantity === line.standardQuantity ? "estándar" : "real"} (${line.neededQuantity.toFixed(2)} ${line.unit}).`);
    }
  }

  const pricingConfig = await getProductionPricingConfig(db);
  const [productBefore, branchSettingBefore] = await Promise.all([
    db.product.findUnique({ where: { id: batch.recipe.finishedProductId }, select: { standardSalePrice: true, isTimber: true } }),
    db.branchProductSetting.findUnique({
      where: { branchId_productId: { branchId: batch.branchId, productId: batch.recipe.finishedProductId } },
      select: { branchCost: true, branchPrice: true },
    }),
  ]);
  const before: ProductionCostInjectionSnapshot = {
    unitCost: branchSettingBefore?.branchCost?.toNumber() ?? null,
    standardSalePrice: productBefore?.standardSalePrice?.toNumber() ?? null,
    branchCost: branchSettingBefore?.branchCost?.toNumber() ?? null,
    branchPrice: branchSettingBefore?.branchPrice?.toNumber() ?? null,
  };
  const currentPrice = branchSettingBefore?.branchPrice ?? productBefore?.standardSalePrice ?? null;
  const timberPrice = await timberBatchPrice(db, batch.branchId, batch.recipe.finishedProductId, productBefore?.isTimber, branchSettingBefore?.branchPrice ?? null);
  const { nextPrice, priceApprovalRequired } = timberPrice ? { nextPrice: timberPrice, priceApprovalRequired: false } : resolveProductionPricing({
    pricePolicy: batch.pricePolicy,
    unitCost: summary.unitCost,
    currentPrice,
    targetMarginPct: batch.recipe.targetMarginPct,
    roundingMultiple: pricingConfig.priceRoundingMultiple,
    priceApprovalDeltaPct: pricingConfig.priceApprovalDeltaPct,
  });
  const after: ProductionCostInjectionSnapshot = {
    unitCost: summary.unitCost.toNumber(),
    standardSalePrice: priceApprovalRequired || timberPrice ? before.standardSalePrice : nextPrice.toNumber(),
    branchCost: summary.unitCost.toNumber(),
    branchPrice: priceApprovalRequired ? before.branchPrice : nextPrice.toNumber(),
  };

  const hashPayload = {
    lines,
    materialsCost: summary.materialsCost.toNumber(),
    laborCost: summary.laborCost.toNumber(),
    overheadCost: summary.overheadCost.toNumber(),
    unitCost: summary.unitCost.toNumber(),
    before,
    after,
    producedGoodQuantity: params.producedGoodQuantity,
    producedBadQuantity: params.producedBadQuantity,
    byproduct,
  };
  const hash = createHash("sha256").update(JSON.stringify(hashPayload)).digest("hex");

  return {
    batchId: batch.id,
    batchNumber: batch.batchNumber,
    pricePolicy: batch.pricePolicy,
    consumptionMode,
    lines,
    materialsCost: summary.materialsCost.toNumber(),
    laborCost: summary.laborCost.toNumber(),
    overheadCost: summary.overheadCost.toNumber(),
    totalCost: summary.totalCost.toNumber(),
    unitCost: summary.unitCost.toNumber(),
    standardMaterialsCost: summary.standardMaterialsCost.toNumber(),
    standardUnitCost: summary.standardUnitCost.toNumber(),
    variancePct: summary.variancePct?.toNumber() ?? null,
    yieldPct: summary.yieldPct?.toNumber() ?? null,
    materialVarianceCost: summary.materialVarianceCost.toNumber(),
    yieldVariancePct: summary.yieldVariancePct?.toNumber() ?? null,
    warnings,
    inject: { before, after, priceApprovalRequired },
    byproduct,
    hash,
  };
}

export async function getBatchInjectionPreview(
  batchId: string,
  input: { producedGoodQuantity: number; producedBadQuantity: number; actualInputs?: Array<{ inputProductId: string; actualQuantity: number }>; byproductQuantity?: number | null },
): Promise<ProductionInjectionPreview> {
  return buildProductionInjectionPreview(prisma, { batchId, ...input });
}

/**
 * Completa un lote de producción:
 * 1. Exige el hash de un preview de inyección fresco ("nadie inyecta sin ver").
 * 2. Consume estándar de cada insumo (receta × multiplicador, al WAC del
 *    sistema — nunca un costo/cantidad enviado por el cliente).
 * 3. Libera la reserva del lote (se convierte en consumo real).
 * 4. Crea PRODUCTION_OUTPUT e inyecta costo/precio SIEMPRE (Fase 3).
 * 5. Congela costo estándar vs real para la variancia (Fase 5).
 */
/**
 * prompt-produccion-materiales.md Fase 1 (fix Bug 1) — el cuerpo
 * transaccional, separado del wrapper para poder probarlo con un tx fake
 * (mismo patrón que depositBranchCashDirectTx/sendCashOutToCustodyTx en
 * treasury). TODO esto vive ahora DENTRO del lock: antes el estado se leía
 * y validaba FUERA de cualquier transacción, y el update final no era
 * condicional — un doble click o un reintento de red pasaba las dos veces
 * la validación y consumía/inyectaba dos veces. El SELECT...FOR UPDATE
 * serializa un segundo completeBatchTx concurrente contra el mismo id: se
 * bloquea hasta que el primero confirma, y entonces su propia relectura del
 * estado (ya COMPLETED) lo rechaza antes de tocar nada. El updateMany final
 * es la segunda red de seguridad (mismo patrón que voidBankDepositTx).
 */
export async function completeBatchTx(
  tx: Prisma.TransactionClient,
  id: string,
  input: CompleteBatchInput & { actorUserId: string },
) {
  await tx.$queryRaw`SELECT id FROM "ProductionBatch" WHERE id = ${id} FOR UPDATE`;

  const batch = await tx.productionBatch.findUnique({
    where: { id },
    include: { recipe: { include: { finishedProduct: true, inputs: true } }, inputs: true },
  });
  if (!batch) throw new Error("BATCH_NOT_FOUND");
  if (batch.status !== "IN_PROGRESS" && batch.status !== "DRAFT" && batch.status !== "PLANNED") {
    throw new Error("BATCH_ALREADY_PROCESSED");
  }

  // prompt-produccion-materiales.md Fase 2 — segunda calidad: validar ANTES
  // de tocar nada (ante la duda, bloquear) — nunca más que las malas
  // declaradas, y solo si la receta de verdad tiene un producto de segunda.
  const secondGradeQuantity = input.secondGradeQuantity ?? 0;
  if (secondGradeQuantity > 0 && !batch.recipe.secondGradeProductId) {
    throw new Error("VALIDATION_ERROR: Esta receta no tiene un producto de segunda calidad configurado.");
  }
  if (secondGradeQuantity > input.producedBadQuantity) {
    throw new Error("VALIDATION_ERROR: Las unidades de segunda no pueden superar las unidades malas declaradas.");
  }

  const preview = await buildProductionInjectionPreview(tx, {
    batchId: id,
    producedGoodQuantity: input.producedGoodQuantity,
    producedBadQuantity: input.producedBadQuantity,
    actualInputs: input.actualInputs,
    byproductQuantity: input.byproductQuantity,
  });

  if (preview.hash !== input.expectedHash) {
    throw new Error("INJECTION_PREVIEW_STALE");
  }
  // Auditoría 2026-07-22 (ALTO Producción): con producedGoodQuantity=0
  // (pérdida total) el costo unitario es 0 a propósito (no hay unidad buena
  // a la que repartirle costo) — eso es válido. Solo es inválido reclamar
  // unidades buenas (>0) a costo cero (WAC de algún insumo es 0).
  if (input.producedGoodQuantity > 0 && preview.unitCost <= 0) {
    throw new Error("INVALID_INPUT: El costo unitario producido debe ser mayor a 0.");
  }
  if (preview.byproduct && preview.byproduct.quantity > 0 && preview.byproduct.unitCost <= 0) {
    throw new Error("INVALID_INPUT: El subproducto quedaría a costo 0: revisá la parte del costo en la receta.");
  }

  const pricingConfig = await getProductionPricingConfig(tx);

  const warnings = [...preview.warnings];
  let inputsConsumed = 0;

  for (const line of preview.lines) {
    const existingInput = batch.inputs.find((bi) => bi.inputProductId === line.inputProductId);
    if (existingInput) {
      await tx.productionBatchInput.update({
        where: { id: existingInput.id },
        data: {
          standardQuantity: line.standardQuantity,
          actualQuantity: line.neededQuantity,
          unitCost: line.wacSaleUnit,
          totalCost: line.lineCost,
        },
      });
    }
    if (line.neededQuantity > 0) {
      const isActualOverride = line.neededQuantity !== line.standardQuantity;
      await createInventoryMovementTx(tx, {
        actorUserId: input.actorUserId,
        branchId: batch.branchId,
        productId: line.inputProductId,
        movementType: "PRODUCTION_CONSUME",
        quantity: line.neededQuantity,
        unitCost: line.wacSaleUnit,
        referenceType: "ProductionBatch",
        referenceId: batch.id,
        notes: `Consumo ${isActualOverride ? "real" : "estándar"} lote ${batch.batchNumber}`,
      });
      inputsConsumed += 1;
    }
  }

  // La reserva planificada se convierte en consumo real — se libera.
  await releaseBatchInputsTx(tx, batch.id);

  let outputsCreated = 0;
  let injection = preview.inject;
  if (input.producedGoodQuantity > 0) {
    await createInventoryMovementTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      productId: batch.recipe.finishedProductId,
      movementType: "PRODUCTION_OUTPUT",
      quantity: input.producedGoodQuantity,
      unitCost: preview.unitCost,
      referenceType: "ProductionBatch",
      referenceId: batch.id,
      notes: `Producción lote ${batch.batchNumber}`,
    });
    outputsCreated += 1;

    injection = await applyProductionCostsTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      finishedProductId: batch.recipe.finishedProductId,
      unitCostSaleUnit: new Prisma.Decimal(preview.unitCost),
      pricePolicy: batch.pricePolicy,
      targetMarginPct: batch.recipe.targetMarginPct,
      roundingMultiple: pricingConfig.priceRoundingMultiple,
      priceApprovalDeltaPct: pricingConfig.priceApprovalDeltaPct,
      priceOverrideReason: input.priceOverrideReason,
      batchId: batch.id,
    });
    if (injection.priceApprovalRequired) {
      warnings.push("El precio recalculado se desvía del actual más del umbral configurado — requiere aprobación.");
    }
  } else {
    warnings.push("Lote completado con pérdida total: insumos consumidos, sin producto terminado.");
  }

  // Subproducto bueno: entra con su parte del costo de materiales (ya
  // restada del costo unitario del terminado en el preview). Costo de
  // sucursal al mismo valor; precio solo si es madera sin precio (por pulgada).
  if (preview.byproduct && preview.byproduct.quantity > 0) {
    await createInventoryMovementTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      productId: preview.byproduct.productId,
      movementType: "PRODUCTION_OUTPUT",
      quantity: preview.byproduct.quantity,
      unitCost: preview.byproduct.unitCost,
      referenceType: "ProductionBatch",
      referenceId: batch.id,
      notes: `Subproducto lote ${batch.batchNumber}`,
    });
    outputsCreated += 1;
    const [byproductBefore, byproductSetting] = await Promise.all([
      tx.product.findUnique({ where: { id: preview.byproduct.productId }, select: { isTimber: true } }),
      tx.branchProductSetting.findUnique({ where: { branchId_productId: { branchId: batch.branchId, productId: preview.byproduct.productId } }, select: { branchPrice: true } }),
    ]);
    const byproductTimberPrice = await timberBatchPrice(tx, batch.branchId, preview.byproduct.productId, byproductBefore?.isTimber, byproductSetting?.branchPrice ?? null);
    const byproductCost = new Prisma.Decimal(preview.byproduct.unitCost);
    await tx.branchProductSetting.upsert({
      where: { branchId_productId: { branchId: batch.branchId, productId: preview.byproduct.productId } },
      create: { branchId: batch.branchId, productId: preview.byproduct.productId, branchCost: byproductCost, ...(byproductTimberPrice ? { branchPrice: byproductTimberPrice, priceSource: "PRODUCTION_BATCH" } : {}) },
      update: { branchCost: byproductCost, ...(byproductTimberPrice ? { branchPrice: byproductTimberPrice, priceSource: "PRODUCTION_BATCH" } : {}) },
    });
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: batch.branchId,
        module: "production",
        action: "BATCH_BYPRODUCT",
        entityType: "ProductionBatch",
        entityId: batch.id,
        metadataJson: { ...preview.byproduct } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  // prompt-produccion-materiales.md Fase 2 — segunda calidad: las malas
  // aprovechables entran como stock del producto de segunda, SIN restar del
  // costo de las buenas (unitCost de arriba ya se calculó sin tocar esto).
  // Costo nominal (no literal 0): createInventoryMovementTx rechaza toda
  // entrada a costo 0 (ZERO_COST_INBOUND) salvo la restauración EXPLICIT de
  // una reversión de venta, que no es este caso.
  if (secondGradeQuantity > 0 && batch.recipe.secondGradeProductId) {
    const SECOND_GRADE_NOMINAL_UNIT_COST = 0.01;
    await createInventoryMovementTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      productId: batch.recipe.secondGradeProductId,
      movementType: "PRODUCTION_OUTPUT",
      quantity: secondGradeQuantity,
      unitCost: SECOND_GRADE_NOMINAL_UNIT_COST,
      referenceType: "ProductionBatch",
      referenceId: batch.id,
      notes: `Segunda calidad lote ${batch.batchNumber}`,
    });
    outputsCreated += 1;
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: batch.branchId,
        module: "production",
        action: "BATCH_SECOND_GRADE",
        entityType: "ProductionBatch",
        entityId: batch.id,
        metadataJson: { secondGradeProductId: batch.recipe.secondGradeProductId, secondGradeQuantity } as unknown as Prisma.InputJsonValue,
      },
    });
  }

  const updateResult = await tx.productionBatch.updateMany({
    where: { id, status: batch.status },
    data: {
      status: "COMPLETED",
      producedGoodQuantity: input.producedGoodQuantity,
      producedBadQuantity: input.producedBadQuantity,
      byproductQuantity: preview.byproduct ? preview.byproduct.quantity : null,
      byproductUnitCost: preview.byproduct && preview.byproduct.quantity > 0 ? preview.byproduct.unitCost : null,
      materialsCost: preview.materialsCost,
      laborCost: preview.laborCost,
      overheadCost: preview.overheadCost,
      totalCost: preview.totalCost,
      unitCost: preview.unitCost,
      suggestedPrice: injection.after.branchPrice,
      standardMaterialsCost: preview.standardMaterialsCost,
      standardUnitCost: preview.standardUnitCost,
      priceApprovalRequired: injection.priceApprovalRequired,
      laborEntries: input.laborEntries.length > 0 ? (input.laborEntries as unknown as Prisma.InputJsonValue) : Prisma.JsonNull,
      consumptionMode: preview.consumptionMode,
      materialVarianceCost: preview.consumptionMode === "ACTUAL" ? preview.materialVarianceCost : null,
      yieldVariancePct: preview.yieldVariancePct,
      completedAt: new Date(),
      startedAt: batch.startedAt ?? new Date(),
    },
  });
  if (updateResult.count === 0) throw new Error("BATCH_ALREADY_PROCESSED");

  const updatedBatch = await tx.productionBatch.findUniqueOrThrow({
    where: { id },
    include: {
      recipe: { include: { finishedProduct: { select: { id: true, sku: true, name: true } } } },
      branch: { select: { id: true, code: true, name: true } },
      inputs: { include: { inputProduct: { select: { id: true, sku: true, name: true } } } },
    },
  });

  return {
    ok: true,
    batchId: updatedBatch.id,
    statusAfter: updatedBatch.status,
    producedQuantity: input.producedGoodQuantity,
    totalInputCost: preview.materialsCost,
    unitCost: preview.unitCost,
    standardUnitCost: preview.standardUnitCost,
    variancePct: preview.variancePct,
    yieldPct: preview.yieldPct,
    materialVarianceCost: preview.consumptionMode === "ACTUAL" ? preview.materialVarianceCost : null,
    yieldVariancePct: preview.yieldVariancePct,
    inventoryMovements: { inputsConsumed, outputsCreated },
    injection,
    warnings,
    batch: updatedBatch,
  };
}

/**
 * Completa un lote de producción:
 * 1. Exige el hash de un preview de inyección fresco ("nadie inyecta sin ver").
 * 2. Consume según la foto de insumos del lote (receta × multiplicador, al
 *    WAC del sistema — nunca un costo/cantidad enviado por el cliente).
 * 3. Libera la reserva del lote (se convierte en consumo real).
 * 4. Crea PRODUCTION_OUTPUT e inyecta costo/precio SIEMPRE (Fase 3).
 * 5. Congela costo estándar vs real para la variancia (Fase 5).
 */
export async function completeBatch(
  id: string,
  input: CompleteBatchInput & { actorUserId: string },
) {
  const result = await prisma.$transaction((tx) => completeBatchTx(tx, id, input));

  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "production",
    action: "BATCH_COMPLETE",
    entityType: "ProductionBatch",
    entityId: result.batchId,
    metadataJson: {
      batchNumber: result.batch.batchNumber,
      producedGood: input.producedGoodQuantity,
      producedBad: input.producedBadQuantity,
      totalCost: result.batch.totalCost,
      unitCost: result.unitCost,
      variancePct: result.variancePct,
    },
  });
  if (input.producedBadQuantity > 0) {
    await logAuditEvent({
      actorUserId: input.actorUserId,
      module: "production",
      action: "BATCH_WASTE",
      entityType: "ProductionBatch",
      entityId: result.batchId,
      metadataJson: { wasteQuantity: input.producedBadQuantity, batchNumber: result.batch.batchNumber },
    });
  }
  if (input.producedGoodQuantity <= 0) {
    await logAuditEvent({
      actorUserId: input.actorUserId,
      module: "production",
      action: "BATCH_TOTAL_LOSS",
      entityType: "ProductionBatch",
      entityId: result.batchId,
      metadataJson: { batchNumber: result.batch.batchNumber },
    });
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════════════════
// REVERSAL (Producción v2 Fase 4)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Revierte un lote COMPLETED: devuelve los insumos consumidos al inventario
 * y retira el producto terminado, con movimientos inversos auditados. El
 * WAC se recalcula de forma consistente (createInventoryMovementTx ya hace
 * esto en cada movimiento). No afecta lotes posteriores. Si el terminado ya
 * se vendió y no hay stock para retirar, falla con un error no destructivo
 * en vez de dejar el inventario en negativo silenciosamente.
 */
/** Solo un lote COMPLETED puede revertirse — guard puro, sin acceso a datos. */
export function assertBatchReversible(status: string): void {
  if (status !== "COMPLETED") throw new Error("ONLY_COMPLETED_BATCHES_CAN_BE_REVERSED");
}

/**
 * prompt-produccion-materiales.md Fase 1 (fix Bug 3) — devuelve el costo y
 * precio del producto terminado al valor de ANTES de que este lote los
 * inyectara, pero SOLO si ningún lote posterior ya volvió a inyectar algo
 * nuevo (restaurar encima de eso le borraría un cambio legítimo). El
 * "before" sale del propio evento PRODUCTION_COST_INJECTED de este lote —
 * applyProductionCostsTx ahora lo marca con batchId (ver arriba) porque el
 * entityId del audit log es el Product, compartido por todos los lotes que
 * alguna vez tocaron ese producto; sin el batchId no había forma de saber
 * cuál "before" era el de ESTE lote.
 */
async function restoreProductionCostTx(
  tx: Prisma.TransactionClient,
  input: { batchId: string; branchId: string; finishedProductId: string },
): Promise<{ restored: boolean; warning: string | null }> {
  const myInjection = await tx.auditLog.findFirst({
    where: {
      module: "production",
      action: "PRODUCTION_COST_INJECTED",
      entityType: "Product",
      entityId: input.finishedProductId,
      metadataJson: { path: ["batchId"], equals: input.batchId },
    },
    orderBy: { occurredAt: "desc" },
  });
  if (!myInjection) return { restored: false, warning: null };

  const laterInjection = await tx.auditLog.findFirst({
    where: {
      module: "production",
      action: "PRODUCTION_COST_INJECTED",
      entityType: "Product",
      entityId: input.finishedProductId,
      branchId: input.branchId,
      occurredAt: { gt: myInjection.occurredAt },
    },
  });
  if (laterInjection) {
    return { restored: false, warning: "Precio/costo no restaurado: hubo lotes posteriores." };
  }

  const meta = myInjection.metadataJson as unknown as { before: ProductionCostInjectionSnapshot };
  const before = meta.before;

  // standardSalePrice es NOT NULL en Product — before.standardSalePrice solo
  // sale null si el producto no existía en ese momento (no debería pasar:
  // es el mismo producto que este lote terminó, tiene que existir), así que
  // sin antes válido no hay nada sensato que restaurar ahí.
  if (before.standardSalePrice != null) {
    await tx.product.update({
      where: { id: input.finishedProductId },
      data: { standardSalePrice: new Prisma.Decimal(before.standardSalePrice) },
    });
  }
  await tx.branchProductSetting.upsert({
    where: { branchId_productId: { branchId: input.branchId, productId: input.finishedProductId } },
    create: {
      branchId: input.branchId,
      productId: input.finishedProductId,
      branchCost: before.branchCost != null ? new Prisma.Decimal(before.branchCost) : null,
      branchPrice: before.branchPrice != null ? new Prisma.Decimal(before.branchPrice) : null,
    },
    update: {
      branchCost: before.branchCost != null ? new Prisma.Decimal(before.branchCost) : null,
      branchPrice: before.branchPrice != null ? new Prisma.Decimal(before.branchPrice) : null,
    },
  });
  await tx.auditLog.create({
    data: {
      branchId: input.branchId,
      module: "production",
      action: "PRODUCTION_COST_RESTORED",
      entityType: "Product",
      entityId: input.finishedProductId,
      metadataJson: { batchId: input.batchId, restoredTo: before } as unknown as Prisma.InputJsonValue,
    },
  });
  return { restored: true, warning: null };
}

/**
 * prompt-produccion-materiales.md Fase 1 (fix Bug 1) — el cuerpo
 * transaccional, separado del wrapper para poder probarlo con un tx fake
 * (mismo patrón que completeBatchTx arriba). Mismo lock + relectura +
 * update condicional.
 */
export async function reverseBatchTx(
  tx: Prisma.TransactionClient,
  id: string,
  input: ReverseBatchInput & { actorUserId: string },
) {
  await tx.$queryRaw`SELECT id FROM "ProductionBatch" WHERE id = ${id} FOR UPDATE`;

  const batch = await tx.productionBatch.findUnique({
    where: { id },
    include: { recipe: { include: { finishedProduct: true } }, inputs: true },
  });
  if (!batch) throw new Error("BATCH_NOT_FOUND");
  assertBatchReversible(batch.status);

  // 1. Retirar el producto terminado que se había agregado.
  if (batch.producedGoodQuantity != null && new Prisma.Decimal(batch.producedGoodQuantity).gt(0)) {
    const finishedShared = await getSharedInventoryBalance(tx, {
      branchId: batch.branchId,
      productId: batch.recipe.finishedProductId,
    });
    const availableSaleQty = finishedShared.conversion && finishedShared.balance
      ? convertBaseQtyToSaleQty({ baseQuantity: finishedShared.balance.quantityOnHand, conversionFactor: finishedShared.conversion.conversionFactor })
      : (finishedShared.balance?.quantityOnHand ?? new Prisma.Decimal(0));
    if (availableSaleQty.lt(batch.producedGoodQuantity)) {
      throw new Error("INSUFFICIENT_STOCK_TO_REVERSE: El producto terminado ya no tiene suficiente stock para revertir (fue vendido o trasladado).");
    }
    await createInventoryMovementTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      productId: batch.recipe.finishedProductId,
      movementType: "PRODUCTION_REVERSAL_OUT",
      quantity: batch.producedGoodQuantity,
      unitCost: batch.unitCost ? Number(batch.unitCost) : 0,
      referenceType: "ProductionBatch",
      referenceId: batch.id,
      notes: `Reversión lote ${batch.batchNumber}: retiro de producto terminado`,
    });
  }

  // 1b. Retirar el subproducto bueno que había entrado.
  if (batch.recipe.byproductProductId && batch.byproductQuantity != null && batch.byproductQuantity > 0) {
    const byproductShared = await getSharedInventoryBalance(tx, { branchId: batch.branchId, productId: batch.recipe.byproductProductId });
    const availableByproduct = byproductShared.conversion && byproductShared.balance
      ? convertBaseQtyToSaleQty({ baseQuantity: byproductShared.balance.quantityOnHand, conversionFactor: byproductShared.conversion.conversionFactor })
      : (byproductShared.balance?.quantityOnHand ?? new Prisma.Decimal(0));
    if (availableByproduct.lt(batch.byproductQuantity)) {
      throw new Error("INSUFFICIENT_STOCK_TO_REVERSE: El subproducto ya no tiene suficiente stock para revertir (fue vendido o trasladado).");
    }
    await createInventoryMovementTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      productId: batch.recipe.byproductProductId,
      movementType: "PRODUCTION_REVERSAL_OUT",
      quantity: batch.byproductQuantity,
      unitCost: batch.byproductUnitCost ? Number(batch.byproductUnitCost) : 0,
      referenceType: "ProductionBatch",
      referenceId: batch.id,
      notes: `Reversión lote ${batch.batchNumber}: retiro de subproducto`,
    });
  }

  // 2. Devolver los insumos consumidos.
  for (const bi of batch.inputs) {
    if (bi.actualQuantity == null || new Prisma.Decimal(bi.actualQuantity).lte(0)) continue;
    await createInventoryMovementTx(tx, {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      productId: bi.inputProductId,
      movementType: "PRODUCTION_REVERSAL_IN",
      quantity: bi.actualQuantity,
      unitCost: bi.unitCost ? Number(bi.unitCost) : 0,
      referenceType: "ProductionBatch",
      referenceId: batch.id,
      notes: `Reversión lote ${batch.batchNumber}: devolución de insumo`,
    });
  }

  // 3. Restaurar costo/precio si nadie inyectó después (fix Bug 3).
  let priceRestoreWarning: string | null = null;
  if (batch.producedGoodQuantity != null && new Prisma.Decimal(batch.producedGoodQuantity).gt(0)) {
    const { warning } = await restoreProductionCostTx(tx, {
      batchId: batch.id,
      branchId: batch.branchId,
      finishedProductId: batch.recipe.finishedProductId,
    });
    priceRestoreWarning = warning;
  }

  const updateResult = await tx.productionBatch.updateMany({
    where: { id, status: batch.status },
    data: {
      status: "REVERSED",
      reversedAt: new Date(),
      reversedByUserId: input.actorUserId,
      reversalReason: input.reason,
    },
  });
  if (updateResult.count === 0) throw new Error("BATCH_ALREADY_PROCESSED");

  const updated = await tx.productionBatch.findUniqueOrThrow({
    where: { id },
    include: {
      recipe: { select: { id: true, name: true, code: true } },
      branch: { select: { id: true, code: true, name: true } },
    },
  });

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: batch.branchId,
      module: "production",
      action: "BATCH_REVERSED",
      entityType: "ProductionBatch",
      entityId: batch.id,
      metadataJson: {
        batchNumber: batch.batchNumber,
        reason: input.reason,
        producedGoodQuantity: batch.producedGoodQuantity,
        inputsReturned: batch.inputs.length,
        priceRestoreWarning,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return { ...updated, warnings: priceRestoreWarning ? [priceRestoreWarning] : [] };
}

export async function reverseBatch(
  id: string,
  input: ReverseBatchInput & { actorUserId: string },
) {
  return prisma.$transaction((tx) => reverseBatchTx(tx, id, input));
}

// ═══════════════════════════════════════════════════════════════════════════
// COST CALCULATION (preview de planificación, no muta nada)
// ═══════════════════════════════════════════════════════════════════════════

export async function calculateCost(input: CalculateCostInput) {
  const recipe = await prisma.productionRecipe.findUnique({
    where: { id: input.recipeId },
    include: { inputs: { include: { inputProduct: true } } },
  });
  if (!recipe) throw new Error("INVALID_INPUT: Receta no encontrada");

  // prompt-produccion-materiales.md Fase 2 — merma esperada: el preview de
  // planificación ya avisa que hará falta más insumo del que la receta
  // pide a secas, si la receta tiene wastePercent configurado.
  const baseMultiplier = new Prisma.Decimal(input.plannedQuantity).div(recipe.expectedQuantity);
  const multiplier = applyWasteFactor(baseMultiplier, recipe.wastePercent);
  const { lines, totalCost } = await computeStandardMaterialsLinesTx(prisma, {
    branchId: input.branchId,
    multiplier,
    recipeInputs: recipe.inputs,
  });
  const { laborCost, overheadCost } = computeLaborAndOverhead(recipe, totalCost);
  const grandTotalCost = totalCost.add(laborCost).add(overheadCost);
  const estimatedUnitCost = input.plannedQuantity > 0 ? grandTotalCost.div(input.plannedQuantity) : new Prisma.Decimal(0);
  const suggestedPrice = recipe.targetMarginPct != null
    ? calculateTargetMarginPrice(estimatedUnitCost, recipe.targetMarginPct, new Prisma.Decimal(1))
    : null;

  return {
    recipe: { id: recipe.id, name: recipe.name, code: recipe.code },
    plannedQuantity: input.plannedQuantity,
    multiplier: multiplier.toNumber(),
    inputs: lines.map((l) => ({
      productId: l.inputProductId,
      productName: l.productName,
      productSku: l.productSku,
      recipeQtyPerBatch: l.recipeQtyPerBatch,
      neededQuantity: l.neededQuantity.toNumber(),
      unit: l.unit,
      currentWac: l.wacSaleUnit.toNumber(),
      currentStock: l.stockSaleUnit.toNumber(),
      estimatedCost: l.lineCost.toNumber(),
      hasEnoughStock: l.hasEnoughStock,
    })),
    totalMaterialsCost: totalCost.toNumber(),
    laborCost: laborCost.toNumber(),
    overheadCost: overheadCost.toNumber(),
    estimatedUnitCost: estimatedUnitCost.toNumber(),
    allInputsAvailable: lines.every((l) => l.hasEnoughStock),
    targetMarginPct: recipe.targetMarginPct,
    suggestedPrice: suggestedPrice != null ? suggestedPrice.toNumber() : null,
  };
}
