import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertFinanceAccess } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { ok, validationFail } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { truckSchema, updateTruck } from "@/modules/internal-freight/trucks";

type Params = { params: Promise<{ id: string }> };

/** Editar el camión o darlo de baja ({ isActive: false }). */
export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    assertFinanceAccess(session);

    const parsed = truckSchema.partial().safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);

    const { id } = await params;
    return ok(await updateTruck(id, parsed.data, session.userId));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
