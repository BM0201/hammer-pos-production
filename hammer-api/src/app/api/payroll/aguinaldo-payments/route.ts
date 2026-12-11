import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertFinanceAccess } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, created, validationFail } from "@/lib/api/response";
import { listAguinaldoPayments, registerAguinaldoPayment } from "@/modules/payroll/aguinaldo-payment-service";

const registerSchema = z.object({
  employeeId: z.string().min(1),
  periodYear: z.coerce.number().int().min(2000).max(2100),
  kind: z.enum(["ADELANTO", "PAGO"]),
  amount: z.coerce.number().positive(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date debe ser YYYY-MM-DD"),
  notes: z.string().max(300).optional(),
});

/** GET /api/payroll/aguinaldo-payments?periodYear= — pagos y adelantos del período. */
export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertFinanceAccess(session!);

    const periodYear = Number(new URL(req.url).searchParams.get("periodYear"));
    if (!Number.isInteger(periodYear)) return validationFail("periodYear es requerido");
    return ok({ periodYear, payments: await listAguinaldoPayments(periodYear) });
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}

/** POST /api/payroll/aguinaldo-payments — registra un adelanto o el pago del aguinaldo. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    assertFinanceAccess(session!);

    const parsed = registerSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    return created(await registerAguinaldoPayment(parsed.data, session!.userId));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
