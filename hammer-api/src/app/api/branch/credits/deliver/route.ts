import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, validationFail } from "@/lib/api/response";
import { markPickupDelivered } from "@/modules/credit/service";

/** POST /api/branch/credits/deliver — el cliente retiró la factura pendiente de entrega. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    const parsed = z.object({ saleOrderId: z.string().min(1) }).safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    await markPickupDelivered(parsed.data, session);
    return ok({ delivered: true });
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
