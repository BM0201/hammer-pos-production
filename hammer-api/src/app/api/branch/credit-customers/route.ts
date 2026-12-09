import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { toHttpErrorResponse } from "@/lib/http";
import { fail, ok } from "@/lib/api/response";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { searchCreditCustomers } from "@/modules/credit/service";

/** GET /api/branch/credit-customers?branchId=&q= — clientes con crédito, lo que deben y lo disponible. */
export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const params = new URL(req.url).searchParams;
    const branchId = params.get("branchId");
    if (!branchId) return fail("VALIDATION_ERROR", "Falta branchId", 400);
    if (!canInBranch(session, branchId, CAPABILITIES.CASH_MOVEMENT_CREATE) && !canInBranch(session, branchId, CAPABILITIES.POS_DIRECT_COLLECT)) {
      return fail("FORBIDDEN", "Forbidden", 403);
    }
    return ok(await searchCreditCustomers(params.get("q") ?? ""));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
