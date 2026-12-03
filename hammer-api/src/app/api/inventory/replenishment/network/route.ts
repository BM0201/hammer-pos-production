import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { ok } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { getReplenishmentNetwork } from "@/modules/inventory/replenishment-service";

/** GET /api/inventory/replenishment/network — qué falta en cada sucursal y quién puede mandarlo. */
export async function GET() {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);
    return ok(await getReplenishmentNetwork());
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
