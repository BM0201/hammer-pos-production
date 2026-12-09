import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { created, validationFail } from "@/lib/api/response";
import { collectCredit } from "@/modules/credit/service";

const schema = z.object({
  saleOrderId: z.string().min(1),
  amount: z.coerce.number().positive(),
  method: z.enum(["CASH", "TRANSFER"]),
  bankAccountId: z.string().optional().nullable(),
  reference: z.string().trim().max(100).optional().nullable(),
});

/** POST /api/branch/credits/collect — abono a una factura al crédito (caja abierta o transferencia). */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    const parsed = schema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    return created(await collectCredit(parsed.data, session));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
