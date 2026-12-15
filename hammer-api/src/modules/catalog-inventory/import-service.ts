import { InventoryMovementType, Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { readCsvContent, readExcelBase64 } from "@/modules/import-excel/excel-reader";
import { buildHeaderIndex, normalizeHeader, pickByAlias } from "@/modules/import-excel/header-matcher";
import { generateSkuForProduct, normalizeManualSku } from "@/modules/catalog/sku-generator";
import { createInventoryMovementTx } from "@/modules/inventory/service";
import { getEffectiveProductPricing } from "@/modules/catalog/effective-pricing";
import { assertPriceNotBelowCost } from "@/modules/pricing/price-guard";
import { getProductStockConversion } from "@/modules/inventory/unit-conversion";
import { detectPackageCostAsUnitCost, maxPackageFactorForSanityCheck } from "@/modules/inventory/wac";
import { resolveGlobalCostWriteTarget } from "@/modules/catalog/service";
import { isWacDrivesCostChainEnabled } from "@/modules/catalog/cost-chain-config";
import { suspectCostEqualsPrice } from "@/modules/pricing/cost-correction-service";
import { resolveInboundUnitCost, resolveInboundUnitCostBatch } from "@/modules/inventory/resolve-inbound-unit-cost";
import { mapIntakeErrorToSpanish } from "@/modules/inventory/intake-error-messages";

const INVENTORY_IMPORT_BATCH_STATUS = {
  UPLOADED: "UPLOADED",
  PREVIEWED: "PREVIEWED",
  EXECUTING: "EXECUTING",
  EXECUTED: "EXECUTED",
  FAILED: "FAILED",
  CANCELLED: "CANCELLED",
  ROLLED_BACK: "ROLLED_BACK",
} as const;

const INVENTORY_IMPORT_LINE_STATUS = {
  READY: "READY",
  ERROR: "ERROR",
  EXECUTED: "EXECUTED",
  SKIPPED: "SKIPPED",
  FAILED: "FAILED",
  ROLLED_BACK: "ROLLED_BACK",
} as const;

type UnifiedImportType =
  | "CATALOG_ONLY"
  | "CATALOG_WITH_INITIAL_STOCK"
  | "CATALOG_WITH_INITIAL_INVENTORY"
  | "INVENTORY_ADD_STOCK"
  | "INVENTORY_ONLY"
  | "INVENTORY_SET_STOCK"
  | "GLOBAL_PRICES_COSTS"
  | "BRANCH_PRICES_COSTS"
  | "PRICES_COSTS_ONLY"
  | "PHYSICAL_COUNT_ADJUSTMENT"
  | "PHYSICAL_COUNT";

type NormalizedImportType =
  | "CATALOG_ONLY"
  | "CATALOG_WITH_INITIAL_STOCK"
  | "INVENTORY_ADD_STOCK"
  | "INVENTORY_SET_STOCK"
  | "GLOBAL_PRICES_COSTS"
  | "BRANCH_PRICES_COSTS"
  | "PHYSICAL_COUNT_ADJUSTMENT";

type DestinationMode = "SINGLE" | "MULTI" | "ALL" | "FILE";

type RawRow = {
  rowNumber: number;
  sku: string;
  name: string;
  categoryCode?: string;
  unit?: string;
  branchCode?: string;
  quantity?: number;
  cost?: number;
  price?: number;
};

export type UnifiedImportItem = {
  rowNumber: number;
  sku: string;
  name: string;
  categoryCode?: string;
  unit?: string;
  action: "Crear producto" | "Actualizar producto" | "Crear inventario inicial" | "Sumar stock" | "Fijar stock" | "Ajustar stock" | "Actualizar costo" | "Actualizar precio" | "Ignorar" | "Sin cambios" | "Error";
  targetBranchId: string;
  targetBranchCode: string;
  targetBranchName: string;
  quantity: number | null;
  unitCost: number | null;
  standardSalePrice: number | null;
  productStatus: "EXISTING" | "NEW";
  status: "READY" | "ERROR";
  messages: string[];
  raw: RawRow;
};

type PreviewInput = {
  actorUserId: string;
  fileContent?: string;
  fileBase64?: string;
  importType: UnifiedImportType;
  destinationMode: DestinationMode;
  branchIds?: string[];
  defaultBranchId?: string;
  createMissingProducts?: boolean;
  defaultCategoryId?: string;
  defaultUnit?: string;
  defaultStandardSalePrice?: number;
  /**
   * "una planilla de inventario no debería reescribir precios de venta
   * salvo que alguien lo pida explícitamente" (Parte B.2) — apagado por
   * defecto. Gatea SOLO la escritura de standardSalePrice que CATALOG_WITH_INITIAL_STOCK
   * hace como efecto colateral de cargar existencias; GLOBAL_PRICES_COSTS/
   * BRANCH_PRICES_COSTS (imports dedicados de precio) no se gatean.
   */
  updateSalePrices?: boolean;
};

type ExecuteInput = {
  actorUserId: string;
  batchId: string;
};

class ImportLineExecutionError extends Error {
  constructor(
    message: string,
    readonly lineId: string,
    readonly rowNumber: number,
  ) {
    super(message);
    this.name = "ImportLineExecutionError";
  }
}

function normalizeImportType(importType: UnifiedImportType, destinationMode?: DestinationMode): NormalizedImportType {
  if (importType === "CATALOG_WITH_INITIAL_INVENTORY") return "CATALOG_WITH_INITIAL_STOCK";
  if (importType === "INVENTORY_ONLY") return "INVENTORY_ADD_STOCK";
  if (importType === "PHYSICAL_COUNT") return "PHYSICAL_COUNT_ADJUSTMENT";
  if (importType === "PRICES_COSTS_ONLY") return destinationMode === "FILE" || destinationMode === "SINGLE" || destinationMode === "MULTI" || destinationMode === "ALL"
    ? "BRANCH_PRICES_COSTS"
    : "GLOBAL_PRICES_COSTS";
  return importType;
}

function toNumber(value: string | undefined) {
  if (!value?.trim()) return undefined;
  const parsed = Number(value.trim().replace(",", "."));
  return Number.isFinite(parsed) ? parsed : undefined;
}

const QUANTITY_ALIASES = ["cantidad", "qty", "quantity", "conteo", "cant", "stock", "unidades", "existencia"];

/**
 * Sin esta guía, un archivo sin columna de cantidad (p. ej. "stock MGA", que
 * es como la exportación del catálogo nombra el stock a propósito para no
 * tocar inventario al re-importar) daba "Cantidad invalida." en TODAS las
 * filas sin decir por qué. null = el archivo sí trae cantidad.
 */
export function missingQuantityColumnMessage(headers: string[]): string | null {
  const normalized = headers.map((h) => normalizeHeader(String(h ?? "")));
  if (normalized.some((h) => QUANTITY_ALIASES.includes(h))) return null;
  const lookalike = headers.find((_, i) => /^(stock|cantidad|existencia|conteo|cant|qty|unidades)/.test(normalized[i]));
  return lookalike
    ? `El archivo no tiene columna "cantidad". La columna "${lookalike}" no se lee como cantidad: renómbrala a "cantidad".`
    : 'El archivo no tiene columna "cantidad". Agrégala para cargar existencias.';
}

async function readRows(input: Pick<PreviewInput, "fileContent" | "fileBase64">): Promise<{ rows: RawRow[]; headers: string[] }> {
  const matrix = input.fileBase64 ? await readExcelBase64(input.fileBase64) : readCsvContent(input.fileContent ?? "");
  if (matrix.length < 2) return { rows: [], headers: matrix[0] ?? [] };
  const index = buildHeaderIndex(matrix[0]);
  const pick = (cells: string[], names: string[]) => pickByAlias(cells, index, names);

  const rows = matrix.slice(1).map((cells, idx) => ({
    rowNumber: idx + 2,
    sku: normalizeManualSku(pick(cells, ["sku", "codigo", "code", "itemcode", "productcode", "referencia", "ref", "clave", "articulo"])),
    name: pick(cells, ["nombre", "producto", "name", "descripcion", "productname", "material", "item", "articulo", "concepto", "nombrematerial", "nombreproducto"]),
    categoryCode: pick(cells, ["categoria", "categorias", "category", "categories", "grupodeproductos", "grupo", "familia", "rubro", "departamento"]) || undefined,
    unit: (pick(cells, ["unidad", "unit", "uom", "um", "unidadmedida", "medida"]).trim().toUpperCase()) || undefined,
    branchCode: pick(cells, ["sucursal", "branch", "branchcode", "bodega", "almacen"]).toUpperCase() || undefined,
    quantity: toNumber(pick(cells, QUANTITY_ALIASES)),
    cost: toNumber(pick(cells, ["costo", "cost", "costounitario", "unitcost", "costprice", "costbeftax", "costocompra", "preciocosto", "costounit"])),
    price: toNumber(pick(cells, ["precio", "price", "standardsaleprice", "precioventa", "pventa", "pvp"])),
  })).filter((row) => row.sku || row.name);
  return { rows, headers: matrix[0] };
}

function fileHash(input: Pick<PreviewInput, "fileContent" | "fileBase64">) {
  return createHash("sha256").update(input.fileBase64 ?? input.fileContent ?? "").digest("hex");
}

function needsBranch(importType: NormalizedImportType) {
  return importType !== "CATALOG_ONLY" && importType !== "GLOBAL_PRICES_COSTS";
}

/** Tipos que SUMAN la cantidad del archivo (entrada); los de conteo la fijan con un delta. */
function addsInventory(importType: NormalizedImportType) {
  return importType === "CATALOG_WITH_INITIAL_STOCK" || importType === "INVENTORY_ADD_STOCK";
}

/**
 * ¿La fila necesita costo positivo? Solo al SUMAR con cantidad > 0. Fijar stock o un
 * conteo solo corrigen la cantidad: nunca piden costo, aunque el stock suba.
 */
export function importRowNeedsCost(importType: NormalizedImportType, quantity: number | undefined) {
  return quantity !== undefined && addsInventory(importType) && quantity > 0;
}

function changesInventory(importType: NormalizedImportType) {
  return importType === "CATALOG_WITH_INITIAL_STOCK"
    || importType === "INVENTORY_ADD_STOCK"
    || importType === "INVENTORY_SET_STOCK"
    || importType === "PHYSICAL_COUNT_ADJUSTMENT";
}

function messagesJson(messages: string[]): Prisma.InputJsonValue {
  return messages;
}

function rawJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function toCsvValue(value: unknown) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function buildImportPreviewCsv(items: UnifiedImportItem[]) {
  const rows: Array<Array<string | number>> = [["fila", "sku", "producto", "accion", "sucursal", "cantidad", "costo", "precio", "estado", "mensajes"]];
  for (const item of items) {
    rows.push([
      item.rowNumber,
      item.sku,
      item.name,
      item.action,
      item.targetBranchCode,
      item.quantity ?? "",
      item.unitCost ?? "",
      item.standardSalePrice ?? "",
      item.status,
      item.messages.join(" | "),
    ]);
  }
  return rows.map((row) => row.map(toCsvValue).join(",")).join("\n");
}

/**
 * D · Fase 3 (prompt-completo-pendientes-2026-10.md) — "prevención en el
 * saldo inicial y la importación": si una fila trae costo = precio exacto,
 * es casi siempre un error de carga (se tecleó el precio en la columna del
 * costo, o al revés) — mismo criterio que suspectCostEqualsPrice
 * (cost-correction-service.ts), reusado, no reimplementado. NO bloquea el
 * import — solo avisa en la vista previa.
 */
export function countCostEqualsPriceRows(items: Array<{ unitCost: number | null; standardSalePrice: number | null }>): number {
  return items.filter((item) => suspectCostEqualsPrice(item.unitCost, item.standardSalePrice) !== null).length;
}

/* ── Analyze: detect missing categories and new products before preview ── */
export async function analyzeUnifiedImport(input: Pick<PreviewInput, "fileContent" | "fileBase64" | "importType" | "destinationMode" | "defaultCategoryId">) {
  const [{ rows }, categories] = await Promise.all([
    readRows(input),
    prisma.category.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true } }),
  ]);
  const categoryByCode = new Map(categories.map((c) => [c.code.toUpperCase(), c]));
  const categoryByName = new Map(categories.map((c) => [c.name.toUpperCase(), c]));
  const defaultCategory = input.defaultCategoryId ? categories.find((c) => c.id === input.defaultCategoryId) : null;

  // Collect unique category values from file (could be codes or names)
  const fileCategoryCodes = new Set<string>();
  for (const row of rows) {
    if (row.categoryCode?.trim()) fileCategoryCodes.add(row.categoryCode.trim().toUpperCase());
  }

  // Detect which are missing (check by code AND by name)
  const missingCategories: string[] = [];
  for (const code of fileCategoryCodes) {
    if (!categoryByCode.has(code) && !categoryByName.has(code)) missingCategories.push(code);
  }

  // Detect SKUs that don't exist → new products (case-insensitive to tolerate mixed-case in DB)
  const skuList = [...new Set(rows.filter((r) => r.sku).map((r) => r.sku))];
  const existingProducts = skuList.length > 0
    ? await prisma.$queryRaw<Array<{ sku: string }>>`
        SELECT sku FROM "Product" WHERE UPPER(sku) = ANY(ARRAY[${Prisma.join(skuList.map((s) => s.toUpperCase()))}])`
    : [];
  const existingSkuSet = new Set((existingProducts as Array<{ sku: string }>).map((p) => p.sku.toUpperCase()));

  let newProductCount = 0;
  let autoSkuCount = 0;
  for (const row of rows) {
    if (row.sku) {
      if (!existingSkuSet.has(row.sku.toUpperCase())) newProductCount++;
    } else if (row.name?.trim()) {
      newProductCount++;
      autoSkuCount++;
    }
  }

  return {
    totalRows: rows.length,
    missingCategories, // category codes not found in system
    newProductCount,
    autoSkuCount,     // products without SKU that will get auto-generated SKU
    defaultCategoryName: defaultCategory?.name ?? null,
    existingCategories: categories.map((c) => ({ code: c.code, name: c.name })),
  };
}

/**
 * Generate a smart short code from a category name.
 * Examples: "CEMENTO" → "CEM", "ALAMBRE" → "ALM", "TORNILLOS" → "TOR", "FERRETERIA" → "FER"
 * If the 3-letter code already exists, tries 4 letters, then adds a number suffix.
 */
function generateSmartCategoryCode(name: string, existingCodes: Set<string>): string {
  const clean = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!clean) return name.toUpperCase().slice(0, 6);

  // Try 3, 4, 5 letter prefixes
  for (const len of [3, 4, 5]) {
    const candidate = clean.slice(0, len);
    if (candidate.length >= len && !existingCodes.has(candidate)) return candidate;
  }

  // Try with numeric suffix
  const base = clean.slice(0, 3);
  for (let i = 2; i <= 99; i++) {
    const candidate = `${base}${i}`;
    if (!existingCodes.has(candidate)) return candidate;
  }

  return clean.slice(0, 8);
}

/* ── Bulk-create missing categories (called before preview if user confirms) ── */
export async function createMissingCategoriesForImport(categoryCodes: string[], actorUserId: string) {
  const existing = await prisma.category.findMany({ select: { code: true, name: true } });
  const existingCodes = new Set(existing.map((c) => c.code.toUpperCase()));
  const existingNames = new Set(existing.map((c) => c.name.toUpperCase()));
  // Filter out codes whose name already exists as well
  const toCreate = categoryCodes.filter((code) => !existingCodes.has(code.toUpperCase()) && !existingNames.has(code.toUpperCase()));
  const created: Array<{ id: string; code: string; name: string }> = [];
  for (const rawName of toCreate) {
    const smartCode = generateSmartCategoryCode(rawName, existingCodes);
    existingCodes.add(smartCode); // Reserve so next iteration won't collide
    const displayName = rawName.charAt(0).toUpperCase() + rawName.slice(1).toLowerCase();
    const cat = await prisma.category.create({
      data: { code: smartCode, name: displayName },
    });
    await prisma.auditLog.create({
      data: {
        actorUserId,
        module: "catalog",
        action: "CATEGORY_CREATE",
        entityType: "Category",
        entityId: cat.id,
        metadataJson: { source: "IMPORT_AUTO_CREATE", code: cat.code, originalName: rawName },
      },
    });
    created.push({ id: cat.id, code: cat.code, name: cat.name });
  }
  return { created };
}

export async function previewUnifiedCatalogInventoryImport(input: PreviewInput) {
  const importType = normalizeImportType(input.importType, input.destinationMode);
  const [{ rows, headers }, branches, categories] = await Promise.all([
    readRows(input),
    prisma.branch.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
    prisma.category.findMany({ where: { isActive: true }, select: { id: true, code: true, name: true } }),
  ]);
  const branchById = new Map(branches.map((branch) => [branch.id, branch]));
  const branchByCode = new Map(branches.map((branch) => [branch.code.toUpperCase(), branch]));
  const categoryByCode = new Map(categories.map((category) => [category.code.toUpperCase(), category]));
  const categoryByName = new Map(categories.map((category) => [category.name.toUpperCase(), category]));
  const defaultCategory = input.defaultCategoryId ? categories.find((category) => category.id === input.defaultCategoryId) : null;
  const reservedSkus = new Set<string>();
  const skuByRowNumber = new Map<number, string>();

  // Pre-lookup by name for rows without SKU so we reuse existing product SKUs
  // and avoid creating duplicates on re-import.
  const noSkuNames = [...new Set(rows.filter((r) => !r.sku && r.name.trim()).map((r) => r.name.trim()))];
  const existingByNameRaw = noSkuNames.length > 0
    ? await prisma.$queryRaw<Array<{ id: string; sku: string; name: string }>>`
        SELECT id, sku, name FROM "Product"
        WHERE UPPER(name) = ANY(ARRAY[${Prisma.join(noSkuNames.map((n) => n.toUpperCase()))}])`
    : [];
  const existingByNameMap = new Map(existingByNameRaw.map((p) => [p.name.toUpperCase(), p]));

  for (const row of rows) {
    let sku = "";
    if (row.sku) {
      // Manual SKU already normalized at read time — skip DB call
      sku = row.sku;
    } else if (row.name.trim()) {
      // If a product with this name already exists, reuse its SKU to avoid duplicates
      const existingByName = existingByNameMap.get(row.name.trim().toUpperCase());
      if (existingByName) {
        sku = existingByName.sku;
      } else {
        const categoryName = row.categoryCode ? (categoryByCode.get(row.categoryCode.toUpperCase()) ?? categoryByName.get(row.categoryCode.toUpperCase()))?.name ?? row.categoryCode : defaultCategory?.name ?? null;
        sku = await generateSkuForProduct(prisma, {
          productName: row.name,
          categoryName,
          sku: row.sku,
        }, reservedSkus);
      }
    }
    reservedSkus.add(sku);
    skuByRowNumber.set(row.rowNumber, sku);
  }

  const skuList = Array.from(new Set(skuByRowNumber.values())).filter(Boolean);
  const products = skuList.length > 0
    ? await prisma.$queryRaw<Array<{ id: string; sku: string; standardSalePrice: Prisma.Decimal }>>`
        SELECT id, sku, "standardSalePrice" FROM "Product" WHERE UPPER(sku) = ANY(ARRAY[${Prisma.join(skuList.map((s) => s.toUpperCase()))}])`
    : [];
  const existingSkus = new Set(products.map((product) => product.sku.toUpperCase()));
  const currentPriceBySku = new Map(products.map((product) => [product.sku.toUpperCase(), Number(product.standardSalePrice)]));

  const resolveBranches = (row: RawRow) => {
    if (!needsBranch(importType)) return [null];
    if (input.destinationMode === "ALL") return branches;
    if (input.destinationMode === "MULTI") return (input.branchIds ?? []).map((id) => branchById.get(id)).filter(Boolean);
    if (input.destinationMode === "FILE") return row.branchCode ? [branchByCode.get(row.branchCode)].filter(Boolean) : [];
    return input.defaultBranchId ? [branchById.get(input.defaultBranchId)].filter(Boolean) : [];
  };

  const missingQuantityColumn = changesInventory(importType) ? missingQuantityColumnMessage(headers) : null;
  // Antes la ejecución mandaba costo 0 a toda entrada sin columna costo y el
  // inventario la rechazaba (ZERO_COST_INBOUND) abortando el lote entero; la
  // vista previa la dejaba pasar como READY. Se valida acá con la misma cadena
  // que usa el guardado (resolveInboundUnitCostBatch).
  const productIdBySku = new Map(products.map((p) => [p.sku.toUpperCase(), p.id]));
  const balances = changesInventory(importType) && products.length > 0
    ? await prisma.inventoryBalance.findMany({ where: { productId: { in: products.map((p) => p.id) } }, select: { productId: true, branchId: true, quantityOnHand: true } })
    : [];
  const onHand = new Map(balances.map((b) => [`${b.branchId}:${b.productId}`, Number(b.quantityOnHand)]));
  const needsCostFor = (qty: number | undefined) => importRowNeedsCost(importType, qty);
  const costPairs: Array<{ productId: string; branchId: string; enteredCost: null }> = [];
  for (const row of rows) {
    if (row.cost !== undefined && row.cost > 0) continue;
    const productId = productIdBySku.get((skuByRowNumber.get(row.rowNumber) ?? row.sku).toUpperCase());
    if (!productId) continue;
    for (const branch of resolveBranches(row)) {
      if (branch && needsCostFor(row.quantity)) costPairs.push({ productId, branchId: branch.id, enteredCost: null });
    }
  }
  const resolvedCost = costPairs.length > 0 ? await resolveInboundUnitCostBatch(prisma, costPairs) : new Map();
  let addsOnTopOfStock = 0;

  const items: UnifiedImportItem[] = [];
  for (const row of rows) {
    const rowSku = skuByRowNumber.get(row.rowNumber) ?? row.sku;
    const targets = resolveBranches(row);
    if (targets.length === 0) {
      items.push({
        rowNumber: row.rowNumber,
        sku: rowSku,
        name: row.name,
        categoryCode: row.categoryCode,
        unit: row.unit,
        action: "Error",
        targetBranchId: "",
        targetBranchCode: row.branchCode ?? "",
        targetBranchName: "Sin sucursal valida",
        quantity: row.quantity ?? null,
        unitCost: row.cost ?? null,
        standardSalePrice: row.price ?? null,
        productStatus: existingSkus.has(rowSku) ? "EXISTING" : "NEW",
        status: "ERROR",
        messages: ["No se pudo resolver la sucursal."],
        raw: row,
      });
      continue;
    }

    for (const branch of targets) {
      const exists = existingSkus.has(rowSku);
      const messages: string[] = [];
      if (!exists && !row.name) messages.push("Producto nuevo requiere nombre.");
      if (!exists && importType === "INVENTORY_ADD_STOCK") messages.push("Inventario requiere SKU existente o usa Catalogo + inventario inicial.");
      if (changesInventory(importType)) {
        if (missingQuantityColumn) messages.push(missingQuantityColumn);
        else if (row.quantity === undefined) messages.push("Falta la cantidad.");
        else if (row.quantity < 0) messages.push("Cantidad invalida.");
      }
      if (row.cost !== undefined && row.cost < 0) messages.push("Costo invalido.");
      if (row.price !== undefined && row.price < 0) messages.push("Precio invalido.");
      if ((importType === "CATALOG_WITH_INITIAL_STOCK" || importType === "INVENTORY_ADD_STOCK") && row.cost !== undefined && row.cost <= 0 && (row.quantity ?? 0) > 0) {
        messages.push("Entradas de inventario requieren costo positivo.");
      }
      const productId = productIdBySku.get(rowSku.toUpperCase());
      const current = productId && branch ? onHand.get(`${branch.id}:${productId}`) ?? 0 : 0;
      if (!messages.length && branch && needsCostFor(row.quantity) && !(row.cost !== undefined && row.cost > 0)) {
        if (!(productId && resolvedCost.get(`${branch.id}:${productId}`)?.cost)) {
          messages.push(`Sin costo: agrega la columna "costo" (${exists ? "el producto no tiene costo" : "producto nuevo"} en ${branch.code}).`);
        }
      }
      if (!messages.length && addsInventory(importType) && exists && (row.quantity ?? 0) > 0 && current > 0) addsOnTopOfStock += 1;

      const action = (() => {
        if (messages.length) return "Error";
        if (importType === "CATALOG_ONLY") return exists ? "Actualizar producto" : "Crear producto";
        if (addsInventory(importType) && row.quantity === 0) return exists ? "Sin cambios" : "Crear producto";
        if (importType === "CATALOG_WITH_INITIAL_STOCK") return exists ? "Crear inventario inicial" : "Crear producto";
        if (importType === "INVENTORY_ADD_STOCK") return "Sumar stock";
        if (importType === "INVENTORY_SET_STOCK") return "Fijar stock";
        if (importType === "PHYSICAL_COUNT_ADJUSTMENT") return "Ajustar stock";
        if (importType === "GLOBAL_PRICES_COSTS" || importType === "BRANCH_PRICES_COSTS") {
          if (row.price !== undefined && row.cost !== undefined) return "Actualizar precio";
          if (row.price !== undefined) return "Actualizar precio";
          if (row.cost !== undefined) return "Actualizar costo";
        }
        return "Ignorar";
      })();

      items.push({
        rowNumber: row.rowNumber,
        sku: rowSku,
        name: row.name,
        categoryCode: row.categoryCode,
        unit: row.unit,
        action,
        targetBranchId: branch?.id ?? "",
        targetBranchCode: branch?.code ?? "GLOBAL",
        targetBranchName: branch?.name ?? "Catalogo maestro",
        quantity: row.quantity ?? null,
        unitCost: row.cost ?? null,
        standardSalePrice: row.price ?? null,
        productStatus: exists ? "EXISTING" : "NEW",
        status: messages.length ? "ERROR" : "READY",
        messages,
        raw: row,
      });
    }
  }

  // Parte B.2 — "el preview del lote tiene que mostrar 'N productos van a
  // cambiar de precio' con la lista y el antes/después de cada uno".
  // Solo aplica al efecto colateral de CATALOG_WITH_INITIAL_STOCK (una
  // planilla de existencias que TAMBIÉN trae columna de precio) — los
  // imports dedicados de precio no necesitan este aviso, es su función.
  const priceChangesBySku = new Map<string, { sku: string; name: string; previousPrice: number; newPrice: number }>();
  if (importType === "CATALOG_WITH_INITIAL_STOCK") {
    for (const item of items) {
      if (item.status !== "READY" || item.standardSalePrice === null || item.productStatus !== "EXISTING") continue;
      const previousPrice = currentPriceBySku.get(item.sku.toUpperCase());
      if (previousPrice === undefined || previousPrice === item.standardSalePrice) continue;
      priceChangesBySku.set(item.sku.toUpperCase(), { sku: item.sku, name: item.name, previousPrice, newPrice: item.standardSalePrice });
    }
  }
  const priceChanges = [...priceChangesBySku.values()];

  const summary = {
    parsedRows: rows.length,
    expandedRows: items.length,
    existingProducts: items.filter((item) => item.productStatus === "EXISTING").length,
    newProducts: items.filter((item) => item.productStatus === "NEW").length,
    readyRows: items.filter((item) => item.status === "READY").length,
    errorRows: items.filter((item) => item.status === "ERROR").length,
    ready: items.filter((item) => item.status === "READY").length,
    errors: items.filter((item) => item.status === "ERROR").length,
    status: INVENTORY_IMPORT_BATCH_STATUS.PREVIEWED,
    priceChangeCount: priceChanges.length,
    // D · Fase 3 — "Costo igual al precio en N filas: ¿lo cargaste en la
    // columna correcta?", no bloqueante.
    missingQuantityColumn,
    // "Catálogo + Inventario" SUMA: productos que ya tienen existencias en la sucursal y recibirán más.
    addsOnTopOfStock,
    costEqualsPriceCount: countCostEqualsPriceRows(items.map((item) => ({ unitCost: item.unitCost, standardSalePrice: item.standardSalePrice }))),
  };
  const previewCsv = buildImportPreviewCsv(items);

  const batch = await prisma.inventoryImportBatch.create({
    data: {
      importType,
      destinationMode: input.destinationMode,
      defaultBranchId: input.defaultBranchId ?? null,
      fileHash: fileHash(input),
      summaryJson: rawJson(summary),
      rawJson: rawJson({
        originalImportType: input.importType,
        importType,
        destinationMode: input.destinationMode,
        branchIds: input.branchIds ?? [],
        defaultBranchId: input.defaultBranchId ?? null,
        fileHash: fileHash(input),
      }),
      status: INVENTORY_IMPORT_BATCH_STATUS.PREVIEWED,
      createdByUserId: input.actorUserId,
      createMissingProducts: Boolean(input.createMissingProducts),
      updateSalePrices: Boolean(input.updateSalePrices),
      defaultCategoryId: input.defaultCategoryId ?? null,
      defaultUnit: input.defaultUnit?.trim() || "UN",
      defaultStandardSalePrice: input.defaultStandardSalePrice === undefined ? null : new Prisma.Decimal(input.defaultStandardSalePrice),
      lines: {
        create: items.map((item) => ({
          rowNumber: item.rowNumber,
          sku: item.sku,
          name: item.name,
          categoryCode: item.categoryCode ?? null,
          unit: item.unit ?? null,
          action: item.action,
          targetBranchId: item.targetBranchId || null,
          targetBranchCode: item.targetBranchCode || null,
          targetBranchName: item.targetBranchName || null,
          quantity: item.quantity === null ? null : new Prisma.Decimal(item.quantity),
          unitCost: item.unitCost === null ? null : new Prisma.Decimal(item.unitCost),
          standardSalePrice: item.standardSalePrice === null ? null : new Prisma.Decimal(item.standardSalePrice),
          productStatus: item.productStatus,
          status: item.status,
          messagesJson: messagesJson(item.messages),
          rawJson: rawJson(item.raw),
        })),
      },
    },
  });

  await prisma.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      module: "catalog-inventory",
      action: "INVENTORY_IMPORT_PREVIEWED",
      entityType: "InventoryImportBatch",
      entityId: batch.id,
      metadataJson: rawJson(summary),
    },
  });

  return {
    batchId: batch.id,
    status: INVENTORY_IMPORT_BATCH_STATUS.PREVIEWED,
    items,
    summary,
    previewCsv,
    // Parte B.2 — la lista con antes/después que el preview debe mostrar
    // antes de que se marque la casilla "Actualizar también los precios
    // de venta". Vacía siempre que importType no sea CATALOG_WITH_INITIAL_STOCK.
    priceChanges,
  };
}

function assertPositiveQuantity(value: number | null, line: { id: string; rowNumber: number }) {
  if (value === null || !Number.isFinite(value) || value < 0) throw new ImportLineExecutionError("Cantidad invalida.", line.id, line.rowNumber);
}

function assertNonNegative(value: number | null, label: string, line: { id: string; rowNumber: number }) {
  if (value !== null && (!Number.isFinite(value) || value < 0)) throw new ImportLineExecutionError(`${label} invalido.`, line.id, line.rowNumber);
}

async function upsertBranchSettingTx(tx: Prisma.TransactionClient, input: {
  branchId: string;
  productId: string;
  branchCost: number | null;
  branchPrice: number | null;
  actorUserId: string;
  batchId?: string;
}) {
  const existing = input.branchPrice !== null
    ? await tx.branchProductSetting.findUnique({
        where: { branchId_productId: { branchId: input.branchId, productId: input.productId } },
        select: { branchPrice: true },
      })
    : null;

  const data = {
    branchCost: input.branchCost === null ? undefined : new Prisma.Decimal(input.branchCost),
    branchPrice: input.branchPrice === null ? undefined : new Prisma.Decimal(input.branchPrice),
  };
  const setting = await tx.branchProductSetting.upsert({
    where: { branchId_productId: { branchId: input.branchId, productId: input.productId } },
    create: { branchId: input.branchId, productId: input.productId, ...data },
    update: data,
  });
  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: input.branchId,
      module: "catalog-inventory",
      action: "BRANCH_PRODUCT_SETTING_UPSERT",
      entityType: "BranchProductSetting",
      entityId: setting.id,
      metadataJson: { productId: input.productId, branchCost: input.branchCost, branchPrice: input.branchPrice },
    },
  });

  // Parte B.1 — "ninguna escritura de precio queda sin rastro". Este
  // helper escribe branchPrice DIRECTO (no pasa por setBranchPriceTx —
  // el import Excel no pide el motivo de excepción que ese helper exige),
  // así que audita acá mismo.
  const previousBranchPrice = existing?.branchPrice === undefined || existing?.branchPrice === null ? null : Number(existing.branchPrice);
  if (input.branchPrice !== null && previousBranchPrice !== input.branchPrice) {
    const product = await tx.product.findUnique({ where: { id: input.productId }, select: { sku: true } });
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: input.branchId,
        module: "catalog-inventory",
        action: "PRODUCT_PRICE_CHANGED",
        entityType: "Product",
        entityId: input.productId,
        metadataJson: {
          productId: input.productId,
          sku: product?.sku ?? null,
          branchId: input.branchId,
          previousPrice: previousBranchPrice,
          newPrice: input.branchPrice,
          field: "branchPrice",
          origin: "importacion_excel",
          batchId: input.batchId ?? null,
        },
      },
    });
  }
}

async function productForLineTx(tx: Prisma.TransactionClient, line: {
  id: string;
  rowNumber: number;
  sku: string;
  name: string;
  categoryCode: string | null;
  unit: string | null;
  standardSalePrice: Prisma.Decimal | null;
}, batch: {
  createMissingProducts: boolean;
  defaultCategoryId: string | null;
  defaultUnit: string | null;
  defaultStandardSalePrice: Prisma.Decimal | null;
}, actorUserId: string, result: ImportResult, categoryMaps?: {
  byCode: Map<string, { id: string; code: string; name: string; isActive: boolean }>;
  byName: Map<string, { id: string; code: string; name: string; isActive: boolean }>;
}) {
  const sku = normalizeManualSku(line.sku);

  // Primary lookup: by SKU
  let product = sku ? await tx.product.findUnique({ where: { sku }, select: { id: true, sku: true } }) : null;

  // Fallback: if no SKU, search by name to avoid creating duplicates
  if (!product && !sku && line.name?.trim()) {
    const byName = await tx.product.findFirst({
      where: { name: { equals: line.name.trim(), mode: "insensitive" } },
      select: { id: true, sku: true },
    });
    if (byName) return byName;
  }

  if (product) return product;

  if (!batch.createMissingProducts) {
    throw new ImportLineExecutionError("Producto no existe y createMissingProducts esta deshabilitado.", line.id, line.rowNumber);
  }

  // Resolve category: per-row categoryCode takes priority over the batch default
  let resolvedCategoryId: string | null = null;
  if (line.categoryCode && categoryMaps) {
    const found = categoryMaps.byCode.get(line.categoryCode.toUpperCase()) ?? categoryMaps.byName.get(line.categoryCode.toUpperCase());
    if (found?.isActive) resolvedCategoryId = found.id;
  }
  if (!resolvedCategoryId) resolvedCategoryId = batch.defaultCategoryId;

  if (!resolvedCategoryId) {
    throw new ImportLineExecutionError(
      "Categoria requerida para crear producto. Incluye columna 'categoria' en el archivo o selecciona una categoria por defecto.",
      line.id,
      line.rowNumber,
    );
  }

  const category = await tx.category.findUnique({ where: { id: resolvedCategoryId }, select: { id: true, isActive: true } });
  if (!category?.isActive) throw new ImportLineExecutionError("Categoria invalida o inactiva.", line.id, line.rowNumber);

  // Auto-generate SKU from name when SKU column is absent
  const finalSku = sku || await generateSkuForProduct(tx, { productName: line.name.trim(), categoryName: null, sku: null });

  const created = await tx.product.create({
    data: {
      sku: finalSku,
      name: line.name.trim(),
      categoryId: resolvedCategoryId,
      unit: line.unit?.trim() || batch.defaultUnit || "UN",
      allowsFraction: false,
      isTimber: false,
      standardSalePrice: line.standardSalePrice ?? batch.defaultStandardSalePrice ?? new Prisma.Decimal(1),
      description: "Creado por importacion de catalogo e inventario",
    },
    select: { id: true, sku: true },
  });
  await tx.auditLog.create({
    data: {
      actorUserId,
      module: "catalog",
      action: "PRODUCT_CREATE",
      entityType: "Product",
      entityId: created.id,
      metadataJson: { source: "IMPORT_BATCH", sku: finalSku },
    },
  });
  result.createdProducts += 1;
  return created;
}

type ImportResult = {
  executedLines: number;
  skippedLines: number;
  failedLines: number;
  createdProducts: number;
  updatedProducts: number;
  inventoryMovements: number;
  priceUpdates: number;
  costUpdates: number;
};

const IMPORT_CHUNK_SIZE = 50;
const BULK_CHUNK_SIZE = 200;
const IMPORT_TX_TIMEOUT = 30_000;
const BULK_TX_TIMEOUT = 60_000;
const IMPORT_TX_MAX_WAIT = 10_000;

/**
 * Phase 1 helper: Lock batch and load lines for execution.
 */
async function lockAndLoadBatch(batchId: string, actorUserId: string) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`
      SELECT id
      FROM "InventoryImportBatch"
      WHERE id = ${batchId}
      FOR UPDATE
    `;

    const b = await tx.inventoryImportBatch.findUnique({
      where: { id: batchId },
      include: { lines: { where: { status: INVENTORY_IMPORT_LINE_STATUS.READY }, orderBy: { rowNumber: "asc" } } },
    });
    if (!b) throw new Error("NOT_FOUND: preview de importacion no encontrado");
    if (b.status === INVENTORY_IMPORT_BATCH_STATUS.EXECUTED) throw new Error("VALIDATION_ERROR: este batch ya fue ejecutado");
    if (b.status === INVENTORY_IMPORT_BATCH_STATUS.EXECUTING) throw new Error("VALIDATION_ERROR: este batch ya esta en ejecucion");
    if (b.status !== INVENTORY_IMPORT_BATCH_STATUS.PREVIEWED) throw new Error("VALIDATION_ERROR: solo se pueden ejecutar batches PREVIEWED");
    if (b.lines.length === 0) throw new Error("VALIDATION_ERROR: no hay lineas READY para ejecutar");

    await tx.inventoryImportBatch.update({
      where: { id: b.id },
      data: { status: INVENTORY_IMPORT_BATCH_STATUS.EXECUTING, executedByUserId: actorUserId },
    });

    return { batch: b, lines: b.lines };
  }, { timeout: IMPORT_TX_TIMEOUT, maxWait: IMPORT_TX_MAX_WAIT });
}

/**
 * ═══════════════════════════════════════════════════════════════
 * FAST PATH: Bulk execution for CATALOG_ONLY imports.
 *
 * Uses createMany + updateMany instead of individual operations.
 * Reduces ~5 ops/line to ~3 bulk ops per chunk of 200 lines.
 * For 1,087 products: 6 chunks × ~4 ops = ~24 DB operations total.
 * ═══════════════════════════════════════════════════════════════
 */
async function executeBulkCatalogOnly(
  batch: Awaited<ReturnType<typeof lockAndLoadBatch>>["batch"],
  lines: Awaited<ReturnType<typeof lockAndLoadBatch>>["lines"],
  actorUserId: string,
): Promise<ImportResult> {
  const now = new Date();
  const result: ImportResult = {
    executedLines: 0, skippedLines: 0, failedLines: 0,
    createdProducts: 0, updatedProducts: 0,
    inventoryMovements: 0, priceUpdates: 0, costUpdates: 0,
  };

  // Pre-load categories and existing SKUs in one shot
  const [categories, existingProducts] = await Promise.all([
    prisma.category.findMany({ select: { id: true, code: true, name: true, isActive: true } }),
    prisma.product.findMany({
      where: { sku: { in: lines.map((l) => normalizeManualSku(l.sku)) } },
      select: { id: true, sku: true },
    }),
  ]);
  const categoryByCode = new Map(categories.map((c) => [c.code.toUpperCase(), c]));
  const categoryByName = new Map(categories.map((c) => [c.name.toUpperCase(), c]));
  const existingSkuMap = new Map(existingProducts.map((p) => [p.sku.toUpperCase(), p]));

  const defaultCategoryId = batch.defaultCategoryId;
  const defaultUnit = (batch as { defaultUnit?: string | null }).defaultUnit || "UN";
  const defaultPrice = batch.defaultStandardSalePrice ?? new Prisma.Decimal(1);

  // Resolve category for each line
  function resolveCategory(categoryCode: string | null) {
    if (!categoryCode) return defaultCategoryId;
    const found = categoryByCode.get(categoryCode.toUpperCase()) ?? categoryByName.get(categoryCode.toUpperCase());
    return found?.isActive ? found.id : defaultCategoryId;
  }

  // Separate lines into NEW products and EXISTING products
  const newLines: typeof lines = [];
  const updateLines: Array<{ line: typeof lines[0]; productId: string }> = [];

  for (const line of lines) {
    const sku = normalizeManualSku(line.sku);
    const existing = existingSkuMap.get(sku.toUpperCase());
    if (existing) {
      updateLines.push({ line, productId: existing.id });
    } else {
      newLines.push(line);
    }
  }

  // ── Step 1: Bulk-create NEW products in chunks ──
  const createdSkuToId = new Map<string, string>();

  for (let i = 0; i < newLines.length; i += BULK_CHUNK_SIZE) {
    const chunk = newLines.slice(i, i + BULK_CHUNK_SIZE);

    // createMany doesn't return IDs, so we use a raw approach:
    // Create products one batch at a time with a single transaction
    await prisma.$transaction(async (tx) => {
      for (const line of chunk) {
        const sku = normalizeManualSku(line.sku);
        const catId = resolveCategory(line.categoryCode);
        const price = line.standardSalePrice ?? defaultPrice;

        const created = await tx.product.create({
          data: {
            sku,
            name: line.name.trim(),
            categoryId: catId ?? "",
            unit: line.unit?.trim() || defaultUnit,
            allowsFraction: false,
            isTimber: false,
            standardSalePrice: price,
            description: "Creado por importacion de catalogo",
          },
          select: { id: true, sku: true },
        });
        createdSkuToId.set(created.sku.toUpperCase(), created.id);
        result.createdProducts += 1;
      }
    }, { timeout: BULK_TX_TIMEOUT, maxWait: IMPORT_TX_MAX_WAIT });
  }

  // ── Step 2: Bulk-update EXISTING products in chunks ──
  for (let i = 0; i < updateLines.length; i += BULK_CHUNK_SIZE) {
    const chunk = updateLines.slice(i, i + BULK_CHUNK_SIZE);

    await prisma.$transaction(async (tx) => {
      for (const { line, productId } of chunk) {
        const catId = resolveCategory(line.categoryCode);
        const price = line.standardSalePrice === null ? undefined : line.standardSalePrice;

        await tx.product.update({
          where: { id: productId },
          data: {
            name: line.name.trim() || undefined,
            unit: line.unit?.trim() || undefined,
            categoryId: catId ?? undefined,
            standardSalePrice: price === undefined ? undefined : price,
          },
        });
        result.updatedProducts += 1;
        if (price !== undefined) result.priceUpdates += 1;
      }
    }, { timeout: BULK_TX_TIMEOUT, maxWait: IMPORT_TX_MAX_WAIT });
  }

  // ── Step 3: Bulk-update import lines as EXECUTED in chunks ──
  // Map lines to their product IDs for updatedProductId
  const lineProductMap = new Map<string, string>();
  for (const line of lines) {
    const sku = normalizeManualSku(line.sku);
    const existing = existingSkuMap.get(sku.toUpperCase());
    const created = createdSkuToId.get(sku.toUpperCase());
    lineProductMap.set(line.id, existing?.id ?? created ?? "");
  }

  for (let i = 0; i < lines.length; i += BULK_CHUNK_SIZE) {
    const chunkLines = lines.slice(i, i + BULK_CHUNK_SIZE);

    await prisma.$transaction(async (tx) => {
      // Individual updates needed because updatedProductId is per-line
      for (const line of chunkLines) {
        await tx.inventoryImportLine.update({
          where: { id: line.id },
          data: {
            status: INVENTORY_IMPORT_LINE_STATUS.EXECUTED,
            executionStatus: INVENTORY_IMPORT_LINE_STATUS.EXECUTED,
            updatedProductId: lineProductMap.get(line.id) || null,
            executedAt: now,
          },
        });
      }
    }, { timeout: BULK_TX_TIMEOUT, maxWait: IMPORT_TX_MAX_WAIT });
  }

  result.executedLines = lines.length;

  // ── Step 4: Single batch audit log (not per-line) ──
  await prisma.auditLog.create({
    data: {
      actorUserId,
      module: "catalog-inventory",
      action: "INVENTORY_IMPORT_BULK_CATALOG",
      entityType: "InventoryImportBatch",
      entityId: batch.id,
      metadataJson: rawJson({
        source: "BULK_CATALOG_ONLY",
        totalLines: lines.length,
        createdProducts: result.createdProducts,
        updatedProducts: result.updatedProducts,
      }),
    },
  });

  return result;
}

export async function executeUnifiedCatalogInventoryImport(input: ExecuteInput) {
  const now = new Date();
  // Objeto (no let): se escribe dentro del callback de $transaction y TS no estrecharía un let.
  const progress: { line: { rowNumber: number; targetBranchCode: string | null } | null; committedLines: number } = { line: null, committedLines: 0 };
  const result: ImportResult = {
    executedLines: 0,
    skippedLines: 0,
    failedLines: 0,
    createdProducts: 0,
    updatedProducts: 0,
    inventoryMovements: 0,
    priceUpdates: 0,
    costUpdates: 0,
  };

  try {
    // Phase 1: Lock batch and load lines
    const { batch, lines } = await lockAndLoadBatch(input.batchId, input.actorUserId);

    const importType = normalizeImportType(batch.importType as UnifiedImportType, batch.destinationMode as DestinationMode);

    // ── FAST PATH: Bulk execution for CATALOG_ONLY ──
    if (importType === "CATALOG_ONLY") {
      const bulkResult = await executeBulkCatalogOnly(batch, lines, input.actorUserId);
      Object.assign(result, bulkResult);

      // Phase 3: Finalize batch
      const finalSummary = { ...result, status: INVENTORY_IMPORT_BATCH_STATUS.EXECUTED };
      const executed = await prisma.inventoryImportBatch.update({
        where: { id: batch.id },
        data: {
          status: INVENTORY_IMPORT_BATCH_STATUS.EXECUTED,
          executedByUserId: input.actorUserId,
          executedAt: now,
          summaryJson: rawJson(finalSummary),
          resultJson: rawJson(finalSummary),
        },
      });
      await prisma.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          module: "catalog-inventory",
          action: "INVENTORY_IMPORT_EXECUTED",
          entityType: "InventoryImportBatch",
          entityId: batch.id,
          metadataJson: rawJson(finalSummary),
        },
      });

      return { ...result, batchId: executed.id, status: executed.status, errorCsv: "" };
    }

    // ── STANDARD PATH: Line-by-line execution for inventory/prices ──
    // Pre-load shared data once (outside transactions)
    const categories = await prisma.category.findMany({ select: { id: true, code: true, name: true, isActive: true } });
    const categoryByCode = new Map(categories.map((category) => [category.code.toUpperCase(), category]));
    const categoryByNameExec = new Map(categories.map((category) => [category.name.toUpperCase(), category]));
    // prompt-wac-desactivar.md/docs/WAC-DESACTIVADO.md — leído una vez para
    // todo el lote (no por línea/chunk).
    const wacEnabled = await isWacDrivesCostChainEnabled();

    // Phase 2: Process lines in chunks
    const chunks: typeof lines[] = [];
    for (let i = 0; i < lines.length; i += IMPORT_CHUNK_SIZE) {
      chunks.push(lines.slice(i, i + IMPORT_CHUNK_SIZE));
    }

    for (const chunk of chunks) {
      await prisma.$transaction(async (tx) => {
        for (const line of chunk) {
          progress.line = line;
          const quantity = line.quantity === null ? null : Number(line.quantity);
          const unitCost = line.unitCost === null ? null : Number(line.unitCost);
          const standardSalePrice = line.standardSalePrice === null ? null : Number(line.standardSalePrice);
          if (changesInventory(importType)) assertPositiveQuantity(quantity, line);
          assertNonNegative(unitCost, "Costo", line);
          assertNonNegative(standardSalePrice, "Precio", line);

          const lineSku = normalizeManualSku(line.sku);
          const existingProduct = lineSku ? await tx.product.findUnique({ where: { sku: lineSku }, select: { id: true, sku: true, standardSalePrice: true } }) : null;
          let product: { id: string; sku: string } | null = existingProduct;
          if (!product && batch.createMissingProducts) {
            product = await productForLineTx(tx, line, batch, input.actorUserId, result, {
              byCode: categoryByCode,
              byName: categoryByNameExec,
            });
          }
          if (!product) throw new ImportLineExecutionError("Producto no encontrado.", line.id, line.rowNumber);

          // Auditoría 2026-07-22 (ALTO Catálogo): bloqueo de precio bajo costo,
          // ausente hasta ahora en la importación Excel. Ambos caminos de abajo
          // solo tocan standardSalePrice (no costo en la misma fila), así que se
          // compara contra el globalCost YA guardado del producto.
          if (standardSalePrice !== null && ((importType === "CATALOG_WITH_INITIAL_STOCK") || ((importType === "GLOBAL_PRICES_COSTS" || importType === "BRANCH_PRICES_COSTS") && !line.targetBranchId))) {
            const productCost = await tx.product.findUnique({ where: { id: product.id }, select: { globalCost: true } });
            try {
              assertPriceNotBelowCost({
                price: standardSalePrice,
                cost: productCost?.globalCost === null || productCost?.globalCost === undefined ? null : Number(productCost.globalCost),
              });
            } catch {
              throw new ImportLineExecutionError("Precio menor al costo.", line.id, line.rowNumber);
            }
          }

          if (importType === "CATALOG_WITH_INITIAL_STOCK") {
            const category = line.categoryCode ? (categoryByCode.get(line.categoryCode.toUpperCase()) ?? categoryByNameExec.get(line.categoryCode.toUpperCase())) : null;
            // Parte B.2 — "una planilla de inventario no debería reescribir
            // precios de venta salvo que alguien lo pida explícitamente".
            // Esta es la escritura de precio que ocurre como EFECTO
            // COLATERAL de cargar existencias (no un import dedicado de
            // precios) — se aplica solo si la casilla del batch está
            // encendida. Un producto NUEVO (existingProduct=null) siempre
            // toma el precio de la fila — ahí no hay "sobreescribir", es su
            // precio inicial.
            const applyPrice = standardSalePrice !== null && (!existingProduct || batch.updateSalePrices);
            await tx.product.update({
              where: { id: product.id },
              data: {
                name: line.name.trim() || undefined,
                unit: line.unit?.trim() || undefined,
                categoryId: category?.isActive ? category.id : undefined,
                standardSalePrice: applyPrice ? new Prisma.Decimal(standardSalePrice!) : undefined,
              },
            });
            await tx.auditLog.create({
              data: {
                actorUserId: input.actorUserId,
                module: "catalog",
                action: "PRODUCT_UPDATE",
                entityType: "Product",
                entityId: product.id,
                metadataJson: { source: "IMPORT_BATCH", batchId: batch.id, rowNumber: line.rowNumber },
              },
            });
            result.updatedProducts += 1;
            if (applyPrice) {
              result.priceUpdates += 1;
              // Parte B.1 — "ninguna escritura de precio queda sin rastro".
              const previousPrice = existingProduct ? Number(existingProduct.standardSalePrice) : null;
              if (previousPrice !== standardSalePrice) {
                await tx.auditLog.create({
                  data: {
                    actorUserId: input.actorUserId,
                    module: "catalog",
                    action: "PRODUCT_PRICE_CHANGED",
                    entityType: "Product",
                    entityId: product.id,
                    metadataJson: {
                      productId: product.id,
                      sku: product.sku,
                      previousPrice,
                      newPrice: standardSalePrice,
                      field: "standardSalePrice",
                      origin: "importacion_excel",
                      batchId: batch.id,
                      rowNumber: line.rowNumber,
                    },
                  },
                });
              }
            }
          }

          if ((importType === "GLOBAL_PRICES_COSTS" || importType === "BRANCH_PRICES_COSTS") && standardSalePrice !== null && !line.targetBranchId) {
            await tx.product.update({ where: { id: product.id }, data: { standardSalePrice: new Prisma.Decimal(standardSalePrice) } });
            await tx.auditLog.create({
              data: {
                actorUserId: input.actorUserId,
                module: "catalog",
                action: "PRODUCT_UPDATE",
                entityType: "Product",
                entityId: product.id,
                metadataJson: { source: "IMPORT_BATCH", batchId: batch.id, standardSalePrice },
              },
            });
            result.priceUpdates += 1;
            // Parte B.1 — este SÍ es un import dedicado de precio (su
            // función es cambiarlo), pero igual queda rastro de quién y
            // desde dónde, como cualquier otra escritura.
            const previousPrice = existingProduct ? Number(existingProduct.standardSalePrice) : null;
            if (previousPrice !== standardSalePrice) {
              await tx.auditLog.create({
                data: {
                  actorUserId: input.actorUserId,
                  module: "catalog",
                  action: "PRODUCT_PRICE_CHANGED",
                  entityType: "Product",
                  entityId: product.id,
                  metadataJson: {
                    productId: product.id,
                    sku: product.sku,
                    previousPrice,
                    newPrice: standardSalePrice,
                    field: "standardSalePrice",
                    origin: "importacion_excel",
                    batchId: batch.id,
                    rowNumber: line.rowNumber,
                  },
                },
              });
            }
          }

          if ((importType === "BRANCH_PRICES_COSTS" || importType === "GLOBAL_PRICES_COSTS") && line.targetBranchId && (unitCost !== null || standardSalePrice !== null)) {
            // "el ultimo costo que se meta es el que gana en las
            // fusiones... con las derivadas y la factorización equivalente
            // al producto se ajuste" (mismo cambio que updateProduct,
            // catalog/service.ts) — el costo de un miembro DERIVADO de una
            // fusión sigue viviendo SOLO en el canónico
            // (prompt-costos-precios-fusion.md §2.1, sigue prohibido
            // pisarlo en silencio), pero una fila de Excel para ese
            // derivado YA NO se rechaza: se redirige, convertida por el
            // factor de la fusión, al branchCost del canónico en la MISMA
            // sucursal. El precio sigue siendo del producto de la fila (es
            // un override legítimo, §2.2) — nunca se redirige.
            let costTargetProductId = product.id;
            let costForTarget = unitCost;
            if (unitCost !== null) {
              const conversion = await getProductStockConversion(tx, product.id);
              try {
                const resolved = resolveGlobalCostWriteTarget({ requestedProductId: product.id, enteredCost: unitCost, conversion });
                costTargetProductId = resolved.targetProductId;
                costForTarget = resolved.costForTarget;
              } catch {
                throw new ImportLineExecutionError("El factor de conversión de esta presentación no es válido.", line.id, line.rowNumber);
              }

              // docs/AUDITORIA-MOTOR-PRECIOS-COSTOS.md, hallazgo #4 — mismo
              // guard que updateProduct (catalog/service.ts), acá era el
              // tercer camino sin cubrir: un producto que a veces se compra
              // suelto y a veces en bulto puede llegar en una fila de Excel
              // con el costo del BULTO tecleado en la columna de costo por
              // unidad de una fila que apunta al CANÓNICO — corrompe el
              // costo derivado de todo el grupo igual que si se hubiera
              // tecleado en la pantalla. Solo aplica al canónico directo —
              // igual que en updateProduct, redirigir desde un derivado no
              // tiene esa ambigüedad: se sabe con certeza qué presentación
              // se tecleó, la conversión es exacta por el factor ya
              // validado. Sin columna de "reintentar con costo alto" en el
              // Excel (prioridad baja del hallazgo): si el costo del bulto
              // es de verdad correcto, se corrige y se reimporta la fila, o
              // se carga desde Precios y costos (que sí tiene el reintento).
              if (wacEnabled && conversion?.isCanonical) {
                const siblings = await tx.productStockGroupMember.findMany({
                  where: { stockGroupId: conversion.stockGroupId, isActive: true, isCanonical: false },
                  select: { conversionFactor: true },
                });
                const packageFactor = maxPackageFactorForSanityCheck(siblings.map((s) => s.conversionFactor));
                if (packageFactor) {
                  const wacAgg = await tx.inventoryBalance.aggregate({
                    where: { productId: product.id },
                    _max: { weightedAverageCost: true },
                  });
                  const referenceWac = wacAgg._max.weightedAverageCost;
                  if (referenceWac) {
                    try {
                      detectPackageCostAsUnitCost({
                        inbound: true,
                        baseMovementUnitCost: new Prisma.Decimal(unitCost),
                        existingWac: referenceWac,
                        packageFactor,
                        allowHighUnitCost: false,
                      });
                    } catch (err) {
                      const message = err instanceof Error ? err.message : "El costo parece ser el del paquete completo, no el de una sola unidad.";
                      throw new ImportLineExecutionError(message, line.id, line.rowNumber);
                    }
                  }
                }
              }
            }
            const pricing = await getEffectiveProductPricing(tx, { branchId: line.targetBranchId, productId: product.id });
            const nextPrice = standardSalePrice ?? (pricing.branchPrice === null ? null : Number(pricing.branchPrice));
            // La comparación precio-vs-costo se queda en la unidad TAL
            // CUAL se tecleó (unitCost, sin convertir) — comparar un precio
            // por quintal contra un costo por varilla sería mezclar
            // unidades, no lo que este guard quiere atrapar.
            const nextCost = unitCost ?? (pricing.effectiveCost === null ? null : Number(pricing.effectiveCost));
            try {
              assertPriceNotBelowCost({ price: nextPrice, cost: nextCost });
            } catch {
              throw new ImportLineExecutionError("Precio menor al costo.", line.id, line.rowNumber);
            }
            if (costTargetProductId === product.id) {
              // Sin redirección — un solo upsert, comportamiento de
              // siempre: costo y precio del mismo producto, misma fila.
              await upsertBranchSettingTx(tx, {
                branchId: line.targetBranchId,
                productId: product.id,
                branchCost: unitCost,
                branchPrice: standardSalePrice,
                actorUserId: input.actorUserId,
                batchId: batch.id,
              });
            } else {
              // Redirigido — el precio (si vino) queda en el producto de
              // la fila (§2.2, override legítimo); el costo (siempre
              // presente acá, es lo que disparó la redirección) va al
              // canónico, ya convertido por el factor — dos filas
              // distintas de BranchProductSetting, cada una con lo suyo.
              if (standardSalePrice !== null) {
                await upsertBranchSettingTx(tx, {
                  branchId: line.targetBranchId,
                  productId: product.id,
                  branchCost: null,
                  branchPrice: standardSalePrice,
                  actorUserId: input.actorUserId,
                  batchId: batch.id,
                });
              }
              await upsertBranchSettingTx(tx, {
                branchId: line.targetBranchId,
                productId: costTargetProductId,
                branchCost: costForTarget,
                branchPrice: null,
                actorUserId: input.actorUserId,
              });
            }
            if (unitCost !== null) result.costUpdates += 1;
            if (standardSalePrice !== null) result.priceUpdates += 1;
          }

          // Cantidad 0 en un tipo que suma = nada que mover (el producto igual se crea/actualiza).
          if (changesInventory(importType) && !(addsInventory(importType) && quantity === 0)) {
            if (!line.targetBranchId) throw new ImportLineExecutionError("Sucursal requerida para movimiento de inventario.", line.id, line.rowNumber);
            if (quantity === null) throw new ImportLineExecutionError("Cantidad requerida para inventario.", line.id, line.rowNumber);

            let movementQuantity = quantity;
            let movementType: InventoryMovementType = InventoryMovementType.ADJUSTMENT_IN;
            if (importType === "INVENTORY_SET_STOCK" || importType === "PHYSICAL_COUNT_ADJUSTMENT") {
              // Un miembro de fusión (quintal) no tiene saldo propio: el stock vive en
              // el canónico (varilla) en unidad base. Leerlo ahí y comparar en la
              // unidad de la fila; antes "current" era siempre 0 y "fijar 10" SUMABA 10.
              const conversion = await getProductStockConversion(tx, product.id);
              const balance = await tx.inventoryBalance.findUnique({
                where: { branchId_productId: { branchId: line.targetBranchId, productId: conversion?.canonicalProductId ?? product.id } },
              });
              const factor = conversion ? Number(conversion.conversionFactor) : 1;
              const current = Number(balance?.quantityOnHand ?? 0) / (factor > 0 ? factor : 1);
              const delta = quantity - current;
              if (delta === 0) {
                await tx.inventoryImportLine.update({
                  where: { id: line.id },
                  data: { status: INVENTORY_IMPORT_LINE_STATUS.SKIPPED, executionStatus: INVENTORY_IMPORT_LINE_STATUS.SKIPPED, executionMessage: "Stock sin cambios.", executedAt: now, updatedProductId: product.id },
                });
                result.skippedLines += 1;
                continue;
              }
              movementType = delta > 0 ? InventoryMovementType.ADJUSTMENT_IN : InventoryMovementType.ADJUSTMENT_OUT;
              movementQuantity = Math.abs(delta);
            }

            // Fijar stock / conteo sin costo escrito: solo corrige cantidad (no toca el WAC, nunca pide costo).
            const quantityOnly = !addsInventory(importType) && !(unitCost !== null && unitCost > 0);
            const movementResult = await createInventoryMovementTx(tx, {
              actorUserId: input.actorUserId,
              branchId: line.targetBranchId,
              productId: product.id,
              movementType,
              quantity: movementQuantity,
              keepWac: quantityOnly,
              unitCost: movementType === InventoryMovementType.ADJUSTMENT_IN && !(unitCost !== null && unitCost > 0)
                ? await (async () => {
                  const resolved = await resolveInboundUnitCost(tx, { productId: product.id, branchId: line.targetBranchId!, enteredCost: null });
                  if (resolved.cost) return Number(resolved.cost);
                  if (quantityOnly) return 0;
                  throw new ImportLineExecutionError('Sin costo: agrega la columna "costo".', line.id, line.rowNumber);
                })()
                : unitCost ?? 0,
              referenceType: "IMPORT_BATCH",
              referenceId: batch.id,
              notes: `Importacion Catalogo e Inventario batch ${batch.id} fila ${line.rowNumber}`,
            });
            await tx.auditLog.create({
              data: {
                actorUserId: input.actorUserId,
                branchId: line.targetBranchId,
                module: "catalog-inventory",
                action: "INVENTORY_IMPORT_LINE_EXECUTED",
                entityType: "InventoryImportLine",
                entityId: line.id,
                metadataJson: {
                  batchId: batch.id,
                  movementId: movementResult.movement.id,
                  balanceAfter: movementResult.balance.quantityOnHand.toString(),
                },
              },
            });
            result.inventoryMovements += 1;
          }

          await tx.inventoryImportLine.update({
            where: { id: line.id },
            data: {
              status: INVENTORY_IMPORT_LINE_STATUS.EXECUTED,
              executionStatus: INVENTORY_IMPORT_LINE_STATUS.EXECUTED,
              updatedProductId: product.id,
              executedAt: now,
            },
          });
          result.executedLines += 1;
        }
      }, { timeout: IMPORT_TX_TIMEOUT, maxWait: IMPORT_TX_MAX_WAIT });
      progress.committedLines = result.executedLines + result.skippedLines;
      progress.line = null; // un error al cerrar el lote no es culpa de ninguna fila
    }

    // Phase 3: Finalize batch
    const finalSummary = { ...result, status: INVENTORY_IMPORT_BATCH_STATUS.EXECUTED };
    const executed = await prisma.inventoryImportBatch.update({
      where: { id: batch.id },
      data: {
        status: INVENTORY_IMPORT_BATCH_STATUS.EXECUTED,
        executedByUserId: input.actorUserId,
        executedAt: now,
        summaryJson: rawJson(finalSummary),
        resultJson: rawJson(finalSummary),
      },
    });
    await prisma.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        module: "catalog-inventory",
        action: "INVENTORY_IMPORT_EXECUTED",
        entityType: "InventoryImportBatch",
        entityId: batch.id,
        metadataJson: rawJson(finalSummary),
      },
    });

    return { ...result, batchId: executed.id, status: executed.status, errorCsv: "" };
  } catch (error) {
    const failedLine = error instanceof ImportLineExecutionError ? error : null;
    result.failedLines = failedLine ? 1 : 0;
    await prisma.$transaction(async (tx) => {
      await tx.inventoryImportBatch.updateMany({
        where: { id: input.batchId, status: { in: [INVENTORY_IMPORT_BATCH_STATUS.EXECUTING, INVENTORY_IMPORT_BATCH_STATUS.PREVIEWED] } },
        data: {
          status: INVENTORY_IMPORT_BATCH_STATUS.FAILED,
          executedByUserId: input.actorUserId,
          executedAt: new Date(),
          resultJson: rawJson({ ...result, status: INVENTORY_IMPORT_BATCH_STATUS.FAILED, error: error instanceof Error ? error.message : String(error) }),
        },
      });
      if (failedLine) {
        await tx.inventoryImportLine.update({
          where: { id: failedLine.lineId },
          data: {
            status: INVENTORY_IMPORT_LINE_STATUS.FAILED,
            executionStatus: INVENTORY_IMPORT_LINE_STATUS.FAILED,
            executionMessage: failedLine.message,
            executedAt: new Date(),
          },
        });
      }
      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          module: "catalog-inventory",
          action: "INVENTORY_IMPORT_FAILED",
          entityType: "InventoryImportBatch",
          entityId: input.batchId,
          metadataJson: {
            error: error instanceof Error ? error.message : String(error),
            failedRowNumber: failedLine?.rowNumber ?? null,
          },
        },
      });
    });
    // Mensaje que el usuario pueda usar: fila, motivo en español y si quedó algo aplicado
    // (cada tanda de IMPORT_CHUNK_SIZE filas se confirma por separado).
    const rowNumber = failedLine?.rowNumber ?? progress.line?.rowNumber;
    if (rowNumber === undefined) throw error;
    const reason = failedLine ? failedLine.message : mapIntakeErrorToSpanish(error, progress.line?.targetBranchCode ?? "la sucursal").text;
    const applied = progress.committedLines > 0
      ? ` Ya se aplicaron ${progress.committedLines} filas antes del error: revisa Historial antes de volver a importar el mismo archivo.`
      : " No se aplicó ningún cambio.";
    throw new Error(`VALIDATION_ERROR: Fila ${rowNumber}: ${reason}${applied}`);
  }
}
