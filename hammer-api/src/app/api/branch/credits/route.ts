import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { toHttpErrorResponse } from "@/lib/http";
import { fail, ok } from "@/lib/api/response";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { listCreditInvoices, listDeliveredPickups, listPendingPickups } from "@/modules/credit/service";

/** GET /api/branch/credits?branchId= — facturas al crédito con saldo, pendientes de entrega y entregadas en 7 días. */
export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const branchId = new URL(req.url).searchParams.get("branchId");
    if (!branchId) return fail("VALIDATION_ERROR", "Falta branchId", 400);
    if (!canInBranch(session, branchId, CAPABILITIES.CASH_MOVEMENT_CREATE)) return fail("FORBIDDEN", "Forbidden", 403);
    const [invoices, pickups, delivered] = await Promise.all([listCreditInvoices({ branchId }), listPendingPickups({ branchId }), listDeliveredPickups({ branchId })]);
    return ok({ invoices, pickups, delivered });
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
