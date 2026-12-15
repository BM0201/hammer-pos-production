import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { addSaleOrderLine, removeSaleOrderLine } from "@/modules/sales/service";
import { getSaleKits } from "@/modules/sales/sale-kits";
import { listProducts } from "@/modules/catalog/service";
import { addSaleOrderLineSchema } from "@/modules/sales/validators";
import { toHttpErrorResponse } from "@/lib/http";
import { prisma } from "@/lib/prisma";
import { isMaster } from "@/modules/rbac/guards";
import { logAuditEvent } from "@/modules/audit/service";
import { SALE_AUDIT_EVENTS } from "@/modules/sales/audit-events";
import { canInAnyAssignedBranch, canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { getActiveDiscountsForBranch, calculateDiscountForProduct } from "@/modules/discounts/service";
import { requireCsrf } from "@/modules/security/csrf";
import { created, fail } from "@/lib/api/response";
import { getEffectiveProductPricing } from "@/modules/catalog/effective-pricing";

function salePolicyError(error: unknown) {
  if (!(error instanceof Error)) return null;
  if (!["BELOW_COST_NOT_ALLOWED", "BELOW_COST_OVERRIDE_REASON_REQUIRED", "DISCOUNT_LIMIT_EXCEEDED"].includes(error.message)) return null;
  const details = (error as any).details;
  return fail(error.message, error.message === "DISCOUNT_LIMIT_EXCEEDED" ? "Este rol no puede aplicar ese descuento." : "El precio neto queda por debajo del costo efectivo del producto.", 409, details);
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);

    const { id } = await context.params;
    const order = await prisma.saleOrder.findUniqueOrThrow({ where: { id } });

    if (!canInAnyAssignedBranch(session, CAPABILITIES.SALES_DRAFT_MANAGE)) {
      await logAuditEvent({
        actorUserId: session.userId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_MUTATION_DENIED,
        entityType: "SaleOrder",
        entityId: id,
        metadataJson: { reason: "FORBIDDEN_ROLE", role: session.roleCode },
      });
      return fail("FORBIDDEN", "Forbidden", 403);
    }

    const parsed = addSaleOrderLineSchema.safeParse(await request.json());
    if (!parsed.success) {
      return fail("VALIDATION_ERROR", "Invalid payload", 400);
    }

    if (!isMaster(session) && !canInBranch(session, order.branchId, CAPABILITIES.SALES_DRAFT_MANAGE)) {
      await logAuditEvent({
        actorUserId: session.userId,
        branchId: order.branchId,
        module: "sales",
        action: SALE_AUDIT_EVENTS.ORDER_LINE_MUTATION_DENIED,
        entityType: "SaleOrder",
        entityId: id,
        metadataJson: { reason: "FORBIDDEN_BRANCH" },
      });
      return fail("FORBIDDEN", "Forbidden", 403);
    }

    const addOne = async (line: typeof parsed.data) => {
      // ── Auto-apply active discounts ──
      let discountAmount = line.discountAmount ?? 0;
      let discountFromActiveCampaign = false;
      if (line.discountPercent !== undefined && discountAmount === 0) {
        const pricing = await getEffectiveProductPricing(prisma, { branchId: order.branchId, productId: line.productId });
        const unitPrice = line.unitPrice ?? Number(pricing.effectivePrice);
        discountAmount = unitPrice * line.quantity * (line.discountPercent / 100);
      }
      // Con precio manual no se aplica campaña: esa línea la responde quien vende.
      if (discountAmount === 0 && line.unitPrice === undefined) {
        try {
          const product = await prisma.product.findUnique({
            where: { id: line.productId },
            select: { id: true, abcClassification: true, xyzClassification: true, standardSalePrice: true },
          });
          if (product) {
            const activeDiscounts = await getActiveDiscountsForBranch(order.branchId);
            const pricing = await getEffectiveProductPricing(prisma, { branchId: order.branchId, productId: line.productId });
            const unitPrice = line.unitPrice ?? Number(pricing.effectivePrice);
            discountAmount = Math.round(calculateDiscountForProduct(product, unitPrice, activeDiscounts) * line.quantity * 100) / 100;
            // Toda campaña activa (Discount) exige assertMaster para crearse —
            // ver C8: la autoridad de este descuento es quien la creó, no el
            // cajero que la vende. addSaleOrderLine valida el riesgo con eso.
            discountFromActiveCampaign = discountAmount > 0;
          }
        } catch {
          // If discount calculation fails, proceed without discount
        }
      }

      // El Master ya justificó este descuento al crear/activar la campaña (su
      // nombre/descripción es esa justificación) — sin esto, validateDiscountForRole
      // seguiría pidiendo una razón de override aunque el rol resuelto sea MASTER.
      const overrideReason = line.overrideReason
        ?? (discountFromActiveCampaign ? "Descuento aplicado por campaña activa (creada por Master)." : undefined);

      return addSaleOrderLine({
        ...line,
        discountAmount,
        discountFromActiveCampaign,
        saleOrderId: id,
        actorUserId: session.userId,
        actorRole: session.roleCode,
        overrideReason,
      });
    };

    // Venta rápida (SACO DE ARENA = 2 latas + 1 saco): la venta lleva las partes, no el atajo.
    const kit = (await getSaleKits([parsed.data.productId])).get(parsed.data.productId);
    if (!kit) return created(await addOne(parsed.data));
    if (parsed.data.unitPrice !== undefined || parsed.data.discountAmount || parsed.data.discountPercent !== undefined) {
      return fail("VALIDATION_ERROR", "Este producto es una venta rápida: cambia el precio en cada una de sus partes.", 400);
    }
    const [kitRow] = (await listProducts({ ids: [kit.productId], branchId: order.branchId })) as Array<{ name: string; availableSaleStock?: number | null }>;
    if ((kitRow?.availableSaleStock ?? 0) < parsed.data.quantity) {
      return fail("INSUFFICIENT_STOCK", `No alcanza para ${parsed.data.quantity} ${kitRow?.name ?? "de este producto"}: falta alguna de sus partes en esta sucursal.`, 409);
    }
    const addedLineIds: string[] = [];
    let last: Awaited<ReturnType<typeof addOne>> | null = null;
    try {
      for (const c of kit.components) {
        last = await addOne({ ...parsed.data, brand: undefined, productId: c.productId, quantity: Number((c.perUnit * parsed.data.quantity).toFixed(4)) });
        addedLineIds.push(last.line.id);
      }
    } catch (error) {
      // Todo o nada: si una parte no entra, se quitan las que ya entraron.
      for (const lineId of addedLineIds) {
        await removeSaleOrderLine({ saleOrderId: id, lineId, actorUserId: session.userId }).catch(() => undefined);
      }
      throw error;
    }
    return created(last);
  } catch (error) {
    const policyResponse = salePolicyError(error);
    if (policyResponse) return policyResponse;
    return toHttpErrorResponse(error);
  }
}
