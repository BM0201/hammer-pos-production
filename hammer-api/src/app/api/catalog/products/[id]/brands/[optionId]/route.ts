import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok } from "@/lib/api/response";
import { deactivateBrandOption, listBrandOptions } from "@/modules/catalog/brand-options";

/** Quita la marca del producto (no borra el historial de ventas con esa marca). */
export async function DELETE(request: Request, context: { params: Promise<{ id: string; optionId: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);
    assertMaster(session);
    const { id, optionId } = await context.params;
    await deactivateBrandOption(id, optionId);
    return ok(await listBrandOptions(id));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
