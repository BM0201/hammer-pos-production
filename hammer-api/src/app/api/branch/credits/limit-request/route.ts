import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { created, validationFail } from "@/lib/api/response";
import { requestCreditLimit } from "@/modules/credit/service";

/** POST /api/branch/credits/limit-request — pide a Master el crédito de un cliente (existente o nuevo) para esta venta. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    const parsed = z.object({
      branchId: z.string().min(1),
      amount: z.coerce.number().positive(),
      customerId: z.string().min(1).optional().nullable(),
      newCustomer: z.object({
        name: z.string().trim().min(2).max(160),
        taxId: z.string().trim().max(40).optional().nullable(),
        phone: z.string().trim().max(40).optional().nullable(),
        termsDays: z.coerce.number().int().min(1).max(120).optional().nullable(),
      }).optional().nullable(),
    }).safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    return created(await requestCreditLimit(parsed.data, session));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
