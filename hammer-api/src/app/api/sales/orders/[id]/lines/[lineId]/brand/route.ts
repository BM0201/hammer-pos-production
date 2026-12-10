import { z } from "zod";
import { SaleOrderStatus } from "@prisma/client";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, fail } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { isMaster } from "@/modules/rbac/guards";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { resolveLineBrand } from "@/modules/catalog/brand-options";

const bodySchema = z.object({ brand: z.string().max(60).nullable() });

/** Cambia la marca que se lleva el cliente en una línea del ticket (no toca precio ni existencias). */
export async function PATCH(request: Request, context: { params: Promise<{ id: string; lineId: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);
    const { id, lineId } = await context.params;
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return fail("VALIDATION_ERROR", "Marca inválida.", 400);
    const line = await prisma.saleOrderLine.findFirst({ where: { id: lineId, saleOrderId: id }, include: { saleOrder: { select: { status: true, branchId: true } } } });
    if (!line) return fail("NOT_FOUND", "Línea no encontrada.", 404);
    if (!isMaster(session) && !canInBranch(session, line.saleOrder.branchId, CAPABILITIES.SALES_DRAFT_MANAGE)) return fail("FORBIDDEN", "No puedes cambiar este ticket.", 403);
    if (line.saleOrder.status !== SaleOrderStatus.DRAFT) return fail("ORDER_NOT_DRAFT", "El ticket ya no se puede cambiar.", 409);
    const brand = parsed.data.brand ? await resolveLineBrand(prisma, line.productId, parsed.data.brand) : null;
    return ok(await prisma.saleOrderLine.update({ where: { id: lineId }, data: { brand }, select: { id: true, brand: true } }));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
