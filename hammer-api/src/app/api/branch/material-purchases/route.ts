import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { created, fail, ok, validationFail } from "@/lib/api/response";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { getMaterialPurchaseContext, requestMaterialPurchase } from "@/modules/inventory/material-purchase-requests-service";

const requestSchema = z.object({
  branchId: z.string().min(1),
  productId: z.string().min(1),
  quantity: z.coerce.number().positive(),
  amount: z.coerce.number().positive(),
  supplierName: z.string().trim().max(160).optional().nullable(),
  paidFrom: z.enum(["CASH_BOX", "RETAINED"]).optional(),
});

/** GET /api/branch/material-purchases?branchId= — materiales sueltos y compras recientes de la sucursal. */
export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const branchId = new URL(req.url).searchParams.get("branchId");
    if (!branchId) return fail("VALIDATION_ERROR", "Falta branchId", 400);
    if (!canInBranch(session, branchId, CAPABILITIES.CASH_MOVEMENT_CREATE)) return fail("FORBIDDEN", "Forbidden", 403);
    return ok(await getMaterialPurchaseContext(branchId));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}

/** POST /api/branch/material-purchases — paga con caja o con lo guardado sin depositar y deja la carga al inventario esperando a Master. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    const parsed = requestSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    return created(await requestMaterialPurchase(parsed.data, session));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
