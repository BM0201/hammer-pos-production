import { addCreditSurcharge, assertCreditTenders, prepareCreditSaleTx, type CreditCustomerInput } from "@/modules/credit/service";
import { BrainDecisionCategory, BrainDecisionSeverity, CashMovementType, DispatchStatus, Prisma, PrismaClient, SaleOrderStatus, InventoryMovementType, PaymentMethod, PaymentStatus, CashSessionStatus, SaleCancellationStatus, SaleReturnStatus, ApprovalStatus } from "@prisma/client";
import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { resolveLineBrand } from "@/modules/catalog/brand-options";
import { attachAuditToError, writePendingAuditFromError } from "@/modules/audit/service";
import { aggregateOrderTotals, calculateLineSubtotal, scaleDiscountToQuantity } from "@/modules/sales/totals";
import { SALE_AUDIT_EVENTS } from "@/modules/sales/audit-events";
import { getBranchModuleConfig } from "@/modules/branch-config/service";
import { consumeSharedStockForSaleTx, createInventoryMovementTx, getSaleStockAvailabilityBatchTx } from "@/modules/inventory/service";
import { ensureTransportServiceForOrderTx, resolveTransportCustomerName } from "@/modules/transport/service";
import { refreshOperationalDaySummaryTx, resolveOperationalDayForOperationTx } from "@/modules/operations/service";
import { getEffectiveProductPricing } from "@/modules/catalog/effective-pricing";
import { getOperationalWindowForManaguaDate } from "@/modules/sales/realtime-sales-summary";
import { computeDiscountAgainstCatalogPrice, discountAuthorityRole, getMaxDiscountPercentForRole, validateDiscountForRole } from "@/modules/sales/discount-policy";
import { resolvePolicyForProduct } from "@/modules/pricing/category-policy-service";
import { buildCommercialIntelligenceForProduct } from "@/modules/pricing/commercial-intelligence";
import { syncCashSessionSnapshotTx, userCanOperateCashSessionTx } from "@/modules/cash-session/service";
import { resolveCancellationCashPlan, type CashRefundHandling } from "@/modules/sales/cancellation-cash-policy";
import { bumpBankAccountUsageTx, getLatestUsdToNioRate, recordSaleTenderEntriesTx, reverseSaleTenderEntriesTx } from "@/modules/treasury/service";
import { resolveUsdTenders } from "@/modules/payments/usd-tender";
import { applyCardPriceTx } from "@/modules/payments/card-price";
import { prepareRetentionTx } from "@/modules/payments/retention";

type DirectSaleTenderInput = {
  method: PaymentMethod;
  amount: number;
  receivedAmount?: number | null;
  changeAmount?: number | null;
  referenceNumber?: string | null;
  /** Solo TRANSFER — a qué cuenta propia entró (correccion-destino-y-pantalla-cobro.md §2.2). */
  bankAccountId?: string | null;
  /** Solo CASH en dólares: US$ entregados; el servidor recalcula receivedAmount/changeAmount con la tasa vigente. */
  receivedUsdAmount?: number | null;
};

// FIX BUG-010: Use crypto-random suffix instead of Date.now() to prevent collisions
function makeOrderNumber(branchCode: string) {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = randomBytes(4).toString("hex").toUpperCase();
  return `SO-${branchCode}-${ts}-${rand}`;
}

// Bug 3 (auditoría ventas/pagos/POS): las listas de gestión truncaban en
// silencio (take fijo, sin forma de pedir la página siguiente). clampListPage
// mantiene el mismo take de "primera página" que ya existía — solo agrega
// una página siguiente real, siguiendo el patrón ya establecido en
// inventory/service.ts (clampInventoryMovementPagination: page/limit -> skip).
export function clampListPage(page?: number) {
  const n = Math.trunc(page ?? 1);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

const LIST_SALE_ORDERS_PAGE_SIZE = 100;

export async function listSaleOrders(params: { branchId: string; includeAllBranches: boolean; page?: number }) {
  const where: Prisma.SaleOrderWhereInput = params.includeAllBranches ? {} : { branchId: params.branchId };
  const page = clampListPage(params.page);
  const skip = (page - 1) * LIST_SALE_ORDERS_PAGE_SIZE;

  const [orders, total] = await Promise.all([
    prisma.saleOrder.findMany({
      where,
      include: { lines: { include: { product: { select: { id: true, name: true, sku: true } } } }, branch: true, createdBy: true },
      orderBy: { createdAt: "desc" },
      skip,
      take: LIST_SALE_ORDERS_PAGE_SIZE,
    }),
    prisma.saleOrder.count({ where }),
  ]);

  return { orders, hasMore: skip + orders.length < total, total, page };
}

// Borradores vacíos abandonados por más de este tiempo se eliminan para que no
// se acumulen en la base de datos ni afecten el rendimiento del POS.
const STALE_EMPTY_DRAFT_MS = 24 * 60 * 60 * 1000;

function saleLineCostSnapshot(input: {
  quantity: Prisma.Decimal;
  lineSubtotal: Prisma.Decimal;
  effectiveCost: Prisma.Decimal | null;
  costSource: string;
}) {
  if (input.effectiveCost === null) {
    return {
      costSnapshot: null,
      marginSnapshot: null,
      marginPercentSnapshot: null,
      costSourceSnapshot: input.costSource,
    };
  }
  const totalCost = input.effectiveCost.mul(input.quantity);
  const margin = input.lineSubtotal.sub(totalCost);
  return {
    costSnapshot: input.effectiveCost,
    marginSnapshot: margin,
    marginPercentSnapshot: input.lineSubtotal.gt(0) ? margin.div(input.lineSubtotal).mul(100) : null,
    costSourceSnapshot: input.costSource,
  };
}

/**
 * Venta al crédito donde el cliente se llevó efectivo en vez de parte del producto.
 * cashValue: precio de lo que se llevó en efectivo (tope de lo que se le puede dar).
 * unitCosts: costo por unidad de cada línea con efectivo = (costo del producto que sí
 * salió + su parte del efectivo) ÷ cantidad. null = salió producto sin costo cargado
 * (la línea se queda sin costo). Pura.
 */
export function cashHandedLineCosts(
  lines: ReadonlyArray<{ id: string; quantity: Prisma.Decimal; lineSubtotal: Prisma.Decimal; costSnapshot: Prisma.Decimal | null; cashQuantity: Prisma.Decimal }>,
  cashHanded: Prisma.Decimal,
) {
  const cashLines = lines.filter((l) => l.cashQuantity.gt(0) && l.quantity.gt(0));
  const valueOf = (l: (typeof lines)[number]) => l.lineSubtotal.mul(l.cashQuantity).div(l.quantity);
  const cashValue = cashLines.reduce((sum, l) => sum.add(valueOf(l)), new Prisma.Decimal(0));
  const unitCosts = new Map<string, Prisma.Decimal | null>();
  for (const l of cashLines) {
    const share = cashValue.gt(0) ? cashHanded.mul(valueOf(l)).div(cashValue) : new Prisma.Decimal(0);
    const delivered = l.quantity.sub(l.cashQuantity);
    unitCosts.set(l.id, delivered.gt(0) && l.costSnapshot === null ? null : (l.costSnapshot ?? new Prisma.Decimal(0)).mul(delivered).add(share).div(l.quantity));
  }
  return { cashValue, unitCosts };
}

/**
 * Elimina (best-effort) los borradores VACÍOS y antiguos de un usuario en una
 * sucursal. Nunca borra borradores con líneas (ventas en progreso). Es
 * tolerante a fallos: si algo sale mal, no interrumpe la apertura del POS.
 */
async function cleanupStaleEmptyDrafts(branchId: string, actorUserId: string) {
  const cutoff = new Date(Date.now() - STALE_EMPTY_DRAFT_MS);
  try {
    await prisma.saleOrder.deleteMany({
      where: {
        branchId,
        createdByUserId: actorUserId,
        status: SaleOrderStatus.DRAFT,
        createdAt: { lt: cutoff },
        lines: { none: {} },
      },
    });
  } catch (error) {
    console.error("[sales][cleanupStaleEmptyDrafts]", error);
  }
}

export async function getOrCreateActiveDraftSaleOrder(input: {
  branchId: string;
  actorUserId: string;
}) {
  const existing = await prisma.saleOrder.findFirst({
    where: {
      branchId: input.branchId,
      createdByUserId: input.actorUserId,
      status: SaleOrderStatus.DRAFT,
    },
    include: {
      lines: {
        include: {
          product: {
            select: { id: true, name: true, sku: true, brandOptions: { where: { isActive: true }, select: { brand: true }, orderBy: { brand: "asc" } } },
          },
        },
      },
      branch: true,
      createdBy: true,
    },
    orderBy: { createdAt: "desc" },
  });

  if (existing) {
    const isEmpty = existing.lines.length === 0;
    const isStale = existing.createdAt.getTime() < Date.now() - STALE_EMPTY_DRAFT_MS;
    // Reutiliza el borrador salvo que esté vacío y abandonado: en ese caso se
    // limpia y se entrega uno nuevo para no arrastrar basura entre días.
    if (!(isEmpty && isStale)) return existing;
  }

  await cleanupStaleEmptyDrafts(input.branchId, input.actorUserId);

  return createDraftSaleOrder({
    branchId: input.branchId,
    actorUserId: input.actorUserId,
  });
}

export async function createDraftSaleOrder(input: {
  branchId: string;
  customerId?: string | null;
  notes?: string | null;
  actorUserId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const branch = await tx.branch.findUniqueOrThrow({ where: { id: input.branchId } });

      // Día Operativo 360: el resolver nunca lanza por causa del día operativo
      // — si no hay día ACTIVE para hoy, lo crea; si el que había es de una
      // fecha anterior, lo barre a AWAITING_REVIEW y sigue de largo.
      const { dayId: operationalDayId } = await resolveOperationalDayForOperationTx(
        tx, input.branchId, input.actorUserId,
      );

      const nowInstant = new Date();
      const order = await tx.saleOrder.create({
        data: {
          orderNumber: makeOrderNumber(branch.code),
          branchId: input.branchId,
          // Fuente de verdad operacional: la venta se asienta al día OPEN resuelto,
          // no a una ventana de fecha. saleOccurredAt/postedAt registran cuándo ocurrió
          // y cuándo se asentó (clave para offline y cierre por operationalDayId).
          operationalDayId,
          saleOccurredAt: nowInstant,
          postedAt: nowInstant,
          customerId: input.customerId ?? null,
          createdByUserId: input.actorUserId,
          status: SaleOrderStatus.DRAFT,
          subtotal: new Prisma.Decimal(0),
          discountTotal: new Prisma.Decimal(0),
          taxTotal: new Prisma.Decimal(0),
          grandTotal: new Prisma.Decimal(0),
          notes: input.notes,
        },
        include: {
          lines: {
            include: {
              product: {
                select: { id: true, name: true, sku: true, brandOptions: { where: { isActive: true }, select: { brand: true }, orderBy: { brand: "asc" } } },
              },
            },
          },
          branch: true,
          createdBy: true,
        },
      });

      await tx.auditLog.create({
        data: {
          actorUserId: input.actorUserId,
          branchId: input.branchId,
          module: "sales",
          action: SALE_AUDIT_EVENTS.ORDER_CREATED,
          entityType: "SaleOrder",
          entityId: order.id,
        },
      });

    return order;
  });
}

async function recalcOrderTotalsTx(tx: Prisma.TransactionClient, saleOrderId: string) {
  const order = await tx.saleOrder.findUniqueOrThrow({ where: { id: saleOrderId }, select: { transportAmount: true, cuttingAmount: true } });
  const lines = await tx.saleOrderLine.findMany({ where: { saleOrderId } });
  const totals = aggregateOrderTotals(
    lines.map((line) => ({ lineSubtotal: line.lineSubtotal, discountAmount: line.discountAmount })),
    order.transportAmount,
    order.cuttingAmount,
  );

  return tx.saleOrder.update({
    where: { id: saleOrderId },
    data: totals,
  });
}

function effectiveDiscountLimitForAudit(input: {
  role?: string | null;
  categoryMaxDiscountPercent?: number | null;
  commercialRecommendedMaxDiscountPercent?: number | null;
}) {
  const limits = [getMaxDiscountPercentForRole(input.role)];
  if (input.categoryMaxDiscountPercent && input.categoryMaxDiscountPercent > 0) limits.push(input.categoryMaxDiscountPercent);
  if (input.commercialRecommendedMaxDiscountPercent !== null && input.commercialRecommendedMaxDiscountPercent !== undefined) limits.push(input.commercialRecommendedMaxDiscountPercent);
  return Math.min(...limits);
}

export async function addSaleOrderLine(input: {
  saleOrderId: string;
  productId: string;
  quantity: number;
  unitPrice?: number;
  discountAmount: number;
  actorUserId: string;
  actorRole?: string;
  overrideReason?: string | null;
  /** Marca que se lleva el cliente; sin ella se pone sola si el producto tiene una sola. */
  brand?: string | null;
  // Auditoría 2026-07-22, hallazgo C8: el motor de descuentos sugeridos
  // (ABC-XYZ) recomienda hasta 15% en clase CZ, pero la política de riesgo
  // bloquea CUALQUIER descuento >0% en CZ salvo Master — así que una campaña
  // ya aprobada por un Master (createDiscount exige assertMaster) quedaba
  // invendible en caja para cualquier cajero mientras la campaña seguía activa.
  // Decisión de negocio: el creador de la campaña manda, no el rol de quien
  // vende. Cuando el descuento viene de una campaña activa (no de que el
  // cajero lo haya tecleado manualmente), se valida el límite de rol/riesgo
  // contra la autoridad de la campaña (Master, ya que createDiscount lo exige),
  // no contra actorRole. El chequeo de venta-bajo-costo NO se ve afectado por
  // esto — sigue exigiendo su propia razón de override, sin importar el origen.
  discountFromActiveCampaign?: boolean;
}) {
  try {
    return await prisma.$transaction(async (tx) => {
    const order = await tx.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId } });
    if (order.status !== SaleOrderStatus.DRAFT) throw new Error("ORDER_NOT_DRAFT");

    const product = await tx.product.findUniqueOrThrow({ where: { id: input.productId } });
    if (!product.isActive) throw new Error("PRODUCT_INACTIVE");

    const pricing = await getEffectiveProductPricing(tx, { branchId: order.branchId, productId: input.productId });
    if (input.unitPrice === undefined && pricing.effectivePrice === null) {
      throw new Error("PRODUCT_HAS_NO_BRANCH_PRICE");
    }
    const categoryPolicy = await resolvePolicyForProduct({ branchId: order.branchId, productId: input.productId });
    const commercialIntelligence = await buildCommercialIntelligenceForProduct({ branchId: order.branchId, productId: input.productId });
    const priceSource = input.unitPrice === undefined ? pricing.priceSource : "MANUAL";
    const quantity = new Prisma.Decimal(input.quantity);
    const unitPrice = input.unitPrice === undefined ? pricing.effectivePrice! : new Prisma.Decimal(input.unitPrice);
    const discountAmount = new Prisma.Decimal(input.discountAmount);
    const { netUnitPriceAfterDiscount, discountPercent } = computeDiscountAgainstCatalogPrice({
      catalogPrice: pricing.effectivePrice,
      unitPrice,
      discountAmount,
      quantity,
    });
    // Descuento de campaña activa -> la autoridad es quien creó/activó la
    // campaña (siempre Master, ver createDiscount), no el rol de quien vende.
    const discountPolicyRole = discountAuthorityRole({
      actorRole: input.actorRole,
      discountFromActiveCampaign: input.discountFromActiveCampaign,
      manualUnitPrice: input.unitPrice !== undefined,
    });
    const policy = validateDiscountForRole({
      role: discountPolicyRole,
      discountPercent,
      effectiveCost: pricing.effectiveCost,
      netUnitPriceAfterDiscount,
      overrideReason: input.overrideReason,
      categoryId: categoryPolicy.categoryId,
      categoryName: categoryPolicy.categoryName,
      categoryMaxDiscountPercent: categoryPolicy.categoryPolicy.maxDiscountPercent,
      commercialRecommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
      combinedClass: commercialIntelligence.combinedClass,
      riskLevel: commercialIntelligence.riskLevel,
    });

    if (!policy.allowed) {
      const error = new Error(policy.code);
      (error as any).details = {
        effectiveCost: pricing.effectiveCost === null ? null : Number(pricing.effectiveCost),
        netUnitPriceAfterDiscount: Number(netUnitPriceAfterDiscount),
      };
      throw attachAuditToError(error, {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_MUTATION_DENIED,
        entityType: "SaleOrder",
        entityId: input.saleOrderId,
        metadataJson: {
          reason: policy.code,
          productId: input.productId,
          effectiveCost: pricing.effectiveCost?.toString() ?? null,
          netUnitPriceAfterDiscount: netUnitPriceAfterDiscount.toString(),
          userRole: input.actorRole ?? null,
          discountFromActiveCampaign: Boolean(input.discountFromActiveCampaign),
          discountPolicyRole,
          overrideReason: input.overrideReason ?? null,
          priceSource: pricing.priceSource,
          costSource: pricing.costSource,
          discountPercent: discountPercent.toString(),
          roleMaxDiscountPercent: getMaxDiscountPercentForRole(discountPolicyRole),
          categoryMaxDiscountPercent: categoryPolicy.categoryPolicy.maxDiscountPercent,
          commercialRecommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
          effectiveMaxDiscountPercent: effectiveDiscountLimitForAudit({
            role: discountPolicyRole,
            categoryMaxDiscountPercent: categoryPolicy.categoryPolicy.maxDiscountPercent,
            commercialRecommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
          }),
          combinedClass: commercialIntelligence.combinedClass,
          riskLevel: commercialIntelligence.riskLevel,
          categoryId: categoryPolicy.categoryId,
          categoryName: categoryPolicy.categoryName,
        },
      });
    }

    const lineSubtotal = calculateLineSubtotal(quantity, unitPrice, discountAmount);
    const snapshots = saleLineCostSnapshot({
      quantity,
      lineSubtotal,
      effectiveCost: pricing.effectiveCost,
      costSource: pricing.costSource,
    });

    const line = await tx.saleOrderLine.create({
      data: {
        saleOrderId: input.saleOrderId,
        // Fase 3 (prompt-flujo-velocidad.md): branchId denormalizado desde
        // SaleOrder — branchProductScopeFilter lo filtra directo sin el join
        // SaleOrderLine->SaleOrder que pagaba antes cada búsqueda del POS.
        branchId: order.branchId,
        productId: input.productId,
        quantity,
        unitPrice,
        discountAmount,
        lineSubtotal,
        brand: await resolveLineBrand(tx, input.productId, input.brand),
        ...snapshots,
      },
    });

    const orderUpdated = await recalcOrderTotalsTx(tx, input.saleOrderId);

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_ADDED,
        entityType: "SaleOrderLine",
        entityId: line.id,
        metadataJson: {
          saleOrderId: input.saleOrderId,
          productId: input.productId,
          priceSource,
          standardSalePrice: pricing.standardSalePrice.toString(),
          branchPrice: pricing.branchPrice?.toString() ?? null,
          effectivePrice: pricing.effectivePrice?.toString() ?? null,
          effectiveCost: pricing.effectiveCost?.toString() ?? null,
          costSource: pricing.costSource,
          marginSnapshot: snapshots.marginSnapshot?.toString() ?? null,
          marginPercentSnapshot: snapshots.marginPercentSnapshot?.toString() ?? null,
          netUnitPriceAfterDiscount: netUnitPriceAfterDiscount.toString(),
          discountPercent: discountPercent.toString(),
          discountFromActiveCampaign: Boolean(input.discountFromActiveCampaign),
          discountPolicyRole,
          overrideReason: input.overrideReason ?? null,
          policyWarnings: policy.warnings,
          commercialIntelligence: {
            combinedClass: commercialIntelligence.combinedClass,
            riskLevel: commercialIntelligence.riskLevel,
            recommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
          },
        },
      },
    });

    return { line, order: orderUpdated };
    });
  } catch (error) {
    await writePendingAuditFromError(error);
    throw error;
  }
}

export async function updateSaleOrderLine(input: {
  saleOrderId: string;
  lineId: string;
  quantity?: number;
  unitPrice?: number;
  discountAmount?: number;
  discountPercent?: number;
  actorUserId: string;
  actorRole?: string;
  overrideReason?: string | null;
  /** Precio especial aprobado por Master (ver line-price-request.ts). */
  masterApproved?: boolean;
}) {
  try {
    return await prisma.$transaction(async (tx) => {
    const order = await tx.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId } });
    if (order.status !== SaleOrderStatus.DRAFT) throw new Error("ORDER_NOT_DRAFT");

    const existing = await tx.saleOrderLine.findFirst({
      where: { id: input.lineId, saleOrderId: input.saleOrderId },
    });

    if (!existing) {
      throw attachAuditToError(new Error("SALE_ORDER_LINE_NOT_FOUND"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_MUTATION_DENIED,
        entityType: "SaleOrderLine",
        entityId: input.lineId,
        metadataJson: {
          reason: "LINE_NOT_IN_ORDER",
          saleOrderId: input.saleOrderId,
        },
      });
    }

    const quantity = new Prisma.Decimal(input.quantity ?? existing.quantity);
    const unitPrice = new Prisma.Decimal(input.unitPrice ?? existing.unitPrice);
    const discountAmount = input.discountPercent !== undefined && input.discountAmount === undefined
      ? unitPrice.mul(quantity).mul(input.discountPercent).div(100)
      : input.discountAmount !== undefined
        ? new Prisma.Decimal(input.discountAmount)
        // Solo cambió la cantidad: el descuento guardado es un monto total de la
        // línea y se reescala (C$44 de campaña sobre 1 saco → C$88 sobre 2).
        : scaleDiscountToQuantity(existing.discountAmount, existing.quantity, quantity);
    const pricing = await getEffectiveProductPricing(tx, { branchId: order.branchId, productId: existing.productId });
    const categoryPolicy = await resolvePolicyForProduct({ branchId: order.branchId, productId: existing.productId });
    const commercialIntelligence = await buildCommercialIntelligenceForProduct({ branchId: order.branchId, productId: existing.productId });
    // Auditoría 2026-07-22 (ALTO Órdenes): ver addSaleOrderLine — mismo fix,
    // calcula el % de descuento contra el precio de catálogo real, no contra
    // un unitPrice que el caller puede fijar manualmente.
    const { netUnitPriceAfterDiscount, discountPercent } = computeDiscountAgainstCatalogPrice({
      catalogPrice: pricing.effectivePrice,
      unitPrice,
      discountAmount,
      quantity,
    });
    const policy = validateDiscountForRole({
      role: input.actorRole,
      discountPercent,
      effectiveCost: pricing.effectiveCost,
      netUnitPriceAfterDiscount,
      overrideReason: input.overrideReason,
      categoryId: categoryPolicy.categoryId,
      categoryName: categoryPolicy.categoryName,
      categoryMaxDiscountPercent: categoryPolicy.categoryPolicy.maxDiscountPercent,
      commercialRecommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
      combinedClass: commercialIntelligence.combinedClass,
      riskLevel: commercialIntelligence.riskLevel,
      masterApproved: input.masterApproved,
    });
    // Solo cambió la cantidad: el precio y el descuento ya pasaron la regla cuando
    // se pusieron (p. ej. un precio especial que aprobó Master) y el % no cambia.
    const quantityOnly = input.unitPrice === undefined && input.discountAmount === undefined && input.discountPercent === undefined;
    if (!policy.allowed && !quantityOnly) {
      const error = new Error(policy.code);
      (error as any).details = {
        effectiveCost: pricing.effectiveCost === null ? null : Number(pricing.effectiveCost),
        netUnitPriceAfterDiscount: Number(netUnitPriceAfterDiscount),
      };
      throw attachAuditToError(error, {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_MUTATION_DENIED,
        entityType: "SaleOrderLine",
        entityId: input.lineId,
        metadataJson: {
          reason: policy.code,
          effectiveCost: pricing.effectiveCost?.toString() ?? null,
          netUnitPriceAfterDiscount: netUnitPriceAfterDiscount.toString(),
          userRole: input.actorRole ?? null,
          overrideReason: input.overrideReason ?? null,
          priceSource: pricing.priceSource,
          costSource: pricing.costSource,
          discountPercent: discountPercent.toString(),
          roleMaxDiscountPercent: getMaxDiscountPercentForRole(input.actorRole),
          categoryMaxDiscountPercent: categoryPolicy.categoryPolicy.maxDiscountPercent,
          commercialRecommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
          effectiveMaxDiscountPercent: effectiveDiscountLimitForAudit({
            role: input.actorRole,
            categoryMaxDiscountPercent: categoryPolicy.categoryPolicy.maxDiscountPercent,
            commercialRecommendedMaxDiscountPercent: commercialIntelligence.recommendedMaxDiscountPercent,
          }),
          combinedClass: commercialIntelligence.combinedClass,
          riskLevel: commercialIntelligence.riskLevel,
          categoryId: categoryPolicy.categoryId,
          categoryName: categoryPolicy.categoryName,
        },
      });
    }

    const lineSubtotal = calculateLineSubtotal(quantity, unitPrice, discountAmount);
    const snapshots = saleLineCostSnapshot({
      quantity,
      lineSubtotal,
      effectiveCost: pricing.effectiveCost,
      costSource: pricing.costSource,
    });

    const updated = await tx.saleOrderLine.update({
      where: { id: existing.id },
      data: { quantity, unitPrice, discountAmount, lineSubtotal, ...snapshots },
    });

    const orderUpdated = await recalcOrderTotalsTx(tx, input.saleOrderId);

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_UPDATED,
        entityType: "SaleOrderLine",
        entityId: updated.id,
        metadataJson: {
          saleOrderId: input.saleOrderId,
          previous: {
            quantity: existing.quantity.toString(),
            unitPrice: existing.unitPrice.toString(),
            discountAmount: existing.discountAmount.toString(),
          },
          current: {
            quantity: updated.quantity.toString(),
            unitPrice: updated.unitPrice.toString(),
            discountAmount: updated.discountAmount.toString(),
            costSnapshot: updated.costSnapshot?.toString() ?? null,
            marginSnapshot: updated.marginSnapshot?.toString() ?? null,
            marginPercentSnapshot: updated.marginPercentSnapshot?.toString() ?? null,
            costSourceSnapshot: updated.costSourceSnapshot,
          },
        },
      },
    });

    return { line: updated, order: orderUpdated };
    });
  } catch (error) {
    await writePendingAuditFromError(error);
    throw error;
  }
}

export async function updateSaleOrderNotes(input: {
  saleOrderId: string;
  notes: string | null;
  actorUserId: string;
}) {
  const order = await prisma.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId } });
  if (order.status !== SaleOrderStatus.DRAFT) throw new Error("ORDER_NOT_DRAFT");
  return prisma.saleOrder.update({
    where: { id: input.saleOrderId },
    data: { notes: input.notes ?? null },
    select: { id: true, notes: true },
  });
}

export async function removeSaleOrderLine(input: { saleOrderId: string; lineId: string; actorUserId: string }) {
  try {
    return await prisma.$transaction(async (tx) => {
    const order = await tx.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId } });
    if (order.status !== SaleOrderStatus.DRAFT) throw new Error("ORDER_NOT_DRAFT");

    const deleted = await tx.saleOrderLine.deleteMany({
      where: { id: input.lineId, saleOrderId: input.saleOrderId },
    });

    if (deleted.count !== 1) {
      throw attachAuditToError(new Error("SALE_ORDER_LINE_NOT_FOUND"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_MUTATION_DENIED,
        entityType: "SaleOrderLine",
        entityId: input.lineId,
        metadataJson: {
          reason: "LINE_NOT_IN_ORDER",
          saleOrderId: input.saleOrderId,
          deletedCount: deleted.count,
        },
      });
    }

    const orderUpdated = await recalcOrderTotalsTx(tx, input.saleOrderId);

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_REMOVED,
        entityType: "SaleOrderLine",
        entityId: input.lineId,
        metadataJson: {
          saleOrderId: input.saleOrderId,
        },
      },
    });

    return orderUpdated;
    });
  } catch (error) {
    await writePendingAuditFromError(error);
    throw error;
  }
}

export async function submitSaleOrderToPendingPayment(input: {
  saleOrderId: string;
  actorUserId: string;
  requiresTransport?: boolean;
  transportAmount?: number;
  cuttingAmount?: number;
}) {
  try {
    return await prisma.$transaction(async (tx) => {
    const order = await tx.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId } });
    if (order.status !== SaleOrderStatus.DRAFT) {
      throw attachAuditToError(new Error("INVALID_TRANSITION"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_SUBMIT_DENIED,
        entityType: "SaleOrder",
        entityId: order.id,
        metadataJson: { reason: "INVALID_TRANSITION", currentStatus: order.status },
      });
    }

    const lines = await tx.saleOrderLine.findMany({ where: { saleOrderId: input.saleOrderId } });
    if (lines.length === 0) {
      throw attachAuditToError(new Error("ORDER_EMPTY"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_SUBMIT_DENIED,
        entityType: "SaleOrder",
        entityId: order.id,
        metadataJson: { reason: "ORDER_EMPTY" },
      });
    }

    // Una sola consulta batched para toda la orden (mismo patrón que submitDirectSale).
    const availabilityByProductId = await getSaleStockAvailabilityBatchTx(tx, {
      branchId: order.branchId,
      lines: lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
    });
    for (const line of lines) {
      const availability = availabilityByProductId.get(line.productId)!;
      if (!availability.ok) {
        throw attachAuditToError(new Error(availability.reason ?? "INSUFFICIENT_STOCK"), {
          actorUserId: input.actorUserId,
          branchId: order.branchId,
          module: "sales",
          action: SALE_AUDIT_EVENTS.ORDER_SUBMIT_DENIED,
          entityType: "SaleOrder",
          entityId: order.id,
          metadataJson: {
            reason: availability.reason ?? "INSUFFICIENT_STOCK",
            productId: line.productId,
            inventoryProductId: availability.inventoryProductId,
            stockMode: availability.stockMode,
            requestedQty: availability.requestedQuantity.toString(),
            requiredBaseQty: availability.requestedBaseQuantity.toString(),
            availableSaleQty: availability.availableSaleQuantity.toString(),
            availableBaseQty: availability.availableBaseQuantity.toString(),
            details: Object.fromEntries(
              Object.entries(availability.details).map(([key, value]) => [
                key,
                value instanceof Prisma.Decimal ? value.toString() : value ?? null,
              ]),
            ),
          },
        });
      }
    }

    const transportAmt = input.requiresTransport && typeof input.transportAmount === "number" && input.transportAmount > 0
      ? new Prisma.Decimal(input.transportAmount)
      : new Prisma.Decimal(0);
    const cuttingAmt = new Prisma.Decimal(input.cuttingAmount ?? 0);
    const totals = aggregateOrderTotals(
      lines.map((line) => ({ lineSubtotal: line.lineSubtotal, discountAmount: line.discountAmount })),
      transportAmt,
      cuttingAmt,
    );
    const updated = await tx.saleOrder.update({
      where: { id: input.saleOrderId },
      data: {
        ...totals,
        ...(typeof input.requiresTransport === "boolean" ? { requiresTransport: input.requiresTransport } : {}),
        transportAmount: transportAmt,
        cuttingAmount: cuttingAmt,
        status: SaleOrderStatus.PENDING_PAYMENT,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_SUBMITTED_PENDING_PAYMENT,
        entityType: "SaleOrder",
        entityId: order.id,
        metadataJson: typeof input.requiresTransport === "boolean"
          ? { requiresTransport: input.requiresTransport }
          : undefined,
      },
    });

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_STATUS_CHANGED,
        entityType: "SaleOrder",
        entityId: order.id,
        metadataJson: {
          previousStatus: order.status,
          currentStatus: updated.status,
        },
      },
    });

    return updated;
    });
  } catch (error) {
    await writePendingAuditFromError(error);
    throw error;
  }
}

/** Pura (sin DB) — aislada como export para poder probar los guards (PAYMENT_REFERENCE_REQUIRED, PAYMENT_BANK_ACCOUNT_REQUIRED, etc.) sin transacción. */
export function normalizeDirectSaleTenders(input: {
  amount: number;
  method: PaymentMethod;
  referenceNumber?: string | null;
  tenders?: Array<DirectSaleTenderInput & { usdRate?: number | null }>;
}) {
  const tenders = input.tenders?.length
    ? input.tenders
    : [{ method: input.method, amount: input.amount, referenceNumber: input.referenceNumber ?? null }];
  let total = new Prisma.Decimal(0);
  for (const tender of tenders) {
    const amount = new Prisma.Decimal(tender.amount);
    if (amount.lte(0)) throw new Error("INVALID_TENDER_AMOUNT");
    total = total.add(amount);
    if (tender.method === PaymentMethod.CASH) {
      const received = new Prisma.Decimal(tender.receivedAmount ?? tender.amount);
      const change = new Prisma.Decimal(tender.changeAmount ?? 0);
      if (received.lt(amount)) throw new Error("INVALID_CASH_RECEIVED_AMOUNT");
      if (!received.sub(amount).eq(change)) throw new Error("INVALID_CASH_CHANGE_AMOUNT");
    }
    if ((tender.method === PaymentMethod.CARD || tender.method === PaymentMethod.TRANSFER) && !tender.referenceNumber) {
      throw new Error("PAYMENT_REFERENCE_REQUIRED");
    }
    if (tender.method === PaymentMethod.TRANSFER && !tender.bankAccountId) {
      throw new Error("PAYMENT_BANK_ACCOUNT_REQUIRED");
    }
  }

  return {
    tenders,
    total,
    method: tenders.length > 1 ? PaymentMethod.MIXED : tenders[0].method,
    referenceNumber: tenders.length === 1 ? tenders[0].referenceNumber ?? input.referenceNumber ?? null : input.referenceNumber ?? null,
  };
}

/**
 * Orden determinista de bloqueo de InventoryBalance para el cierre de venta.
 * Extraída como función pura (testeable sin fake-tx ni DB real) porque el
 * hecho de que sea determinista es justo lo que evita el deadlock: dos
 * ventas concurrentes que comparten productos pero los tienen en líneas en
 * orden distinto (ej. venta A: [clavo, martillo], venta B: [martillo,
 * clavo]) deben pedir el lock FOR UPDATE en el MISMO orden global — si no,
 * Postgres puede terminar con A esperando el lock que B tiene y B esperando
 * el que A tiene (deadlock cruzado 40P01).
 */
export function computeInventoryLockProductIds(productIds: string[]): string[] {
  return [...new Set(productIds)].sort();
}

/**
 * Direct sale V2-compatible path: the seller submits and collects in one step
 * when branch workflow and cash-session operator rules allow it.
 */
export async function submitDirectSale(input: {
  saleOrderId: string;
  actorUserId: string;
  cashSessionId: string;
  method: PaymentMethod;
  requiresTransport?: boolean;
  transportAmount?: number;
  /** Servicio de corte de madera, monto total por venta. */
  cuttingAmount?: number;
  referenceNumber?: string | null;
  tenders?: DirectSaleTenderInput[];
  /** Solo si va al crédito: el cliente elegido o uno nuevo. */
  credit?: CreditCustomerInput | null;
  /** El cliente retira el material después: la venta queda pendiente de entrega. */
  pickupLater?: boolean;
  /** Factura con retención: % que retiene el cliente (sube cada producto). */
  retentionPercent?: number | null;
  /** Al crédito: el cliente se llevó este efectivo en vez de parte del producto. Sale de la gaveta. */
  cashHandedAmount?: number | null;
  /** De qué líneas y qué cantidad fue en efectivo: esa parte no sale del inventario. */
  cashHandedLines?: Array<{ lineId: string; quantity: number }> | null;
}) {
  const cashHanded = input.cashHandedAmount && input.cashHandedAmount > 0 ? new Prisma.Decimal(input.cashHandedAmount) : null;
  const branchConfig = await getBranchModuleConfig(
    (await prisma.saleOrder.findUniqueOrThrow({ where: { id: input.saleOrderId }, select: { branchId: true } })).branchId,
  );

  if (branchConfig.paymentWorkflowMode === "QUEUE_ONLY" || !branchConfig.allowSellerDirectPayment) {
    throw new Error("DIRECT_PAYMENT_DISABLED");
  }

  try {
    return await prisma.$transaction(async (tx) => {
    const order = await tx.saleOrder.findUniqueOrThrow({
      where: { id: input.saleOrderId },
      include: { lines: true, payments: true },
    });

    if (order.status !== SaleOrderStatus.DRAFT) throw new Error("ORDER_NOT_DRAFT");
    if (order.lines.length === 0) throw new Error("ORDER_EMPTY");

    // Cuánto de cada línea se llevó en efectivo: eso no sale del inventario, lo demás sí.
    const cashQtyByLine = new Map<string, Prisma.Decimal>();
    for (const c of input.cashHandedLines ?? []) {
      const line = order.lines.find((l) => l.id === c.lineId);
      const qty = new Prisma.Decimal(c.quantity);
      if (!line || qty.lte(0) || qty.gt(line.quantity)) throw new Error("VALIDATION_ERROR: La cantidad en efectivo no puede ser más de lo que lleva esa línea.");
      cashQtyByLine.set(line.id, qty);
    }
    if (Boolean(cashHanded) !== cashQtyByLine.size > 0) throw new Error("VALIDATION_ERROR: Marca qué productos se llevó en efectivo y cuánto efectivo se le dio.");
    const stockLines = order.lines
      .map((line) => ({ productId: line.productId, quantity: line.quantity.sub(cashQtyByLine.get(line.id) ?? 0) }))
      .filter((line) => line.quantity.gt(0));

    // Bloqueo por lote en una sola consulta (antes: un SELECT...FOR UPDATE
    // por producto — una venta de 10 líneas pagaba 10 round-trips solo para
    // bloquear). El ORDER BY no es cosmético: toda transacción que compita
    // por los mismos productos debe pedir el lock en el MISMO orden
    // determinista o dos ventas concurrentes con productos cruzados pueden
    // deadlockearse (A bloquea 1→2 mientras B bloquea 2→1). uniqueProductIds
    // ya viene ordenado; el ORDER BY del SQL refuerza ese mismo orden dentro
    // de la propia consulta batched.
    const uniqueProductIds = computeInventoryLockProductIds(order.lines.map((line) => line.productId));
    if (uniqueProductIds.length > 0) {
      await tx.$queryRaw`
        SELECT id
        FROM "InventoryBalance"
        WHERE "branchId" = ${order.branchId}
          AND "productId" = ANY(ARRAY[${Prisma.join(uniqueProductIds)}])
        ORDER BY "productId"
        FOR UPDATE
      `;
    }

    // Verify stock (locked balances) — una sola consulta batched para toda
    // la orden en vez de una por línea (getSaleStockAvailabilityBatchTx).
    const availabilityByProductId = await getSaleStockAvailabilityBatchTx(tx, {
      branchId: order.branchId,
      lines: stockLines,
    });
    // Lo que se llevó en efectivo no sale de la sucursal: de eso no hace falta que haya existencia.
    for (const line of stockLines) {
      const availability = availabilityByProductId.get(line.productId);
      if (!availability || !availability.ok) throw new Error(availability?.reason ?? "INSUFFICIENT_STOCK");
    }

    // Calculate totals
    const transportAmt = input.requiresTransport && typeof input.transportAmount === "number" && input.transportAmount > 0
      ? new Prisma.Decimal(input.transportAmount)
      : new Prisma.Decimal(0);
    const cuttingAmt = new Prisma.Decimal(input.cuttingAmount ?? 0);
    // Factura con retención: sube los productos antes de sumar la orden.
    const retention = await prepareRetentionTx(tx, { saleOrderId: order.id, percent: input.retentionPercent, transportAmount: transportAmt, cuttingAmount: cuttingAmt, creditCustomerId: input.credit?.customerId, tenders: input.tenders ?? [] });
    const totalsLines = retention ? await tx.saleOrderLine.findMany({ where: { saleOrderId: order.id } }) : order.lines;
    const totals = aggregateOrderTotals(
      totalsLines.map((line) => ({ lineSubtotal: line.lineSubtotal, discountAmount: line.discountAmount })),
      transportAmt,
      cuttingAmt,
    );
    const grandTotal = totals.grandTotal;

    // Validate explicit cash session (no fallback to first active box/session)
    const session = await tx.cashSession.findUnique({
      where: { id: input.cashSessionId },
      include: { physicalCashBox: true, operationalDay: true },
    });
    if (!session) throw new Error("INVALID_CASH_SESSION");
    if (session.status === CashSessionStatus.AUTO_CLOSED_PENDING_REVIEW) {
      throw attachAuditToError(new Error("CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: "PAYMENT_BLOCKED_AUTO_CLOSED_SESSION",
        entityType: "CashSession",
        entityId: session.id,
        metadataJson: { saleOrderId: order.id, status: session.status },
      });
    }
    if (session.status !== CashSessionStatus.OPEN || !session.activeSessionKey) {
      throw attachAuditToError(new Error("CASH_SESSION_NOT_OPEN"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: "PAYMENT_BLOCKED_NO_OPEN_CASH_SESSION",
        entityType: "CashSession",
        entityId: session.id,
        metadataJson: { saleOrderId: order.id, status: session.status, hasActiveSessionKey: Boolean(session.activeSessionKey) },
      });
    }
    // Defensivo, no una compuerta del día operativo: si la sesión sigue OPEN
    // (ya verificado arriba), su día por construcción debería seguir ACTIVE —
    // sweepDayToAwaitingReviewTx siempre cierra las cajas OPEN de un día antes
    // de barrerlo. Esto solo atrapa una corrupción de datos real.
    if (!session.operationalDay || session.operationalDay.lifecycle !== "ACTIVE") {
      throw attachAuditToError(new Error("OPERATIONAL_DAY_NOT_ACTIVE"), {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: "PAYMENT_BLOCKED_OPERATIONAL_DAY_NOT_ACTIVE",
        entityType: "OperationalDay",
        entityId: session.operationalDayId ?? order.branchId,
        metadataJson: { saleOrderId: order.id, operationalDayId: session.operationalDayId, lifecycle: session.operationalDay?.lifecycle ?? null },
      });
    }
    if (!session.physicalCashBox?.isActive) throw new Error("CASH_BOX_INACTIVE");
    if (session.physicalCashBox.branchId !== order.branchId) throw new Error("CASH_BOX_BRANCH_MISMATCH");
    if (!(await userCanOperateCashSessionTx(tx, {
      cashSessionId: session.id,
      userId: input.actorUserId,
      branchId: order.branchId,
      sale: true,
    }))) {
      throw new Error("CASH_SESSION_OPERATOR_REQUIRED");
    }

    // Deduct inventory (same locked balances) — solo lo que de verdad salió, no lo que se llevó en efectivo.
    for (const line of stockLines) {
      await consumeSharedStockForSaleTx(tx, {
        branchId: order.branchId,
        productId: line.productId,
        quantity: Number(line.quantity),
        userId: input.actorUserId,
        saleOrderId: order.id,
        referenceType: "DIRECT_SALE",
        referenceId: order.id,
        notes: `Venta directa orden ${order.orderNumber}`,
      });
    }

    const now = new Date();
    // Si todo fue en efectivo no hay nada que despachar.
    const waitsDispatch = stockLines.length > 0 && (branchConfig.enableDispatch || Boolean(input.pickupLater));
    const finalStatus = waitsDispatch ? SaleOrderStatus.DISPATCH_PENDING : SaleOrderStatus.DISPATCHED;

    // Update order
    let updatedOrder = await tx.saleOrder.update({
      where: { id: order.id },
      data: {
        ...totals,
        ...(typeof input.requiresTransport === "boolean" ? { requiresTransport: input.requiresTransport } : {}),
        transportAmount: transportAmt,
        cuttingAmount: cuttingAmt,
        status: finalStatus,
      },
    });

    const usdRate = input.tenders?.some((t) => t.receivedUsdAmount != null) ? await getLatestUsdToNioRate() : null;
    const tenderSummary = normalizeDirectSaleTenders({
      amount: Number(grandTotal),
      method: input.method,
      referenceNumber: input.referenceNumber,
      tenders: input.tenders && resolveUsdTenders(input.tenders, usdRate),
    });
    if (!tenderSummary.total.eq(grandTotal)) throw new Error("INVALID_PAYMENT_AMOUNT");

    // Con tarjeta el cliente pierde el 6% de descuento de contado (mismo criterio que postSaleOrderPayment).
    const cardPrice = await applyCardPriceTx(tx, { saleOrderId: order.id, tenders: tenderSummary.tenders, retentionPercent: input.retentionPercent, grandTotal, transportAmount: transportAmt, cuttingAmount: cuttingAmt });
    let chargedAmount = cardPrice.grandTotal.add(cardPrice.extra);
    let chargedTenders = cardPrice.tenders;
    // Al crédito: el cliente paga además su recargo % (perfil de crédito).
    let creditSurcharge = new Prisma.Decimal(0);
    let creditCustomerName: string | null = null;
    if (assertCreditTenders(tenderSummary.tenders)) {
      const prepared = await prepareCreditSaleTx(tx, { saleOrderId: order.id, amount: Number(chargedAmount.sub(retention?.retentionAmount ?? 0)), credit: input.credit, surchargeApplied: retention?.creditSurcharge });
      creditSurcharge = prepared.surcharge;
      creditCustomerName = prepared.customer.displayName;
      chargedAmount = chargedAmount.add(creditSurcharge);
      chargedTenders = addCreditSurcharge(chargedTenders, creditSurcharge);
    }
    if (!chargedAmount.eq(grandTotal)) {
      updatedOrder = await tx.saleOrder.update({ where: { id: order.id }, data: { cardPriceAmount: cardPrice.extra, creditSurchargeAmount: creditSurcharge, grandTotal: chargedAmount } });
    }

    // El cliente de crédito se llevó efectivo en vez del producto: queda debiendo el precio
    // anotado, el efectivo sale de la gaveta y ese efectivo es el costo de la venta.
    if (cashHanded) {
      if (creditCustomerName === null) throw new Error("VALIDATION_ERROR: Entregar efectivo en vez del producto solo va en ventas al crédito.");
      updatedOrder = await tx.saleOrder.update({ where: { id: order.id }, data: { cashHandedAmount: cashHanded } });
      // Se leen de nuevo: el recargo de crédito o la retención ya subieron el precio de las líneas.
      const soldLines = (await tx.saleOrderLine.findMany({ where: { id: { in: [...cashQtyByLine.keys()] } }, select: { id: true, quantity: true, lineSubtotal: true, costSnapshot: true, costSourceSnapshot: true } }))
        .map((line) => ({ ...line, cashQuantity: cashQtyByLine.get(line.id)! }));
      const { cashValue, unitCosts } = cashHandedLineCosts(soldLines, cashHanded);
      if (cashHanded.gt(cashValue.add("0.005"))) {
        throw new Error(`VALIDATION_ERROR: El efectivo entregado no puede ser más que el precio de lo que se llevó en efectivo (C$${cashValue.toFixed(2)}).`);
      }
      for (const line of soldLines) {
        const unitCost = unitCosts.get(line.id) ?? null;
        const allCash = line.cashQuantity.gte(line.quantity);
        await tx.saleOrderLine.update({
          where: { id: line.id },
          data: {
            cashHandedQuantity: line.cashQuantity,
            ...(unitCost ? saleLineCostSnapshot({ quantity: line.quantity, lineSubtotal: line.lineSubtotal, effectiveCost: unitCost, costSource: allCash ? "CASH_HANDED" : line.costSourceSnapshot ?? "CASH_HANDED" }) : {}),
          },
        });
      }
      // CASH_OUT ya revisado: es una salida de la gaveta pero no un gasto, no debe salir en "retiros sin clasificar".
      await tx.cashMovement.create({
        data: {
          cashSessionId: session.id,
          type: CashMovementType.CASH_OUT,
          amount: cashHanded,
          reason: `Efectivo entregado a ${creditCustomerName} en vez de producto · ${order.orderNumber} (al crédito)`.slice(0, 200),
          createdByUserId: input.actorUserId,
          reviewedAt: new Date(),
          reviewedByUserId: input.actorUserId,
          reviewNote: "Efectivo entregado a cliente de crédito: no es gasto, es el costo de esa venta.",
        },
      });
      await syncCashSessionSnapshotTx(tx, session.id);
    }

    // El cobro es del día de la caja que recibe el dinero (ver postSaleOrderPayment).
    const directSaleOperationalDayId = session.operationalDayId ?? order.operationalDayId ?? null;

    // Create payment
    const payment = await tx.payment.create({
      data: {
        saleOrderId: order.id,
        cashSessionId: session.id,
        operationalDayId: directSaleOperationalDayId,
        receivedByUserId: input.actorUserId,
        method: tenderSummary.method,
        status: PaymentStatus.POSTED,
        amount: chargedAmount,
        referenceNumber: tenderSummary.referenceNumber,
        paidAt: now,
        postedAt: now,
        createdAt: now,
      },
    });
    await tx.paymentTender.createMany({
      data: chargedTenders.map((tender) => ({
        paymentId: payment.id,
        operationalDayId: directSaleOperationalDayId,
        method: tender.method,
        amount: new Prisma.Decimal(tender.amount),
        receivedAmount: tender.receivedAmount === null || tender.receivedAmount === undefined ? null : new Prisma.Decimal(tender.receivedAmount),
        changeAmount: tender.changeAmount === null || tender.changeAmount === undefined ? null : new Prisma.Decimal(tender.changeAmount),
        referenceNumber: tender.referenceNumber ?? null,
        bankAccountId: tender.method === PaymentMethod.TRANSFER ? tender.bankAccountId ?? null : null,
        receivedUsdAmount: "receivedUsdAmount" in tender && tender.receivedUsdAmount != null ? new Prisma.Decimal(tender.receivedUsdAmount) : null,
        usdRate: "usdRate" in tender && tender.usdRate != null ? new Prisma.Decimal(tender.usdRate) : null,
      })),
    });
    await bumpBankAccountUsageTx(tx, tenderSummary.tenders.filter((t) => t.method === PaymentMethod.TRANSFER).map((t) => t.bankAccountId));
    const createdTenders = await tx.paymentTender.findMany({ where: { paymentId: payment.id }, select: { id: true, method: true, amount: true, bankAccountId: true } });
    await recordSaleTenderEntriesTx(tx, { tenders: createdTenders, occurredAt: now, createdByUserId: input.actorUserId });

    // Auto-dispatch if dispatch module is also disabled
    if (!waitsDispatch) {
      await tx.dispatchTicket.create({
        data: {
          saleOrderId: order.id,
          branchId: order.branchId,
          status: DispatchStatus.DISPATCHED,
          preparedByUserId: input.actorUserId,
          dispatchedByUserId: input.actorUserId,
          dispatchedAt: now,
          notes: "Venta directa - despacho automatico",
        },
      });
    }

    // Auto-create transport if requiresTransport=true
    const effectiveRequiresTransport = input.requiresTransport ?? order.requiresTransport;
    if (effectiveRequiresTransport && Number(transportAmt) > 0) {
      const orderWithCustomer = await tx.saleOrder.findUniqueOrThrow({
        where: { id: order.id },
        include: { customer: { select: { displayName: true, legalName: true } } },
      });
      await ensureTransportServiceForOrderTx(tx, {
        saleOrderId: order.id,
        branchId: order.branchId,
        createdByUserId: input.actorUserId,
        customerName: resolveTransportCustomerName(orderWithCustomer.customer),
        price: Number(transportAmt),
        reference: order.orderNumber,
        notes: "Transporte creado automaticamente en venta directa",
        delivered: !waitsDispatch,
      });
    }

    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        branchId: order.branchId,
        module: "sales",
        action: "DIRECT_SALE_COMPLETED",
        entityType: "SaleOrder",
        entityId: order.id,
        metadataJson: {
          method: input.method,
          tenders: tenderSummary.tenders,
          amount: grandTotal.toString(),
          autoDispatched: !waitsDispatch,
          ...(cashHanded ? { cashHandedAmount: cashHanded.toString(), cashHandedLines: input.cashHandedLines } : {}),
        },
      },
    });
    await refreshOperationalDaySummaryTx(tx, session.operationalDayId);

    return updatedOrder;
    });
  } catch (error) {
    await writePendingAuditFromError(error);
    throw error;
  }
}

/* ──────────────────────────────────────────────────────────────────────── */
/* Anulación de facturas / órdenes (Centro de Comando — rol master)          */
/* ──────────────────────────────────────────────────────────────────────── */

/**
 * Estados de orden que pueden anularse desde el Centro de Comando.
 * - DRAFT no se incluye (es un borrador, no una venta confirmada).
 * - CANCELLED y los estados de devolución (RETURN_*) no son anulables.
 */
const CANCELLABLE_SALE_ORDER_STATUSES: SaleOrderStatus[] = [
  SaleOrderStatus.PENDING_PAYMENT,
  SaleOrderStatus.PAID,
  SaleOrderStatus.DISPATCH_PENDING,
  SaleOrderStatus.DISPATCHED,
];

/** Indica si una orden, según su estado, puede anularse. */
function isSaleOrderCancellable(status: SaleOrderStatus): boolean {
  return CANCELLABLE_SALE_ORDER_STATUSES.includes(status);
}

/**
 * prompt-pendientes-2026-09.md Fase 3 — misma lista que gobierna
 * requestSaleReturn (sales-returns/service.ts). Vive acá y no al revés
 * porque sales-returns/service.ts YA importa de este módulo
 * (cancelSaleOrderTx); importar en la otra dirección crearía un ciclo.
 */
const RETURNABLE_SALE_ORDER_STATUSES: SaleOrderStatus[] = [
  SaleOrderStatus.PAID,
  SaleOrderStatus.DISPATCH_PENDING,
  SaleOrderStatus.DISPATCHED,
];

/** Indica si una orden, según su estado, puede tener una devolución solicitada. */
export function isSaleOrderReturnable(status: SaleOrderStatus): boolean {
  return RETURNABLE_SALE_ORDER_STATUSES.includes(status);
}

/**
 * prompt-historial-sucursal.md Fase 1 — decisión de acceso que comparten
 * GET /api/sales/order-history (403 en false) y su /[id] (404 en false, para
 * no revelar que existe una orden de otra sucursal). Master siempre pasa;
 * el resto necesita SALES_VIEW en la sucursal de la orden/consulta.
 * Extraída para poder testearla sin montar un Request/Response de Next.js
 * (no hay ese patrón en el repo) — canInBranch/isMaster ya están cubiertos
 * en rbac/cross-branch-access.test.ts, esto solo fija la combinación.
 */
export function canViewSalesHistoryForBranch(isMasterSession: boolean, hasBranchCapability: boolean): boolean {
  return isMasterSession || hasBranchCapability;
}

/**
 * Lista las órdenes/facturas para la gestión desde el Centro de Comando.
 * Por defecto devuelve las del día (Managua). Permite filtrar por sucursal y
 * por fecha (YYYY-MM-DD). Marca cuáles pueden anularse.
 */
const LIST_SALE_ORDERS_FOR_MANAGEMENT_PAGE_SIZE = 300;

export async function listSaleOrdersForManagement(params: {
  branchId?: string | null;
  date?: string | null;
  includeAllBranches: boolean;
  status?: string | null;
  search?: string | null;
  page?: number;
}) {
  // Fecha inválida = hoy (como antes); la ventana es la misma de Día Operativo.
  const { start, end } = getOperationalWindowForManaguaDate(/^\d{4}-\d{2}-\d{2}$/.test(params.date ?? "") ? params.date : null);
  const where: Prisma.SaleOrderWhereInput = {
    status: params.status
      ? (params.status as SaleOrderStatus)
      : { not: SaleOrderStatus.DRAFT },
    OR: [
      { payments: { some: { status: PaymentStatus.POSTED, paidAt: { gte: start, lt: end } } } },
      { manualInvoiceRegisteredAt: { gte: start, lt: end } },
      { deliveryOrderIssuedAt: { gte: start, lt: end } },
      { updatedAt: { gte: start, lt: end } },
      { createdAt: { gte: start, lt: end } },
    ],
  };
  if (params.branchId) {
    where.branchId = params.branchId;
  }
  if (params.search?.trim()) {
    const s = params.search.trim();
    where.AND = [
      {
        OR: [
          { orderNumber: { contains: s, mode: "insensitive" } },
          { deliveryOrderNumber: { contains: s, mode: "insensitive" } },
          { customer: { displayName: { contains: s, mode: "insensitive" } } },
          { customer: { legalName: { contains: s, mode: "insensitive" } } },
          { createdBy: { fullName: { contains: s, mode: "insensitive" } } },
        ],
      },
    ];
  }

  const page = clampListPage(params.page);
  const skip = (page - 1) * LIST_SALE_ORDERS_FOR_MANAGEMENT_PAGE_SIZE;

  const [orders, total] = await Promise.all([
    prisma.saleOrder.findMany({
      where,
      select: {
        id: true,
        orderNumber: true,
        status: true,
        grandTotal: true,
        createdAt: true,
        updatedAt: true,
        notes: true,
        requiresTransport: true,
        transportAmount: true,
        cuttingAmount: true,
        deliveryOrderNumber: true,
        deliveryOrderIssuedAt: true,
        documentMode: true,
        requiresManualInvoice: true,
        manualInvoiceSeries: true,
        manualInvoiceNumber: true,
        manualInvoiceStatus: true,
        manualInvoiceRegisteredAt: true,
        manualInvoiceCustomerName: true,
        manualInvoiceCustomerRuc: true,
        branch: { select: { id: true, code: true, name: true } },
        customer: { select: { displayName: true, legalName: true } },
        createdBy: { select: { id: true, username: true, fullName: true } },
        payments: {
          where: { status: PaymentStatus.POSTED },
          select: { paidAt: true, status: true, method: true },
          orderBy: { paidAt: "desc" },
          take: 1,
        },
        _count: { select: { lines: true } },
      },
      orderBy: { updatedAt: "desc" },
      skip,
      take: LIST_SALE_ORDERS_FOR_MANAGEMENT_PAGE_SIZE,
    }),
    prisma.saleOrder.count({ where }),
  ]);

  const mapped = orders
    .map((o) => {
      const latestPayment = o.payments[0] ?? null;
      const commercialDate =
        latestPayment?.paidAt ??
        o.manualInvoiceRegisteredAt ??
        o.deliveryOrderIssuedAt ??
        o.updatedAt ??
        o.createdAt;
      return {
        id: o.id,
        orderNumber: o.orderNumber,
        deliveryOrderNumber: o.deliveryOrderNumber,
        deliveryOrderIssuedAt: o.deliveryOrderIssuedAt?.toISOString() ?? null,
        documentMode: o.documentMode,
        requiresTransport: o.requiresTransport,
        transportAmount: Number(o.transportAmount),
        cuttingAmount: Number(o.cuttingAmount),
        requiresManualInvoice: o.requiresManualInvoice,
        manualInvoiceSeries: o.manualInvoiceSeries,
        manualInvoiceNumber: o.manualInvoiceNumber,
        manualInvoiceStatus: o.manualInvoiceStatus,
        manualInvoiceRegisteredAt: o.manualInvoiceRegisteredAt?.toISOString() ?? null,
        manualInvoiceCustomerName: o.manualInvoiceCustomerName,
        manualInvoiceCustomerRuc: o.manualInvoiceCustomerRuc,
        latestPaymentAt: latestPayment?.paidAt.toISOString() ?? null,
        paymentStatus: latestPayment?.status ?? (o.status === SaleOrderStatus.PENDING_PAYMENT ? "PENDING_PAYMENT" : null),
        paymentMethod: latestPayment?.method ?? null,
        commercialDate: commercialDate.toISOString(),
        status: o.status,
        grandTotal: Number(o.grandTotal),
        createdAt: o.createdAt.toISOString(),
        branch: o.branch,
        customerName: o.customer?.displayName ?? o.customer?.legalName ?? null,
        createdByName: o.createdBy?.fullName ?? o.createdBy?.username ?? null,
        linesCount: o._count.lines,
        cancellable: isSaleOrderCancellable(o.status),
      };
    })
    .sort((a, b) => new Date(b.commercialDate).getTime() - new Date(a.commercialDate).getTime());

  return { orders: mapped, hasMore: skip + orders.length < total, total, page };
}

/**
 * Suma el CASH tenderizado de pagos POSTED de una anulación, agrupado por
 * sesión de caja. Pura, sin DB — separada de cancelSaleOrderTx (que sí
 * necesita un `tx` real) para poder probar que la acumulación es exacta:
 * mismo patrón que aggregateOrderTotals (totals.ts), Prisma.Decimal en vez
 * de number porque sumar varios tenders en punto flotante puede arrastrar
 * error de redondeo (0.1 + 0.2 !== 0.3 en JS).
 */
export function sumCashTendersBySession(
  cashTendersByPayment: Array<{ paymentId: string; amount: Prisma.Decimal }>,
  paymentSessionById: Map<string, string>,
): Map<string, Prisma.Decimal> {
  const cashBySession = new Map<string, Prisma.Decimal>();
  for (const tender of cashTendersByPayment) {
    const sessionId = paymentSessionById.get(tender.paymentId);
    if (!sessionId) continue;
    cashBySession.set(sessionId, (cashBySession.get(sessionId) ?? new Prisma.Decimal(0)).plus(tender.amount));
  }
  return cashBySession;
}

/**
 * Core transaccional de la anulación de orden. Acepta un TransactionClient
 * para poder ser llamado tanto desde cancelSaleOrder (tx propia) como desde
 * executeSaleCancellation (tx única que engloba todo el flujo de anulación).
 *
 * No abre transacción. El caller es responsable de proveer `tx`.
 */
export async function cancelSaleOrderTx(
  tx: Prisma.TransactionClient,
  input: { orderId: string; actorUserId: string; reason: string; cashRefundHandling?: CashRefundHandling | null },
) {
  // prompt-seguridad-basica.md Fase 1, hallazgo del barrido src/modules — el
  // cancel DIRECTO de Master (sin pasar por SaleCancellation/approval) no
  // tenía ningún lock ni CAS: un doble click revertía inventario y anulaba
  // pagos dos veces. executeSaleCancellation (sales-returns/service.ts) ya
  // serializa a nivel de SaleCancellation.status, pero este path directo no
  // tenía protección propia. El lock serializa ambos callers por igual.
  await tx.$queryRaw`SELECT id FROM "SaleOrder" WHERE id = ${input.orderId} FOR UPDATE`;

  const order = await tx.saleOrder.findUnique({
    where: { id: input.orderId },
    include: {
      lines: true,
      payments: true,
      branch: { select: { id: true, code: true, name: true } },
    },
  });
  if (!order) throw new Error("NOT_FOUND");
  if (order.status === SaleOrderStatus.CANCELLED) {
    throw new Error("INVALID_INPUT: La orden ya está anulada.");
  }
  // Al crédito con abonos: ese dinero ya entró a una caja o banco y anular lo dejaría suelto.
  if ((await tx.customerCreditCollection.count({ where: { saleOrderId: order.id } })) > 0) {
    throw new Error("INVALID_INPUT: Esta factura al crédito ya tiene abonos: no se puede anular.");
  }
  if (!isSaleOrderCancellable(order.status)) {
    throw new Error(`INVALID_INPUT: No se puede anular una orden en estado ${order.status}.`);
  }

  // ── 1) Reversión de inventario ───────────────────────────────────────
  // Fusión de Inventario v2, Fase 1.2: la reversión filtraba movementType
  // "SALE_OUT" EXACTO — pero createInventoryMovementTx graba la venta de un
  // producto con empaque como PACKAGE_SALE_OUT/LOOSE_UNIT_SALE_OUT, nunca
  // como SALE_OUT literal. Cancelar la venta de un producto con cajas/sueltas
  // no encontraba NADA que revertir: el stock quedaba permanentemente
  // descuadrado, no solo mal repartido entre cajas y sueltas.
  const saleOutMovements = await tx.inventoryMovement.findMany({
    where: {
      referenceId: order.id,
      movementType: { in: [InventoryMovementType.SALE_OUT, "PACKAGE_SALE_OUT", "LOOSE_UNIT_SALE_OUT"] },
    },
  });
  const alreadyReversed = await tx.inventoryMovement.count({
    where: {
      referenceId: order.id,
      movementType: InventoryMovementType.RETURN_IN,
      referenceType: "SALE_CANCELLATION",
    },
  });

  const inventoryReversals: { movementId: string; productId: string; quantity: number }[] = [];
  if (alreadyReversed === 0) {
    for (const mv of saleOutMovements) {
      const qty = Number(mv.quantity);
      const cost = Number(mv.unitCost);
      if (qty <= 0) continue;

      // Auditoría (Fase 1.2, Fusión de Inventario v2): revertir "a ciegas"
      // (cantidad/costo brutos, sin composición) hacía que paquetes vendidos
      // regresaran como sueltas — corrompiendo la composición para siempre.
      // Se restaura el delta EXACTO que la venta registró en su PROPIO
      // movimiento (closedPackageBefore/After, looseUnitBefore/After) vía
      // composition: EXPLICIT — funciona igual para venta de paquete, de
      // suelta, o sin fusión (closedDelta=0). Las aperturas automáticas
      // asociadas (PACKAGE_AUTO_OPENED) NO se deshacen — la caja ya se abrió
      // físicamente — así que la reversión devuelve la composición
      // POST-apertura, no la anterior a la venta.
      const closedDelta = mv.closedPackageBefore !== null && mv.closedPackageAfter !== null
        ? mv.closedPackageBefore.sub(mv.closedPackageAfter)
        : new Prisma.Decimal(0);
      const looseDelta = mv.looseUnitBefore !== null && mv.looseUnitAfter !== null
        ? mv.looseUnitBefore.sub(mv.looseUnitAfter)
        : mv.quantity;

      const res = await createInventoryMovementTx(tx, {
        actorUserId: input.actorUserId,
        branchId: mv.branchId,
        productId: mv.productId,
        movementType: InventoryMovementType.RETURN_IN,
        quantity: qty,
        unitCost: cost,
        referenceType: "SALE_CANCELLATION",
        referenceId: order.id,
        notes: cost > 0
          ? `Reversión por anulación de orden ${order.orderNumber}`
          : `Reversión (costo 0) por anulación de orden ${order.orderNumber}`,
        composition: { kind: "EXPLICIT", closedDelta, looseDelta },
      });
      inventoryReversals.push({ movementId: res.movement.id, productId: mv.productId, quantity: qty });
    }
  }

  // ── 2) Anulación de pagos POSTED + manejo del efectivo ───────────────
  // La porción CASH del pago se resuelve ANTES de anular: si la caja sigue
  // abierta, el operador debe declarar qué pasó físicamente con el efectivo
  // (cashRefundHandling); si falta, se aborta sin efectos. Ver la política y
  // la aritmética en cancellation-cash-policy.ts.
  const postedPayments = order.payments.filter((p) => p.status === PaymentStatus.POSTED);
  const cashTendersByPayment = postedPayments.length
    ? await tx.paymentTender.findMany({
        where: { paymentId: { in: postedPayments.map((p) => p.id) }, method: PaymentMethod.CASH },
        select: { paymentId: true, amount: true },
      })
    : [];
  const paymentSessionById = new Map(postedPayments.map((p) => [p.id, p.cashSessionId]));
  const cashBySession = sumCashTendersBySession(cashTendersByPayment, paymentSessionById);

  const cashHandlingResults: Array<{
    cashSessionId: string;
    cashTenderTotal: number;
    cashRefundHandling: string;
    cashMovementIds?: string[];
    brainDecisionId?: string;
  }> = [];
  const sessionPlans: Array<{ cashSessionId: string; cashAmount: number; action: string }> = [];
  for (const [cashSessionId, cashAmountDecimal] of cashBySession) {
    const session = await tx.cashSession.findUniqueOrThrow({
      where: { id: cashSessionId },
      select: { status: true },
    });
    // resolveCancellationCashPlan espera number en su firma
    // (cancellation-cash-policy.ts, sin tocar) — la conversión pasa acá,
    // una sola vez, ya con la suma exacta hecha en Decimal arriba.
    const cashAmount = cashAmountDecimal.toNumber();
    const plan = resolveCancellationCashPlan({
      cashTenderTotal: cashAmount,
      sessionStatus: session.status,
      cashRefundHandling: input.cashRefundHandling,
    });
    sessionPlans.push({ cashSessionId, cashAmount, action: plan.action });
  }

  const voidedPayments: string[] = [];
  const cashSessionIds = new Set<string>();
  const operationalDayIds = new Set<string>();
  for (const p of postedPayments) {
    await tx.payment.update({ where: { id: p.id }, data: { status: PaymentStatus.VOIDED } });
    voidedPayments.push(p.id);
    cashSessionIds.add(p.cashSessionId);
  }
  // Lo cobrado por transferencia/tarjeta sale de la cuenta donde entró.
  await reverseSaleTenderEntriesTx(tx, {
    paymentIds: voidedPayments,
    orderNumber: order.orderNumber,
    occurredAt: new Date(),
    createdByUserId: input.actorUserId,
    notes: `Anulación orden ${order.orderNumber}`,
  });

  for (const { cashSessionId, cashAmount, action } of sessionPlans) {
    if (action === "CREATE_DRAWER_REFUND") {
      // Par de movimientos con neto 0: el void ya bajó el esperado una vez;
      // aquí queda el rastro físico (el efectivo estaba en gaveta y salió).
      // esperado = opening + ventas_cash_vigentes + movimientos = físico. ✓
      const compensation = await tx.cashMovement.create({
        data: {
          cashSessionId,
          type: CashMovementType.CASH_IN,
          amount: new Prisma.Decimal(cashAmount),
          reason: `Anulación orden ${order.orderNumber} — efectivo de la venta anulada estaba en gaveta (compensa el void para trazar la salida)`,
          createdByUserId: input.actorUserId,
        },
      });
      const refundOut = await tx.cashMovement.create({
        data: {
          cashSessionId,
          type: CashMovementType.REFUND_OUT,
          amount: new Prisma.Decimal(cashAmount),
          reason: `Anulación orden ${order.orderNumber}`,
          createdByUserId: input.actorUserId,
        },
      });
      cashHandlingResults.push({
        cashSessionId,
        cashTenderTotal: cashAmount,
        cashRefundHandling: "REFUNDED_FROM_DRAWER",
        cashMovementIds: [compensation.id, refundOut.id],
      });
    } else if (action === "VOID_ONLY") {
      // El dinero nunca entró / ya salió: el void es el único ajuste.
      cashHandlingResults.push({
        cashSessionId,
        cashTenderTotal: cashAmount,
        cashRefundHandling: "NO_CASH_MOVEMENT",
      });
    } else if (action === "MANUAL_FOLLOWUP") {
      // Sesión ya cerrada (anulación de días anteriores): no se tocan sus
      // movimientos; queda decisión de seguimiento para la devolución manual.
      const decision = await tx.brainDecision.create({
        data: {
          category: BrainDecisionCategory.CASH,
          severity: BrainDecisionSeverity.HIGH,
          title: `Anulación con efectivo de caja cerrada — orden ${order.orderNumber}`,
          description:
            `La orden ${order.orderNumber} (${order.branch.code}) se anuló con C$${cashAmount.toFixed(2)} ` +
            `en efectivo cobrados en una sesión de caja ya cerrada (${cashSessionId}). ` +
            `El cierre histórico no se modifica; la devolución del efectivo requiere seguimiento manual.`,
          recommendation:
            "Coordinar y documentar la devolución del efectivo fuera de la caja cerrada (o el ajuste contable equivalente).",
          branchId: order.branchId,
          impactAmount: new Prisma.Decimal(cashAmount),
          // prompt-completo-pendientes-2026-10.md Parte A 1.1 — igual que
          // las decisiones de cámaras: sin esto, invisible en la bandeja.
          proposedActionType: "REVIEW_CASH_CANCELLATION_FOLLOWUP",
          fingerprint: `sale-cancellation-cash-followup:${order.id}:${cashSessionId}`,
          sourceJson: {
            orderId: order.id,
            orderNumber: order.orderNumber,
            cashSessionId,
            cashTenderTotal: cashAmount,
            cancelledByUserId: input.actorUserId,
          },
        },
      });
      cashHandlingResults.push({
        cashSessionId,
        cashTenderTotal: cashAmount,
        cashRefundHandling: "SESSION_CLOSED_MANUAL_FOLLOWUP",
        brainDecisionId: decision.id,
      });
    }
  }

  // Venta con efectivo entregado en vez del producto: al anular, ese efectivo vuelve a la
  // gaveta si la caja de la venta sigue abierta. Con la caja ya cerrada no se toca el cierre.
  let cashHandedReturned: "RETURNED_TO_DRAWER" | "SESSION_CLOSED_NOT_RETURNED" | null = null;
  if (order.cashHandedAmount.gt(0) && postedPayments[0]) {
    const handedSession = await tx.cashSession.findUnique({ where: { id: postedPayments[0].cashSessionId }, select: { id: true, status: true } });
    if (handedSession?.status === CashSessionStatus.OPEN) {
      await tx.cashMovement.create({
        data: {
          cashSessionId: handedSession.id,
          type: CashMovementType.CASH_IN,
          amount: order.cashHandedAmount,
          reason: `Anulación orden ${order.orderNumber} — regresa el efectivo que se le había entregado al cliente`,
          createdByUserId: input.actorUserId,
        },
      });
      cashSessionIds.add(handedSession.id);
      cashHandedReturned = "RETURNED_TO_DRAWER";
    } else {
      cashHandedReturned = "SESSION_CLOSED_NOT_RETURNED";
    }
  }

  for (const cashSessionId of cashSessionIds) {
    await syncCashSessionSnapshotTx(tx, cashSessionId);
  }
  if (order.payments.length > 0) {
    const sessions = await tx.cashSession.findMany({
      where: { id: { in: order.payments.map((p) => p.cashSessionId) } },
      select: { operationalDayId: true },
    });
    for (const s of sessions) if (s.operationalDayId) operationalDayIds.add(s.operationalDayId);
  }

  // ── 3) Cambio de estado a CANCELLED ──────────────────────────────────
  const cancelledAt = new Date();
  const cancellationNote = `[ANULADA ${cancelledAt.toISOString()}] ${input.reason}`;
  const cancelUpdateResult = await tx.saleOrder.updateMany({
    where: { id: order.id, status: order.status },
    data: {
      status: SaleOrderStatus.CANCELLED,
      // Sella el momento REAL de la anulación: el resumen del día filtra por
      // cancelledAt (updatedAt re-contaba la anulación si la orden se editaba
      // después, p. ej. al registrar la factura manual).
      cancelledAt,
      notes: order.notes ? `${order.notes}\n${cancellationNote}` : cancellationNote,
    },
  });
  if (cancelUpdateResult.count === 0) throw new Error("ALREADY_PROCESSED");
  const updatedOrder = await tx.saleOrder.findUniqueOrThrow({ where: { id: order.id } });

  // ── 4) Refrescar resumen del día operativo ───────────────────────────
  for (const dayId of operationalDayIds) {
    await refreshOperationalDaySummaryTx(tx, dayId);
  }

  // ── 5) Auditoría ─────────────────────────────────────────────────────
  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: order.branchId,
      module: "sales",
      action: SALE_AUDIT_EVENTS.ORDER_CANCELLED,
      entityType: "SaleOrder",
      entityId: order.id,
      metadataJson: {
        orderNumber: order.orderNumber,
        branchId: order.branchId,
        branchCode: order.branch.code,
        previousStatus: order.status,
        newStatus: SaleOrderStatus.CANCELLED,
        grandTotal: order.grandTotal.toString(),
        reason: input.reason,
        voidedPayments,
        voidedPaymentsCount: voidedPayments.length,
        // Manejo del efectivo declarado por el operador y su resultado por
        // sesión (movimientos creados o seguimiento manual). Ver
        // cancellation-cash-policy.ts.
        cashRefundHandling: input.cashRefundHandling ?? null,
        cashHandling: cashHandlingResults,
        ...(cashHandedReturned ? { cashHandedAmount: order.cashHandedAmount.toString(), cashHandedReturned } : {}),
        inventoryReversalsCount: inventoryReversals.length,
        inventoryReversals,
        cancelledByUserId: input.actorUserId,
      },
    },
  });

  return {
    id: updatedOrder.id,
    orderNumber: updatedOrder.orderNumber,
    status: updatedOrder.status,
    previousStatus: order.status,
    reason: input.reason,
    voidedPaymentsCount: voidedPayments.length,
    cashHandling: cashHandlingResults,
    inventoryReversalsCount: inventoryReversals.length,
  };
}

/**
 * fix-anulacion-directa-cierra-solicitudes — la anulación directa de Master
 * (cancelSaleOrder, abajo) no resolvía las solicitudes de devolución o
 * anulación en curso sobre la misma orden: una SaleCancellation/SaleReturn
 * REQUESTED/APPROVED quedaba huérfana (su ApprovalRequest seguía pendiente
 * en la cola) y, si alguien intentaba ejecutarla después, fallaba porque la
 * orden ya estaba CANCELLED.
 *
 * Deliberadamente NO vive dentro de cancelSaleOrderTx: esa función también
 * la usa executeSaleCancellation, que ya resuelve su PROPIA solicitud a
 * EXECUTED — llamar esto ahí duplicaría/pisaría ese cierre. Solo
 * cancelSaleOrder (el camino directo) necesita cerrar solicitudes AJENAS
 * al propio flujo que está corriendo.
 *
 * ApprovalStatus (schema.prisma) no tiene un estado de "ya no aplica" —
 * REQUESTED/UNDER_REVIEW/APPROVED/REJECTED/EXECUTED. Se usa REJECTED con
 * una nota explícita en vez de agregar un valor al enum en este commit.
 */
export async function supersedePendingRequestsForOrderTx(
  tx: Prisma.TransactionClient,
  input: { saleOrderId: string; actorUserId: string },
) {
  const pendingCancellations = await tx.saleCancellation.findMany({
    where: { saleOrderId: input.saleOrderId, status: { in: [SaleCancellationStatus.REQUESTED, SaleCancellationStatus.APPROVED] } },
    select: { id: true, status: true, approvalRequestId: true },
  });
  for (const cancellation of pendingCancellations) {
    await tx.saleCancellation.update({ where: { id: cancellation.id }, data: { status: SaleCancellationStatus.CANCELLED } });
    if (cancellation.approvalRequestId) {
      await tx.approvalRequest.updateMany({
        where: { id: cancellation.approvalRequestId, status: { in: [ApprovalStatus.REQUESTED, ApprovalStatus.UNDER_REVIEW] } },
        data: {
          status: ApprovalStatus.REJECTED,
          resolvedByUserId: input.actorUserId,
          resolvedAt: new Date(),
          resolutionNotes: "Orden anulada directamente por Master",
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        module: "sales_cancellations",
        action: "SALE_CANCELLATION_SUPERSEDED",
        entityType: "SaleCancellation",
        entityId: cancellation.id,
        // No existe un id propio de "la anulación directa" — Master no crea
        // ningún registro al anular así, solo cambia SaleOrder.status. El
        // saleOrderId ES esa referencia.
        metadataJson: { saleOrderId: input.saleOrderId, previousStatus: cancellation.status },
      },
    });
  }

  const pendingReturns = await tx.saleReturn.findMany({
    where: { saleOrderId: input.saleOrderId, status: { in: [SaleReturnStatus.REQUESTED, SaleReturnStatus.APPROVED] } },
    select: { id: true, status: true, approvalRequestId: true },
  });
  for (const saleReturn of pendingReturns) {
    await tx.saleReturn.update({ where: { id: saleReturn.id }, data: { status: SaleReturnStatus.CANCELLED } });
    if (saleReturn.approvalRequestId) {
      await tx.approvalRequest.updateMany({
        where: { id: saleReturn.approvalRequestId, status: { in: [ApprovalStatus.REQUESTED, ApprovalStatus.UNDER_REVIEW] } },
        data: {
          status: ApprovalStatus.REJECTED,
          resolvedByUserId: input.actorUserId,
          resolvedAt: new Date(),
          resolutionNotes: "Orden anulada directamente por Master",
        },
      });
    }
    await tx.auditLog.create({
      data: {
        actorUserId: input.actorUserId,
        module: "sales_returns",
        action: "SALE_RETURN_SUPERSEDED",
        entityType: "SaleReturn",
        entityId: saleReturn.id,
        metadataJson: { saleOrderId: input.saleOrderId, previousStatus: saleReturn.status },
      },
    });
  }
}

/**
 * Anula (CANCELLED) una orden/factura de venta. Operación reservada al rol
 * master/admin (validado en el endpoint). Wrapper público que abre su propia
 * transacción y delega en cancelSaleOrderTx — en la misma transacción,
 * también cierra cualquier solicitud de devolución/anulación en curso sobre
 * esa orden (ver supersedePendingRequestsForOrderTx arriba).
 */
export async function cancelSaleOrder(input: {
  orderId: string;
  actorUserId: string;
  reason: string;
  cashRefundHandling?: CashRefundHandling | null;
}) {
  const reason = input.reason?.trim() ?? "";
  if (reason.length < 3) {
    throw new Error("INVALID_INPUT: Debe indicar un motivo de anulación (mínimo 3 caracteres).");
  }
  return prisma.$transaction(async (tx) => {
    const result = await cancelSaleOrderTx(tx, { ...input, reason });
    await supersedePendingRequestsForOrderTx(tx, { saleOrderId: input.orderId, actorUserId: input.actorUserId });
    return result;
  }, { timeout: 20000 });
}

/**
 * Devuelve el detalle completo de una factura/orden de venta para la vista de
 * auditoría del Centro de Comando: cabecera, cliente, items (con producto/SKU),
 * pagos (con tenders), usuario vendedor, totales e historial de auditoría.
 * Reservado al rol master/admin (validado en el endpoint).
 */
/**
 * prompt-historial-sucursal.md Fase 1 — `db` inyectable (mismo patrón que
 * DbClient en purchase-orders/payables.ts) para poder testear
 * includeAuditHistory sin una base real; por defecto usa el singleton.
 */
export async function getSaleOrderDetailForManagement(
  orderId: string,
  options: { includeAuditHistory: boolean },
  db: PrismaClient | Prisma.TransactionClient = prisma,
) {
  const order = await db.saleOrder.findUnique({
    where: { id: orderId },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      customer: {
        select: {
          id: true,
          code: true,
          legalName: true,
          displayName: true,
          taxId: true,
          phone: true,
          email: true,
          address: true,
        },
      },
      createdBy: { select: { id: true, username: true, fullName: true } },
      manualInvoiceRegisteredBy: { select: { id: true, username: true, fullName: true } },
      lines: {
        include: {
          product: { select: { id: true, sku: true, name: true, unit: true } },
        },
        orderBy: { createdAt: "asc" },
      },
      payments: {
        include: {
          receivedBy: { select: { id: true, username: true, fullName: true } },
          tenders: true,
        },
        orderBy: { createdAt: "asc" },
      },
      returns: {
        include: {
          items: { select: { saleOrderLineId: true, quantity: true, refundableAmount: true, condition: true } },
        },
        orderBy: { createdAt: "asc" },
      },
      // prompt-historial-sucursal.md Fase 1.3 — para que el historial de
      // sucursal sepa si ya hay una anulación en curso (no ofrecer
      // "Solicitar anulación" de nuevo) y para mostrar "Ejecutar anulación"
      // cuando ya está APPROVED.
      cancellations: {
        select: { id: true, status: true, reason: true, createdAt: true, executedAt: true },
        orderBy: { createdAt: "desc" },
      },
    },
  });

  if (!order) throw new Error("NOT_FOUND");

  // Auditoría 2026-07-22 (ALTO Órdenes): SaleOrderStatus nunca transiciona a
  // RETURN_* (esos valores del enum están vestigiales — el estado real de una
  // devolución vive en SaleReturn.status, un modelo aparte) y el detalle de
  // orden para Master no incluía las devoluciones — una orden totalmente
  // devuelta se veía igual que una pagada/completa, sin ninguna señal visible.
  // Se agrega el detalle de las devoluciones y cuánta cantidad de cada línea
  // ya fue devuelta (EXECUTED), sin tocar el status de la orden.
  const returnedQtyByLine = new Map<string, number>();
  // Fase 3 (prompt-pendientes-2026-09.md) — además de lo ya EJECUTADO, el
  // formulario de solicitud necesita el tope real: cantidad ya solicitada O
  // devuelta (REQUESTED/APPROVED/EXECUTED, no REJECTED/CANCELLED) por línea —
  // el mismo criterio que SALE_RETURN_QUANTITY_EXCEEDS_SOLD valida en
  // requestSaleReturn (sales-returns/service.ts). Reutiliza order.returns, ya
  // cargado arriba — no agrega ninguna consulta nueva.
  const committedQtyByLine = new Map<string, number>();
  for (const saleReturn of order.returns) {
    if (saleReturn.status === "REJECTED" || saleReturn.status === "CANCELLED") continue;
    for (const item of saleReturn.items) {
      committedQtyByLine.set(item.saleOrderLineId, (committedQtyByLine.get(item.saleOrderLineId) ?? 0) + Number(item.quantity));
    }
    if (saleReturn.status !== "EXECUTED") continue;
    for (const item of saleReturn.items) {
      returnedQtyByLine.set(item.saleOrderLineId, (returnedQtyByLine.get(item.saleOrderLineId) ?? 0) + Number(item.quantity));
    }
  }
  const totalRefundedAmount = order.returns
    .filter((saleReturn) => saleReturn.status === "EXECUTED")
    .reduce((sum, saleReturn) => sum + saleReturn.items.reduce((lineSum, item) => lineSum + Number(item.refundableAmount), 0), 0);
  const fullyReturned = order.lines.length > 0 && order.lines.every((line) => (returnedQtyByLine.get(line.id) ?? 0) >= Number(line.quantity));

  // Historial de auditoría asociado a esta orden (anulación, intentos, etc.)
  // — dato de Master; el historial de sucursal pasa includeAuditHistory:
  // false y se salta esta consulta entera (prompt-historial-sucursal.md
  // Fase 1.2).
  const auditLogs = options.includeAuditHistory
    ? await db.auditLog.findMany({
        where: { entityType: "SaleOrder", entityId: order.id },
        orderBy: { occurredAt: "desc" },
        take: 50,
        select: {
          id: true,
          occurredAt: true,
          action: true,
          module: true,
          metadataJson: true,
          actor: { select: { id: true, username: true, fullName: true } },
        },
      })
    : [];

  return {
    id: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    cancellable: isSaleOrderCancellable(order.status),
    returnable: isSaleOrderReturnable(order.status),
    returns: {
      fullyReturned,
      totalRefundedAmount,
      items: order.returns.map((saleReturn) => ({
        id: saleReturn.id,
        returnNumber: saleReturn.returnNumber,
        status: saleReturn.status,
        returnType: saleReturn.returnType,
        createdAt: saleReturn.createdAt.toISOString(),
        executedAt: saleReturn.executedAt ? saleReturn.executedAt.toISOString() : null,
        refundableAmount: saleReturn.items.reduce((sum, item) => sum + Number(item.refundableAmount), 0),
      })),
    },
    cancellations: order.cancellations.map((c) => ({
      id: c.id,
      status: c.status,
      reason: c.reason,
      createdAt: c.createdAt.toISOString(),
      executedAt: c.executedAt ? c.executedAt.toISOString() : null,
    })),
    requiresTransport: order.requiresTransport,
    transportAmount: Number(order.transportAmount),
    cuttingAmount: Number(order.cuttingAmount),
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    notes: order.notes ?? null,
    branch: order.branch,
    createdBy: order.createdBy
      ? {
          id: order.createdBy.id,
          name: order.createdBy.fullName ?? order.createdBy.username,
          username: order.createdBy.username,
        }
      : null,
    customer: order.customer
      ? {
          id: order.customer.id,
          code: order.customer.code,
          name: order.customer.displayName ?? order.customer.legalName,
          legalName: order.customer.legalName,
          taxId: order.customer.taxId ?? null,
          phone: order.customer.phone ?? null,
          email: order.customer.email ?? null,
          address: order.customer.address ?? null,
        }
      : null,
    totals: {
      subtotal: Number(order.subtotal),
      discountTotal: Number(order.discountTotal),
      taxTotal: Number(order.taxTotal),
      transportAmount: Number(order.transportAmount),
      cuttingAmount: Number(order.cuttingAmount),
      cardPriceAmount: Number(order.cardPriceAmount),
      grandTotal: Number(order.grandTotal),
    },
    documentMode: order.documentMode,
    requiresManualInvoice: order.requiresManualInvoice,
    manualInvoice: order.requiresManualInvoice
      ? {
          series: order.manualInvoiceSeries ?? null,
          number: order.manualInvoiceNumber ?? null,
          date: order.manualInvoiceDate ? order.manualInvoiceDate.toISOString() : null,
          customerName: order.manualInvoiceCustomerName ?? null,
          customerRuc: order.manualInvoiceCustomerRuc ?? null,
          status: order.manualInvoiceStatus,
          registeredBy: order.manualInvoiceRegisteredBy
            ? order.manualInvoiceRegisteredBy.fullName ?? order.manualInvoiceRegisteredBy.username
            : null,
          registeredAt: order.manualInvoiceRegisteredAt
            ? order.manualInvoiceRegisteredAt.toISOString()
            : null,
          notes: order.manualInvoiceNotes ?? null,
        }
      : null,
    lines: order.lines.map((l) => ({
      id: l.id,
      productId: l.productId,
      productName: l.product?.name ?? "(producto eliminado)",
      sku: l.product?.sku ?? null,
      unit: l.product?.unit ?? null,
      quantity: Number(l.quantity),
      unitPrice: Number(l.unitPrice),
      discountAmount: Number(l.discountAmount),
      lineSubtotal: Number(l.lineSubtotal),
      pendingOrReturnedQuantity: committedQtyByLine.get(l.id) ?? 0,
    })),
    payments: order.payments.map((p) => ({
      id: p.id,
      method: p.method,
      status: p.status,
      amount: Number(p.amount),
      currencyCode: p.currencyCode,
      referenceNumber: p.referenceNumber ?? null,
      paidAt: p.paidAt.toISOString(),
      receivedByName: p.receivedBy ? p.receivedBy.fullName ?? p.receivedBy.username : null,
      tenders: p.tenders.map((t) => ({
        id: t.id,
        method: t.method,
        amount: Number(t.amount),
        receivedAmount: t.receivedAmount != null ? Number(t.receivedAmount) : null,
        changeAmount: t.changeAmount != null ? Number(t.changeAmount) : null,
        receivedUsdAmount: t.receivedUsdAmount != null ? Number(t.receivedUsdAmount) : null,
        referenceNumber: t.referenceNumber ?? null,
      })),
    })),
    auditTrail: auditLogs.map((a) => ({
      id: a.id,
      occurredAt: a.occurredAt.toISOString(),
      action: a.action,
      module: a.module,
      actorName: a.actor ? a.actor.fullName ?? a.actor.username : null,
      metadata: a.metadataJson ?? null,
    })),
  };
}
