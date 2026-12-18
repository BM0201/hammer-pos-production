import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertFinanceAccess } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { ok, created, validationFail } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { createTruck, listTrucks, truckSchema } from "@/modules/internal-freight/trucks";

export async function GET() {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertFinanceAccess(session);
    return ok(await listTrucks());
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    assertFinanceAccess(session);

    const parsed = truckSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);

    return created(await createTruck(parsed.data, session.userId));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
