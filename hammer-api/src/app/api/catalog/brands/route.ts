import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { toHttpErrorResponse } from "@/lib/http";
import { ok } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";

/** Marcas ya registradas (para escoger en el perfil y al crear un producto). */
export async function GET() {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const rows = await prisma.product.findMany({ where: { brand: { not: null } }, distinct: ["brand"], select: { brand: true }, orderBy: { brand: "asc" } });
    return ok(rows.map((r) => r.brand as string));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
