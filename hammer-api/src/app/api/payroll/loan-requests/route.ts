import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { created, fail, ok, validationFail } from "@/lib/api/response";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { getLoanRequestContext, requestEmployeeLoan } from "@/modules/payroll/employee-loan-requests-service";

const requestSchema = z.object({
  employeeId: z.string().min(1),
  amount: z.coerce.number().positive(),
  installmentAmount: z.coerce.number().positive().optional().nullable(),
  installmentFrequency: z.enum(["MONTHLY", "BIWEEKLY", "ADVANCE"]).optional(),
  reason: z.string().trim().min(3).max(500),
});

/** GET /api/payroll/loan-requests?branchId= — empleados (sin salario) y solicitudes recientes de la sucursal. */
export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const branchId = new URL(req.url).searchParams.get("branchId");
    if (!branchId) return fail("VALIDATION_ERROR", "Falta branchId", 400);
    if (!canInBranch(session, branchId, CAPABILITIES.EMPLOYEE_LOAN_REQUEST)) return fail("FORBIDDEN", "Forbidden", 403);
    return ok(await getLoanRequestContext(branchId));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}

/** POST /api/payroll/loan-requests — pide un préstamo; queda pendiente hasta que Master lo apruebe. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    const parsed = requestSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    const result = await requestEmployeeLoan(parsed.data, session);
    if (!result.created) return fail("CONFLICT", "Ese empleado ya tiene una solicitud de préstamo esperando a Master.", 409);
    return created(result);
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
