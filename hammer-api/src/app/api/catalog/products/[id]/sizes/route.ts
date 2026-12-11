import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, fail } from "@/lib/api/response";
import { addProductSize, listProductSizes } from "@/modules/catalog/product-sizes";

const bodySchema = z.object({ size: z.string().min(1).max(40), standardSalePrice: z.coerce.number().positive().optional() });

/** Medidas de este producto (cada una con su existencia por sucursal). */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const { id } = await context.params;
    return ok(await listProductSizes(id));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}

/** Agrega otra medida: nace como producto aparte con el mismo nombre base, categoría, unidad y marcas. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);
    assertMaster(session);
    const { id } = await context.params;
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return fail("VALIDATION_ERROR", "Medida inválida.", 400);
    return ok(await addProductSize({ productId: id, ...parsed.data, actorUserId: session.userId }));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
