import { PurchaseOrderStatus, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { getPurchaseOrderPayable, receiptCostIncludesTax } from "@/modules/purchase-orders/payables";
import { createInventoryMovementTx } from "@/modules/inventory/service";
import { approveTransferTx, createTransfer } from "@/modules/transfers/service";
import { getEffectiveProductPricing } from "@/modules/catalog/effective-pricing";
import { resolvePolicyForProduct } from "@/modules/pricing/category-policy-service";
import {
  convertBaseQtyToSaleQty,
  convertBaseUnitCostToSaleUnitCost,
  convertSaleQtyToBaseQty,
  getSharedInventoryBalance,
  resolveInventoryProductForMovement,
} from "@/modules/inventory/unit-conversion";

/* ── Helpers ── */
function generateOrderNumber(): string {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `PO-${ts}-${rand}`;
}

const RECENT_MANUAL_ADD_STOCK_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * Fase 3 (prompt-entrada-inventario.md) — "si se recibe una orden de un
 * producto que tuvo un ADD_STOCK manual en las últimas 48h en esa sucursal,
 * avisar". Solo cuenta ADD_STOCK (o su alias legado ADJUSTMENT_IN) — un
 * conteo o una carga inicial reciente no es "la misma mercadería que llegó
 * dos veces", así que no entra. `inventoryProductIds` ya viene resuelto al
 * producto canónico (igual que el resto de receivePurchaseOrderTx).
 */
async function findRecentManualAddStockCodesTx(tx: Prisma.TransactionClient, branchId: string, inventoryProductIds: string[]): Promise<Map<string, string>> {
  if (inventoryProductIds.length === 0) return new Map();
  const recentMovements = await tx.inventoryMovement.findMany({
    where: {
      branchId,
      productId: { in: inventoryProductIds },
      referenceType: "MULTI_BRANCH_INTAKE",
      movementType: "ADJUSTMENT_IN",
      createdAt: { gte: new Date(Date.now() - RECENT_MANUAL_ADD_STOCK_WINDOW_MS) },
    },
    select: { productId: true, referenceId: true },
    orderBy: { createdAt: "desc" },
  });
  if (recentMovements.length === 0) return new Map();

  const intakeIds = [...new Set(recentMovements.map((m) => m.referenceId))];
  const addStockIntakes = await tx.multiBranchIntake.findMany({
    where: { id: { in: intakeIds }, kind: { in: ["ADD_STOCK", "ADJUSTMENT_IN"] } },
    select: { id: true, code: true },
  });
  const codeByIntakeId = new Map(addStockIntakes.map((i) => [i.id, i.code]));

  const codeByProductId = new Map<string, string>();
  for (const movement of recentMovements) {
    if (codeByProductId.has(movement.productId)) continue; // ya ordenado desc — la primera que aparece es la más reciente.
    const code = codeByIntakeId.get(movement.referenceId);
    if (code) codeByProductId.set(movement.productId, code);
  }
  return codeByProductId;
}

type PurchaseTaxTreatment = "INCLUDE_IN_COST" | "SEPARATE_CREDIT";

type ReceivePurchaseOrderInput = {
  branchId?: string;
  receivedAt?: string;
  items?: {
    productId: string;
    purchaseOrderLineId?: string;
    quantityReceived: number;
    unitCost?: number;
    allocatedFreightPerUnit?: number;
    allocatedOtherChargesPerUnit?: number;
    notes?: string;
  }[];
  freightAmount?: number;
  otherChargesAmount?: number;
  updateGlobalCost?: boolean;
  updateBranchCost?: boolean;
  createPriceReviewAlerts?: boolean;
  allowOverReceive?: boolean;
  notes?: string;
  /** Días de crédito decididos al recibir (0 = contado). Solo cuenta en la primera recepción. */
  paymentTermDays?: number | null;
  /** Sucursal donde entró físicamente la mercadería. Si no es la del pedido, el stock entra ahí y queda un envío APROBADO hacia la del pedido (se manda cuando salga el camión). */
  receivedAtBranchId?: string;
};
type ReceivePurchaseOrderItem = NonNullable<ReceivePurchaseOrderInput["items"]>[number];

function money(value: number) {
  return Math.round(value * 10000) / 10000;
}

function nonNegative(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function positive(value: unknown, fallback = 0) {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function marginPercent(price: number | null, cost: number | null) {
  if (price === null || cost === null || price <= 0) return null;
  return ((price - cost) / price) * 100;
}

function normalizeTaxTreatment(value: unknown): PurchaseTaxTreatment {
  return value === "SEPARATE_CREDIT" ? "SEPARATE_CREDIT" : "INCLUDE_IN_COST";
}

type SupplierSnapshot = {
  id: string;
  name: string;
  commercialName: string | null;
  ruc: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  contactName: string | null;
  contactPhone: string | null;
  bankName: string | null;
  bankAccountNumber: string | null;
  accountHolder: string | null;
  paymentTerms: string | null;
  supplierCode: string | null;
  /// Cuentas por pagar (prompt-cxp.md) — el que manda para paymentTermDaysSnapshot.
  paymentTermDays: number | null;
};

async function supplierSnapshot(tx: Prisma.TransactionClient, supplierId?: string | null): Promise<SupplierSnapshot | null> {
  if (!supplierId) return null;
  const supplier = await tx.supplier.findUnique({
    where: { id: supplierId },
    select: {
      id: true,
      name: true,
      commercialName: true,
      ruc: true,
      phone: true,
      email: true,
      address: true,
      contactName: true,
      contactPhone: true,
      bankName: true,
      bankAccountNumber: true,
      accountHolder: true,
      paymentTerms: true,
      supplierCode: true,
      paymentTermDays: true,
      isActive: true,
    },
  });
  if (!supplier) throw new Error("INVALID_INPUT: Proveedor no encontrado");
  if (!supplier.isActive) throw new Error("INVALID_INPUT: Proveedor inactivo");
  const { isActive: _isActive, ...snapshot } = supplier;
  return snapshot;
}

export async function updateGlobalProductCostForReceiptTx(
  tx: Prisma.TransactionClient,
  input: {
    actorUserId: string;
    branchId: string;
    productId: string;
    purchaseOrderId: string;
    purchaseOrderLineId: string;
    receivedQuantity: Prisma.Decimal;
    receivedUnitCost: Prisma.Decimal;
  },
) {
  const resolution = await resolveInventoryProductForMovement(tx, input.productId);
  const receivedBaseQty = resolution.conversion
    ? convertSaleQtyToBaseQty({ quantity: input.receivedQuantity, conversionFactor: resolution.conversion.conversionFactor })
    : input.receivedQuantity;
  const receivedBaseUnitCost = resolution.conversion
    ? input.receivedUnitCost.div(resolution.conversion.conversionFactor)
    : input.receivedUnitCost;

  const product = await tx.product.findUniqueOrThrow({
    where: { id: resolution.inventoryProductId },
    select: { id: true, globalCost: true, averageCost: true, lastPurchaseCost: true },
  });
  const stock = await tx.inventoryBalance.aggregate({
    where: { productId: resolution.inventoryProductId },
    _sum: { quantityOnHand: true },
  });
  const currentQty = new Prisma.Decimal(stock._sum.quantityOnHand ?? 0);
  const previousQty = Prisma.Decimal.max(new Prisma.Decimal(0), currentQty.sub(receivedBaseQty));
  const previousAverageCost = product.averageCost ?? product.globalCost ?? product.lastPurchaseCost;
  const newAverageCost = previousAverageCost && previousQty.gt(0)
    ? previousQty.mul(previousAverageCost).add(receivedBaseQty.mul(receivedBaseUnitCost)).div(previousQty.add(receivedBaseQty))
    : receivedBaseUnitCost;

  await tx.product.update({
    where: { id: resolution.inventoryProductId },
    data: {
      globalCost: newAverageCost,
      averageCost: newAverageCost,
      lastPurchaseCost: receivedBaseUnitCost,
      costUpdatedAt: new Date(),
      costSource: "PURCHASE_RECEIPT",
      costUpdatedByUserId: input.actorUserId,
    },
  });

  // prompt-costos-precios-fusion.md §1/§2.1: antes esto ESCRIBÍA además el
  // costo crudo recibido (en la unidad de venta de la LÍNEA, sin normalizar)
  // directo sobre el Product del miembro derivado — la causa real, no solo
  // "alguien lo tecleó a mano", del desfase 18.6× del ejemplo de arena:
  // recibir una PO de "LATA DE ARENA" a C$1.00 dejaba globalCost=1.00 en ese
  // Product, y esa lectura le ganaba en prioridad al WAC del canónico. El
  // costo de un miembro derivado ahora se resuelve SIEMPRE desde el
  // canónico (resolveEffectivePricing), así que no hay nada que escribir
  // acá — el update de arriba sobre resolution.inventoryProductId (el
  // canónico) ya es la única fuente de verdad.

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: input.branchId,
      module: "catalog",
      action: "PRODUCT_GLOBAL_COST_UPDATED",
      entityType: "Product",
      entityId: resolution.inventoryProductId,
      metadataJson: {
        productId: input.productId,
        inventoryProductId: resolution.inventoryProductId,
        purchaseOrderId: input.purchaseOrderId,
        purchaseOrderLineId: input.purchaseOrderLineId,
        previousGlobalCost: product.globalCost?.toString() ?? null,
        newGlobalCost: newAverageCost.toString(),
        previousAverageCost: previousAverageCost?.toString() ?? null,
        newAverageCost: newAverageCost.toString(),
        lastPurchaseCost: receivedBaseUnitCost.toString(),
        receivedQty: input.receivedQuantity.toString(),
        receivedBaseQty: receivedBaseQty.toString(),
      },
    },
  });

  return {
    previousGlobalCost: product.globalCost,
    newGlobalCost: newAverageCost,
    previousAverageCost,
    newAverageCost,
    receivedQtySnapshot: input.receivedQuantity,
  };
}

/* ── Recepción (Fase A — cálculo derivado en lectura, sin migraciones) ──
 * Reutiliza EXACTAMENTE la misma lógica que receivePurchaseOrder: resuelve el
 * producto de inventario canónico por línea (conversión de unidades/fusión),
 * agrega lo ya recibido con un groupBy de inventoryMovement, y deriva
 * pendiente. Sirve tanto al detalle (una orden, líneas completas) como a la
 * lista (muchas órdenes, un solo groupBy — nunca un query por pedido).
 */
export type ReceptionOrderInput = { id: string; status: string; lines: { id: string; productId: string; quantity: Prisma.Decimal }[] };
export type ReceptionState = "NONE" | "PARTIAL" | "FULL";

export async function resolveReceptionForOrders(orders: ReceptionOrderInput[]) {
  const distinctProductIds = Array.from(new Set(orders.flatMap((po) => po.lines.map((l) => l.productId))));
  const resolutions = await Promise.all(
    distinctProductIds.map(async (productId) => [productId, await resolveInventoryProductForMovement(prisma, productId)] as const),
  );
  const resolutionByProductId = new Map(resolutions);
  const inventoryProductIds = Array.from(new Set(resolutions.map(([, r]) => r.inventoryProductId)));
  const orderIds = orders.map((po) => po.id);

  const movements = inventoryProductIds.length > 0 && orderIds.length > 0
    ? await prisma.inventoryMovement.groupBy({
        by: ["referenceId", "productId"],
        where: {
          referenceType: "PurchaseOrder",
          referenceId: { in: orderIds },
          movementType: "PURCHASE_IN",
          productId: { in: inventoryProductIds },
        },
        _sum: { quantity: true },
      })
    : [];
  const receivedBaseByOrderAndProduct = new Map<string, number>();
  for (const m of movements) {
    receivedBaseByOrderAndProduct.set(`${m.referenceId}:${m.productId}`, Number(m._sum.quantity ?? 0));
  }

  const result = new Map<string, { receptionState: ReceptionState; lines: Map<string, { receivedQuantity: number; pendingQuantity: number }> }>();
  for (const po of orders) {
    const lineMap = new Map<string, { receivedQuantity: number; pendingQuantity: number }>();
    let totalRequestedBase = 0;
    let totalReceivedCappedBase = 0;
    for (const line of po.lines) {
      const resolution = resolutionByProductId.get(line.productId)!;
      const requestedBaseQty = resolution.conversion
        ? Number(convertSaleQtyToBaseQty({ quantity: line.quantity, conversionFactor: resolution.conversion.conversionFactor }))
        : Number(line.quantity);
      const receivedBaseQty = receivedBaseByOrderAndProduct.get(`${po.id}:${resolution.inventoryProductId}`) ?? 0;
      const pendingBaseQty = Math.max(0, requestedBaseQty - receivedBaseQty);
      const receivedSaleQty = resolution.conversion
        ? Number(convertBaseQtyToSaleQty({ baseQuantity: receivedBaseQty, conversionFactor: resolution.conversion.conversionFactor }))
        : receivedBaseQty;
      const pendingSaleQty = resolution.conversion
        ? Number(convertBaseQtyToSaleQty({ baseQuantity: pendingBaseQty, conversionFactor: resolution.conversion.conversionFactor }))
        : pendingBaseQty;
      lineMap.set(line.id, { receivedQuantity: money(receivedSaleQty), pendingQuantity: money(pendingSaleQty) });
      totalRequestedBase += requestedBaseQty;
      totalReceivedCappedBase += Math.min(receivedBaseQty, requestedBaseQty);
    }
    let receptionState: ReceptionState;
    if (po.status === "RECEIVED") receptionState = "FULL";
    else if (totalReceivedCappedBase <= 0) receptionState = "NONE";
    else if (totalReceivedCappedBase >= totalRequestedBase) receptionState = "FULL";
    else receptionState = "PARTIAL";
    result.set(po.id, { receptionState, lines: lineMap });
  }
  return result;
}

/**
 * Reposición v2 (Fase 1.4): último costo de compra SIN IVA conocido para un producto.
 * Fuente de verdad para el Plan — nunca C$0 silencioso, nunca WAC-con-IVA reusado
 * como si fuera sin IVA (los dos bugs que motivaron la fusión de motores de reposición).
 * PurchaseOrderLine.unitCostBeforeTax YA está separado del IVA por diseño de
 * createPurchaseOrder, así que no hace falta ninguna división — se usa tal cual.
 */
export async function getLastPurchaseUnitCostBeforeTax(db: Prisma.TransactionClient | typeof prisma, productId: string): Promise<{
  unitCostBeforeTax: number;
  source: "LAST_RECEIVED_LINE" | "WAC_FALLBACK" | "NONE";
  warning: string | null;
}> {
  const line = await db.purchaseOrderLine.findFirst({
    where: { productId, purchaseOrder: { status: { in: ["RECEIVED", "APPROVED"] } } },
    orderBy: { purchaseOrder: { createdAt: "desc" } },
    select: { unitCostBeforeTax: true },
  });
  if (line) {
    return { unitCostBeforeTax: Number(line.unitCostBeforeTax), source: "LAST_RECEIVED_LINE", warning: null };
  }

  const product = await db.product.findUnique({
    where: { id: productId },
    select: { averageCost: true, globalCost: true, lastPurchaseCost: true },
  });
  const wac = product?.averageCost ?? product?.globalCost ?? product?.lastPurchaseCost ?? null;
  if (wac !== null) {
    return {
      unitCostBeforeTax: Number(wac),
      source: "WAC_FALLBACK",
      warning: "Sin pedidos de compra previos para este producto; costo estimado desde el promedio de inventario (puede incluir IVA histórico) — revisar antes de aprobar.",
    };
  }
  return { unitCostBeforeTax: 0, source: "NONE", warning: "Sin historial de costo para este producto; revisar antes de aprobar." };
}

/* ── List ── */
export async function listPurchaseOrders(params?: { status?: PurchaseOrderStatus }) {
  const orders = await prisma.purchaseOrder.findMany({
    where: params?.status ? { status: params.status } : undefined,
    include: {
      branch: true,
      supplierRef: true,
      createdBy: { select: { id: true, username: true, fullName: true } },
      lines: { include: { product: { select: { id: true, sku: true, name: true, unit: true } } } },
    },
    orderBy: { createdAt: "desc" },
  });

  const receptionByOrderId = await resolveReceptionForOrders(
    orders.map((po) => ({ id: po.id, status: po.status, lines: po.lines.map((l) => ({ id: l.id, productId: l.productId, quantity: l.quantity })) })),
  );

  return orders.map((po) => ({ ...po, receptionState: receptionByOrderId.get(po.id)?.receptionState ?? "NONE" }));
}

/* ── Get by ID ── */
export async function getPurchaseOrder(id: string) {
  const po = await prisma.purchaseOrder.findUnique({
    where: { id },
    include: {
      branch: true,
      supplierRef: true,
      createdBy: { select: { id: true, username: true, fullName: true } },
      lines: { include: { product: { select: { id: true, sku: true, name: true, unit: true } } } },
    },
  });
  if (!po) throw new Error("NOT_FOUND");

  const receptionByOrderId = await resolveReceptionForOrders([
    { id: po.id, status: po.status, lines: po.lines.map((l) => ({ id: l.id, productId: l.productId, quantity: l.quantity })) },
  ]);
  const reception = receptionByOrderId.get(po.id);

  // Cuentas por pagar (prompt-cxp.md, Fase 4) — deuda/pagado/saldo/
  // vencimiento para la pantalla de detalle de la orden. null en DRAFT (sin
  // recepciones todavía, getPurchaseOrderPayable exige que la orden exista
  // pero calcula deuda 0 igual — se evita la consulta de más para el caso
  // común de una orden recién creada).
  const payable = po.status === "DRAFT" ? null : await getPurchaseOrderPayable(po.id);

  return {
    ...po,
    receptionState: reception?.receptionState ?? "NONE",
    payable,
    lines: po.lines.map((line) => ({
      ...line,
      receivedQuantity: reception?.lines.get(line.id)?.receivedQuantity ?? 0,
      pendingQuantity: reception?.lines.get(line.id)?.pendingQuantity ?? Number(line.quantity),
    })),
  };
}

/* ── Create ── */
type CreatePOInput = {
  userId: string;
  branchId: string;
  /** Parte B.1 — null/undefined = orden normal; con valor, una de las N de un PurchaseOrderGroup. */
  groupId?: string | null;
  supplierId?: string | null;
  supplier?: string;
  notes?: string;
  purchaseTaxTreatment?: string;
  freightAmount?: number;
  otherChargesAmount?: number;
  globalDiscountAmount?: number;
  lines: {
    productId: string;
    quantity: number;
    unitCost?: number;
    unitCostBeforeTax?: number;
    taxRate?: number;
    unitTaxAmount?: number;
  }[];
};

export async function createPurchaseOrder(input: CreatePOInput, db: Prisma.TransactionClient | typeof prisma = prisma) {
  if (!input.lines.length) throw new Error("INVALID_INPUT: Debe agregar al menos una línea");
  if (!input.branchId) throw new Error("INVALID_INPUT: branchId es requerido");
  if (!input.userId) throw new Error("INVALID_INPUT: userId es requerido");

  // Validate each line
  for (const l of input.lines) {
    if (!l.productId) throw new Error("INVALID_INPUT: productId es requerido en cada línea");
    if (typeof l.quantity !== "number" || l.quantity <= 0) throw new Error("INVALID_INPUT: Cantidad debe ser un número positivo");
    const unitCostBeforeTax = l.unitCostBeforeTax ?? l.unitCost;
    if (typeof unitCostBeforeTax !== "number" || unitCostBeforeTax < 0) throw new Error("INVALID_INPUT: Costo unitario no puede ser negativo");
  }

  const purchaseTaxTreatment = normalizeTaxTreatment(input.purchaseTaxTreatment);
  const freightAmount = nonNegative(input.freightAmount);
  const otherChargesAmount = nonNegative(input.otherChargesAmount);
  const globalDiscountAmount = nonNegative(input.globalDiscountAmount);

  const rawLines = input.lines.map((l) => {
    const quantity = nonNegative(l.quantity);
    const unitCostBeforeTax = nonNegative(l.unitCostBeforeTax ?? l.unitCost);
    const taxRate = nonNegative(l.taxRate, 15);
    const unitTaxAmount = l.unitTaxAmount !== undefined ? nonNegative(l.unitTaxAmount) : money(unitCostBeforeTax * (taxRate / 100));
    const subtotalBeforeTax = money(quantity * unitCostBeforeTax);
    return { ...l, quantity, unitCostBeforeTax, taxRate, unitTaxAmount, subtotalBeforeTax };
  });

  const subtotalBeforeTaxNumber = money(rawLines.reduce((acc, l) => acc + l.subtotalBeforeTax, 0));
  const taxAmountNumber = money(rawLines.reduce((acc, l) => acc + l.quantity * l.unitTaxAmount, 0));
  const totalPaidNumber = money(subtotalBeforeTaxNumber + taxAmountNumber + freightAmount + otherChargesAmount - globalDiscountAmount);
  if (totalPaidNumber < 0) throw new Error("INVALID_INPUT: El descuento global no puede superar el total de la factura");

  const totalAllocationBase = subtotalBeforeTaxNumber > 0
    ? subtotalBeforeTaxNumber
    : rawLines.reduce((acc, l) => acc + l.quantity, 0);

  const lines = rawLines.map((l) => {
    const allocationWeight = totalAllocationBase > 0
      ? (subtotalBeforeTaxNumber > 0 ? l.subtotalBeforeTax : l.quantity) / totalAllocationBase
      : 0;
    const allocatedFreightPerUnit = l.quantity > 0 ? money((freightAmount * allocationWeight) / l.quantity) : 0;
    const allocatedOtherChargesPerUnit = l.quantity > 0 ? money((otherChargesAmount * allocationWeight) / l.quantity) : 0;
    const allocatedDiscountPerUnit = l.quantity > 0 ? money((globalDiscountAmount * allocationWeight) / l.quantity) : 0;
    const costWithTax = money(l.unitCostBeforeTax + l.unitTaxAmount);
    const finalUnitCost = money(
      l.unitCostBeforeTax
      + (purchaseTaxTreatment === "INCLUDE_IN_COST" ? l.unitTaxAmount : 0)
      + allocatedFreightPerUnit
      + allocatedOtherChargesPerUnit
      - allocatedDiscountPerUnit,
    );
    if (finalUnitCost < 0) throw new Error("INVALID_INPUT: El costo final no puede ser negativo");

    return {
      productId: l.productId,
      quantity: new Prisma.Decimal(l.quantity),
      unitCost: new Prisma.Decimal(finalUnitCost),
      unitCostBeforeTax: new Prisma.Decimal(l.unitCostBeforeTax),
      taxRate: new Prisma.Decimal(l.taxRate),
      unitTaxAmount: new Prisma.Decimal(l.unitTaxAmount),
      costWithTax: new Prisma.Decimal(costWithTax),
      allocatedFreightPerUnit: new Prisma.Decimal(allocatedFreightPerUnit),
      allocatedOtherChargesPerUnit: new Prisma.Decimal(allocatedOtherChargesPerUnit),
      allocatedDiscountPerUnit: new Prisma.Decimal(allocatedDiscountPerUnit),
      finalUnitCost: new Prisma.Decimal(finalUnitCost),
      subtotal: new Prisma.Decimal(l.quantity).mul(new Prisma.Decimal(finalUnitCost)),
    };
  });

  const total = new Prisma.Decimal(totalPaidNumber);
  const supplier = await supplierSnapshot(db, input.supplierId ?? null);

  const po = await db.purchaseOrder.create({
    data: {
      orderNumber: generateOrderNumber(),
      supplierId: supplier?.id ?? null,
      supplier: supplier?.name ?? input.supplier ?? null,
      supplierNameSnapshot: supplier?.name ?? input.supplier ?? null,
      supplierSnapshotJson: supplier ? (supplier as Prisma.InputJsonValue) : undefined,
      notes: input.notes || null,
      branchId: input.branchId,
      userId: input.userId,
      groupId: input.groupId ?? null,
      // Cuentas por pagar (prompt-cxp.md, D1) — copiado del proveedor AHORA,
      // no leído en vivo después: si el proveedor cambia sus términos, las
      // compras ya creadas no se mueven. dueDate se calcula recién en la
      // primera recepción (receivePurchaseOrder) — acá no hay fecha de
      // recepción todavía.
      paymentTermDaysSnapshot: supplier?.paymentTermDays ?? null,
      total,
      subtotalBeforeTax: new Prisma.Decimal(subtotalBeforeTaxNumber),
      taxAmount: new Prisma.Decimal(taxAmountNumber),
      freightAmount: new Prisma.Decimal(freightAmount),
      otherChargesAmount: new Prisma.Decimal(otherChargesAmount),
      globalDiscountAmount: new Prisma.Decimal(globalDiscountAmount),
      purchaseTaxTreatment,
      lines: {
        create: lines.map((l) => ({
          productId: l.productId,
          quantity: l.quantity,
          unitCost: l.unitCost,
          unitCostBeforeTax: l.unitCostBeforeTax,
          taxRate: l.taxRate,
          unitTaxAmount: l.unitTaxAmount,
          costWithTax: l.costWithTax,
          allocatedFreightPerUnit: l.allocatedFreightPerUnit,
          allocatedOtherChargesPerUnit: l.allocatedOtherChargesPerUnit,
          allocatedDiscountPerUnit: l.allocatedDiscountPerUnit,
          finalUnitCost: l.finalUnitCost,
          subtotal: l.subtotal,
        })),
      },
    },
    include: {
      lines: { include: { product: { select: { id: true, sku: true, name: true } } } },
      branch: true,
      supplierRef: true,
    },
  });

  await logAuditEvent({
    actorUserId: input.userId,
    branchId: input.branchId,
    module: "purchase-orders",
    action: "PURCHASE_ORDER_CREATED",
    entityType: "PurchaseOrder",
    entityId: po.id,
    metadataJson: {
      orderNumber: po.orderNumber,
      total: total.toString(),
      subtotalBeforeTax: subtotalBeforeTaxNumber,
      taxAmount: taxAmountNumber,
      purchaseTaxTreatment,
      linesCount: lines.length,
      supplierId: supplier?.id ?? null,
      supplierName: supplier?.name ?? input.supplier ?? null,
    },
  });

  return po;
}

/**
 * prompt-seguridad-basica.md Fase 1 — ya tenía un CAS (updateMany
 * where:status=DRAFT) pero el `findUnique` inicial corría fuera de la
 * transacción y sin lock, y el error de count=0 usaba un código propio del
 * módulo. Se agrega el lock (defensa primaria: serializa el segundo intento
 * contra el primero) y se estandariza a ALREADY_PROCESSED (igual que
 * traslados/producción), sin cambiar el comportamiento ya correcto.
 */
export async function approvePurchaseOrderTx(tx: Prisma.TransactionClient, id: string, userId: string) {
  await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${id} FOR UPDATE`;

  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    include: { lines: { include: { product: true } }, branch: true, supplierRef: true },
  });
  if (!po) throw new Error("NOT_FOUND");
  if (po.status !== "DRAFT") throw new Error("ALREADY_PROCESSED");

  const updated = await tx.purchaseOrder.updateMany({
    where: { id, status: "DRAFT" },
    data: { status: "APPROVED" },
  });
  if (updated.count === 0) throw new Error("ALREADY_PROCESSED");

  await tx.auditLog.create({
    data: {
      actorUserId: userId,
      branchId: po.branchId,
      module: "purchase-orders",
      action: "PURCHASE_ORDER_APPROVED",
      entityType: "PurchaseOrder",
      entityId: po.id,
      metadataJson: {
        orderNumber: po.orderNumber,
        total: po.total.toString(),
        linesCount: po.lines.length,
        branchCode: po.branch.code,
        previousStatus: po.status,
        newStatus: "APPROVED",
        approvedAt: new Date().toISOString(),
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return tx.purchaseOrder.findUniqueOrThrow({ where: { id } });
}

/* ── Approve (adds to inventory) ── */
export async function approvePurchaseOrder(id: string, userId: string) {
  return prisma.$transaction((tx) => approvePurchaseOrderTx(tx, id, userId));
}

/**
 * prompt-seguridad-basica.md Fase 1 — PurchaseOrderStatus NO tiene un estado
 * "PARTIALLY_RECEIVED": una recepción parcial deja la orden en APROBADO, el
 * mismo estado que antes. Un CAS sobre el status (APPROVED→APPROVED) NO
 * frena por sí solo una segunda recepción parcial concurrente — lo que
 * realmente lo frena es recalcular `pendingByProduct` (y todo lo que
 * depende de él: `defaultItems`/`requestedItems`/`totalReceiveQty`/
 * `freightPerUnit`) DESPUÉS del lock, leyendo `previousMovements` con `tx`
 * (no con `prisma`): el segundo intento, una vez que obtiene el lock, ve
 * los movimientos YA insertados por el primero y calcula "pendiente"
 * correctamente. El Tesorería ya bloquea esta misma fila FOR UPDATE al
 * pagar un pedido (treasury/service.ts), así que este lock también
 * serializa recepción contra pago.
 */
export async function receivePurchaseOrderTx(
  tx: Prisma.TransactionClient,
  id: string,
  userId: string,
  input: ReceivePurchaseOrderInput = {},
) {
  await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${id} FOR UPDATE`;

  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    include: { lines: { include: { product: true } }, branch: true },
  });

  if (!po) throw new Error("NOT_FOUND");
  if (po.status === "RECEIVED") throw new Error("ALREADY_PROCESSED");
  if (po.status !== "APPROVED") throw new Error("INVALID_INPUT: Solo se pueden recibir pedidos en estado APROBADO");
  if (input.branchId && input.branchId !== po.branchId) throw new Error("INVALID_INPUT: La sucursal de recepcion no coincide con el pedido");
  const statusAtLock = po.status;
  // Donde entra el stock (y el WAC/costo). El precio se revisa en la sucursal del pedido, que es donde se venderá.
  const stockBranchId = input.receivedAtBranchId ?? po.branchId;
  const stockBranch = stockBranchId === po.branchId
    ? po.branch
    : await tx.branch.findUnique({ where: { id: stockBranchId }, select: { id: true, code: true, name: true } });
  if (!stockBranch) throw new Error("INVALID_INPUT: La sucursal donde llegó la mercadería no existe");

  const lineStockResolutions = await Promise.all(po.lines.map(async (line) => ({
    lineId: line.id,
    productId: line.productId,
    ...(await resolveInventoryProductForMovement(tx, line.productId)),
  })));
  const stockResolutionByProductId = new Map(lineStockResolutions.map((row) => [row.productId, row]));
  const stockResolutionByLineId = new Map(lineStockResolutions.map((row) => [row.lineId, row]));
  const inventoryProductIds = Array.from(new Set(lineStockResolutions.map((row) => row.inventoryProductId)));

  const previousMovements = await tx.inventoryMovement.groupBy({
    by: ["productId"],
    where: { referenceType: "PurchaseOrder", referenceId: po.id, movementType: "PURCHASE_IN", productId: { in: inventoryProductIds } },
    _sum: { quantity: true },
  });
  const receivedByProduct = new Map(previousMovements.map((row) => [row.productId, Number(row._sum.quantity ?? 0)]));
  const requestedByProduct = new Map(po.lines.map((line) => {
    const resolution = stockResolutionByLineId.get(line.id);
    const requestedBaseQty = resolution?.conversion
      ? Number(convertSaleQtyToBaseQty({ quantity: line.quantity, conversionFactor: resolution.conversion.conversionFactor }))
      : Number(line.quantity);
    return [line.productId, requestedBaseQty];
  }));
  const pendingByProduct = new Map(po.lines.map((line) => {
    const resolution = stockResolutionByLineId.get(line.id);
    const receivedBaseQty = receivedByProduct.get(resolution?.inventoryProductId ?? line.productId) ?? 0;
    const pendingBaseQty = (requestedByProduct.get(line.productId) ?? 0) - receivedBaseQty;
    const pendingSaleQty = resolution?.conversion
      ? Number(convertBaseQtyToSaleQty({ baseQuantity: pendingBaseQty, conversionFactor: resolution.conversion.conversionFactor }))
      : pendingBaseQty;
    return [line.productId, pendingSaleQty];
  }));
  const defaultItems: ReceivePurchaseOrderItem[] = po.lines
    .map((line) => ({ productId: line.productId, purchaseOrderLineId: line.id, quantityReceived: pendingByProduct.get(line.productId) ?? 0 }))
    .filter((item) => item.quantityReceived > 0);
  const requestedItems: ReceivePurchaseOrderItem[] = input.items?.length ? input.items : defaultItems;
  if (requestedItems.length === 0) throw new Error("INVALID_INPUT: No hay cantidades pendientes por recibir");

  const totalReceiveQty = requestedItems.reduce((sum, item) => sum + positive(item.quantityReceived), 0);
  const freightPerUnit = totalReceiveQty > 0 ? nonNegative(input.freightAmount) / totalReceiveQty : 0;
  const otherPerUnit = totalReceiveQty > 0 ? nonNegative(input.otherChargesAmount) / totalReceiveQty : 0;
  const warnings: string[] = [];
  // Fase 3 (prompt-entrada-inventario.md) — "si se recibe una orden de un
  // producto que tuvo un ADD_STOCK manual en las últimas 48h en esa
  // sucursal, avisar antes de confirmar la recepción... No bloquea." Un
  // aviso más de línea (lineWarnings), mismo mecanismo que los de
  // precio/margen de abajo — nunca detiene la recepción.
  const recentAddStockCodeByProductId = await findRecentManualAddStockCodesTx(tx, stockBranchId, inventoryProductIds);

  {
    const receivedLines = [];

    for (const item of requestedItems) {
      const line = po.lines.find((candidate) => candidate.productId === item.productId || candidate.id === item.purchaseOrderLineId);
      if (!line) throw new Error(`INVALID_INPUT: Producto ${item.productId} no pertenece al pedido`);
      const qtyReceived = positive(item.quantityReceived);
      if (qtyReceived <= 0) throw new Error("INVALID_INPUT: quantityReceived debe ser mayor que 0");
      const pendingQty = pendingByProduct.get(line.productId) ?? 0;
      if (pendingQty <= 0) throw new Error(`INVALID_INPUT: ${line.product.name} no tiene cantidad pendiente por recibir`);
      if (qtyReceived > pendingQty && !input.allowOverReceive) {
        throw new Error(`INVALID_INPUT: No se puede recibir mas de lo pendiente para ${line.product.name}. Pendiente: ${pendingQty}`);
      }

      const shared = await getSharedInventoryBalance(tx, { branchId: stockBranchId, productId: line.productId });
      const previousBalance = shared.balance;
      const previousStock = Number(previousBalance?.quantityOnHand ?? 0);
      const previousWac = previousBalance
        ? Number(shared.conversion
          ? convertBaseUnitCostToSaleUnitCost({ baseUnitCost: previousBalance.weightedAverageCost, conversionFactor: shared.conversion.conversionFactor })
          : previousBalance.weightedAverageCost)
        : null;
      // Cuota fija: con INCLUDE_IN_COST el IVA entra al costo (pedidos nuevos; ver receiptCostIncludesTax).
      const baseUnitCost = item.unitCost ?? (line.unitCostBeforeTax != null
        ? Number(line.unitCostBeforeTax) + (receiptCostIncludesTax(po) ? Number(line.unitTaxAmount ?? 0) : 0)
        : Number(line.unitCost));
      const finalUnitCost = money(baseUnitCost + (item.allocatedFreightPerUnit ?? freightPerUnit) + (item.allocatedOtherChargesPerUnit ?? otherPerUnit));
      const lineWarnings: string[] = [];

      const movementResult = await createInventoryMovementTx(tx, {
        actorUserId: userId,
        branchId: stockBranchId,
        productId: line.productId,
        movementType: "PURCHASE_IN",
        quantity: qtyReceived,
        unitCost: finalUnitCost,
        referenceType: "PurchaseOrder",
        referenceId: po.id,
        notes: item.notes ?? input.notes ?? `Recepcion pedido de compra ${po.orderNumber}`,
      });

      const costUpdate = input.updateGlobalCost === false
        ? null
        : await updateGlobalProductCostForReceiptTx(tx, {
            actorUserId: userId,
            branchId: stockBranchId,
            productId: line.productId,
            purchaseOrderId: po.id,
            purchaseOrderLineId: line.id,
            receivedQuantity: new Prisma.Decimal(qtyReceived),
            receivedUnitCost: new Prisma.Decimal(finalUnitCost),
          });

      const pricing = await getEffectiveProductPricing(tx, { branchId: po.branchId, productId: line.productId });
      const policy = await resolvePolicyForProduct({ branchId: po.branchId, productId: line.productId }, tx);
      const effectivePrice = pricing.effectivePrice === null ? null : Number(pricing.effectivePrice);
      const effectiveCost = pricing.effectiveCost === null ? null : Number(pricing.effectiveCost);
      const margin = effectivePrice === null ? null : marginPercent(effectivePrice, effectiveCost);
      let priceReviewRequired = false;
      const oldCost = previousWac ?? 0;
      const costIncreasePercent = oldCost > 0 ? ((finalUnitCost - oldCost) / oldCost) * 100 : 0;
      if (effectivePrice === null) {
        priceReviewRequired = true;
        lineWarnings.push("Producto sin precio de venta asignado en esta sucursal; asignalo antes de venderlo.");
      } else if (effectiveCost !== null && effectivePrice < effectiveCost) {
        priceReviewRequired = true;
        lineWarnings.push("Precio efectivo debajo del costo efectivo; revisar precio de venta.");
      }
      if (margin !== null && margin < policy.categoryPolicy.minMarginPercent) {
        priceReviewRequired = true;
        lineWarnings.push("Margen real debajo del minimo de categoria; revisar precio de venta.");
      }
      if (costIncreasePercent > 10) {
        priceReviewRequired = true;
        lineWarnings.push(`El costo recibido subio ${costIncreasePercent.toFixed(1)}%. Revisar precio de venta antes de vender.`);
      }
      const recentAddStockCode = recentAddStockCodeByProductId.get(stockResolutionByProductId.get(line.productId)?.inventoryProductId ?? line.productId);
      if (recentAddStockCode) {
        lineWarnings.push(`Este producto se sumó a mano hace poco (${recentAddStockCode}): ¿no es la misma mercadería?`);
      }
      warnings.push(...lineWarnings);

      await tx.auditLog.create({
        data: {
          actorUserId: userId,
          branchId: po.branchId,
          module: "purchase-orders",
          action: "PURCHASE_ORDER_LINE_RECEIVED",
          entityType: "PurchaseOrderLine",
          entityId: line.id,
          metadataJson: {
            productId: line.productId,
            inventoryProductId: stockResolutionByProductId.get(line.productId)?.inventoryProductId ?? line.productId,
            oldQty: previousStock,
            receivedQty: qtyReceived,
            newQty: movementResult.balance.quantityOnHand.toString(),
            oldWac: previousWac,
            finalUnitCost,
            newWac: movementResult.balance.weightedAverageCost.toString(),
            previousGlobalCost: costUpdate?.previousGlobalCost?.toString() ?? null,
            newGlobalCost: costUpdate?.newGlobalCost?.toString() ?? null,
            previousAverageCost: costUpdate?.previousAverageCost?.toString() ?? null,
            newAverageCost: costUpdate?.newAverageCost?.toString() ?? null,
            supplierId: po.supplierId,
            supplierName: po.supplierNameSnapshot ?? po.supplier ?? null,
            priceReviewRequired,
            warnings: lineWarnings,
          },
        },
      });

      receivedLines.push({
        productId: line.productId,
        quantityReceived: qtyReceived,
        finalUnitCost,
        previousStock,
        newStock: Number(movementResult.balance.quantityOnHand),
        previousWeightedAverageCost: previousWac,
        newWeightedAverageCost: Number(movementResult.balance.weightedAverageCost),
        previousGlobalCost: costUpdate?.previousGlobalCost ? Number(costUpdate.previousGlobalCost) : null,
        newGlobalCost: costUpdate?.newGlobalCost ? Number(costUpdate.newGlobalCost) : null,
        previousAverageCost: costUpdate?.previousAverageCost ? Number(costUpdate.previousAverageCost) : null,
        newAverageCost: costUpdate?.newAverageCost ? Number(costUpdate.newAverageCost) : null,
        priceReviewRequired,
        warnings: lineWarnings,
      });

      if (costUpdate) {
        await tx.purchaseOrderLine.update({
          where: { id: line.id },
          data: {
            previousGlobalCost: costUpdate.previousGlobalCost,
            newGlobalCost: costUpdate.newGlobalCost,
            previousAverageCost: costUpdate.previousAverageCost,
            newAverageCost: costUpdate.newAverageCost,
            receivedQtySnapshot: costUpdate.receivedQtySnapshot,
            supplierIdSnapshot: po.supplierId,
            supplierNameSnapshot: po.supplierNameSnapshot ?? po.supplier ?? null,
          },
        });
      }
    }

    const movementTotals = await tx.inventoryMovement.groupBy({
      by: ["productId"],
      where: { referenceType: "PurchaseOrder", referenceId: po.id, movementType: "PURCHASE_IN", productId: { in: inventoryProductIds } },
      _sum: { quantity: true },
    });
    const totalReceivedByProduct = new Map(movementTotals.map((row) => [row.productId, Number(row._sum.quantity ?? 0)]));
    const fullyReceived = po.lines.every((line) => {
      const resolution = stockResolutionByLineId.get(line.id);
      const requestedBaseQty = requestedByProduct.get(line.productId) ?? Number(line.quantity);
      return (totalReceivedByProduct.get(resolution?.inventoryProductId ?? line.productId) ?? 0) >= requestedBaseQty;
    });
    // Cuentas por pagar (prompt-cxp.md, D1) — dueDate se fija en la PRIMERA
    // recepción, nunca se recalcula después: el crédito lo otorga la
    // primera entrega de mercadería, no la última. po.dueDate ya viene
    // cargado del findUnique de arriba (sin select explícito trae todos los
    // escalares) — si ya tiene valor, esta orden ya recibió antes.
    // El plazo que se pone al recibir manda sobre el del proveedor (un pedido puede venir de contado aunque el proveedor dé crédito).
    const termAtReceive = po.dueDate == null && input.paymentTermDays != null ? Number(input.paymentTermDays) : null;
    if (termAtReceive != null && (!Number.isInteger(termAtReceive) || termAtReceive < 0 || termAtReceive > 365)) {
      throw new Error("INVALID_INPUT: Los días de crédito deben ser un número entero entre 0 y 365");
    }
    const termDays = termAtReceive ?? po.paymentTermDaysSnapshot;
    const dueDate = po.dueDate ?? (
      termDays != null
        ? new Date(Date.now() + termDays * 24 * 60 * 60 * 1000)
        : new Date()
    );
    const newStatus = fullyReceived ? "RECEIVED" : "APPROVED";
    const updateResult = await tx.purchaseOrder.updateMany({
      where: { id, status: statusAtLock },
      data: { status: newStatus, dueDate, ...(termAtReceive != null ? { paymentTermDaysSnapshot: termAtReceive } : {}) },
    });
    if (updateResult.count === 0) throw new Error("ALREADY_PROCESSED");

    const statusAfter = fullyReceived ? "RECEIVED" : "PARTIALLY_RECEIVED";

    // Llegó a otra sucursal (bodega): el envío hacia la del pedido queda aprobado, listo para "Mandar".
    let transfer: { id: string; transferNumber: string } | null = null;
    if (stockBranchId !== po.branchId) {
      const created = await createTransfer({
        userId,
        fromBranchId: stockBranchId,
        toBranchId: po.branchId,
        notes: `Pedido ${po.orderNumber}: llegó a ${stockBranch.name} y va para ${po.branch.name}`,
        lines: receivedLines.map((l) => ({ productId: l.productId, quantity: l.quantityReceived })),
      }, tx);
      await approveTransferTx(tx, created.id, userId);
      transfer = { id: created.id, transferNumber: created.transferNumber };
    }

    await tx.auditLog.create({
      data: {
        actorUserId: userId,
        branchId: po.branchId,
        module: "purchase-orders",
        action: "PURCHASE_ORDER_RECEIVED",
        entityType: "PurchaseOrder",
        entityId: po.id,
        metadataJson: {
          orderNumber: po.orderNumber,
          total: po.total.toString(),
          linesCount: receivedLines.length,
          branchCode: po.branch.code,
          statusAfter,
          warnings,
          supplierId: po.supplierId,
          supplierName: po.supplierNameSnapshot ?? po.supplier ?? null,
          paymentTermDays: termDays,
          dueDate: dueDate.toISOString(),
          receivedAtBranchCode: stockBranch.code,
          transferNumber: transfer?.transferNumber ?? null,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    return {
      ok: true,
      purchaseOrderId: po.id,
      statusAfter,
      receivedLines,
      warnings,
      receivedAtBranch: { id: stockBranch.id, code: stockBranch.code, name: stockBranch.name },
      transfer,
    };
  }
}

export async function receivePurchaseOrder(id: string, userId: string, input: ReceivePurchaseOrderInput = {}) {
  return prisma.$transaction((tx) => receivePurchaseOrderTx(tx, id, userId, input));
}

/**
 * prompt-seguridad-basica.md Fase 1 — mismo patrón lock+CAS. El conteo de
 * `receivedMovements` es informativo (va al audit log), no participa de la
 * condición de carrera: se lee DESPUÉS del lock para que el mensaje de
 * advertencia refleje el estado real al momento de cancelar.
 */
export async function cancelPurchaseOrderTx(tx: Prisma.TransactionClient, id: string, userId: string) {
  await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${id} FOR UPDATE`;

  const po = await tx.purchaseOrder.findUnique({
    where: { id },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      lines: true,
    },
  });
  if (!po) throw new Error("NOT_FOUND");
  if (!["DRAFT", "APPROVED"].includes(po.status)) throw new Error("ALREADY_PROCESSED");

  const receivedMovements = await tx.inventoryMovement.count({
    where: { referenceType: "PurchaseOrder", referenceId: po.id, movementType: "PURCHASE_IN" },
  });

  const updateResult = await tx.purchaseOrder.updateMany({
    where: { id, status: po.status },
    data: { status: "CANCELLED" },
  });
  if (updateResult.count === 0) throw new Error("ALREADY_PROCESSED");

  await tx.auditLog.create({
    data: {
      actorUserId: userId,
      branchId: po.branchId,
      module: "purchase-orders",
      action: "PURCHASE_ORDER_CANCELLED",
      entityType: "PurchaseOrder",
      entityId: po.id,
      metadataJson: {
        orderNumber: po.orderNumber,
        branchId: po.branchId,
        branchCode: po.branch.code,
        supplier: po.supplier,
        total: po.total.toString(),
        linesCount: po.lines.length,
        cancelledByUserId: userId,
        previousStatus: po.status,
        newStatus: "CANCELLED",
        receivedMovements,
        warning: receivedMovements > 0 ? "Pedido con recepciones parciales; se cancela solo el pendiente." : null,
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return tx.purchaseOrder.findUniqueOrThrow({ where: { id } });
}

/* ── Cancel ── */
export async function cancelPurchaseOrder(id: string, userId: string) {
  return prisma.$transaction((tx) => cancelPurchaseOrderTx(tx, id, userId));
}
