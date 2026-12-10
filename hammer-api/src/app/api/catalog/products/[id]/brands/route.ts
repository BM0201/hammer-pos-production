import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, fail } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { listBrandOptions, upsertBrandOption } from "@/modules/catalog/brand-options";

const bodySchema = z.object({ brand: z.string().min(1).max(60), supplierId: z.string().cuid().nullable().optional() });

/** Marcas que se venden de este producto (con su proveedor). */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const { id } = await context.params;
    return ok(await listBrandOptions(id));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);
    assertMaster(session);
    const { id } = await context.params;
    const parsed = bodySchema.safeParse(await request.json());
    if (!parsed.success) return fail("VALIDATION_ERROR", "Marca inválida.", 400);
    await prisma.product.findUniqueOrThrow({ where: { id }, select: { id: true } });
    await upsertBrandOption(prisma, { productId: id, ...parsed.data });
    return ok(await listBrandOptions(id));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
