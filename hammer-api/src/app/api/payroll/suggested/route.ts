import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertFinanceAccess } from "@/modules/auth/access";
import { ok, fail } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { nextPayday } from "@/modules/payroll/payday-calendar";
import { getSuggestedPayroll } from "@/modules/payroll/payroll-service";

/**
 * GET /api/payroll/suggested?month=YYYY-MM — planilla sugerida (no guarda
 * nada) para el Centro de operaciones. Sin mes: el del próximo día de pago.
 */
export async function GET(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertFinanceAccess(session!);

    const raw = new URL(request.url).searchParams.get("month");
    const next = nextPayday();
    const [year, month] = raw ? raw.split("-").map(Number) : [next.year, next.month];
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      return fail("VALIDATION_ERROR", "Formato de mes inválido. Use YYYY-MM", 400);
    }

    return ok({ ...(await getSuggestedPayroll(year, month)), nextPayday: next });
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
