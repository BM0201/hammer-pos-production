import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireBranchCapability } from "@/modules/rbac/guards";
import { CAPABILITIES } from "@/modules/rbac/policies";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, validationFail } from "@/lib/api/response";
import { getNightShift, markNightShift } from "@/modules/payroll/employee-absences-service";

/**
 * Turno de noche (CPF / guarda): llega en la tarde y se retira en la mañana.
 * Lo marca desde Mi día quien puede abrir la caja de la sucursal (mismo
 * permiso que el pase de lista de la mañana).
 */

const markSchema = z.object({
  branchId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date debe ser YYYY-MM-DD"),
  employeeId: z.string().min(1),
  action: z.enum(["ARRIVE", "LEAVE"]),
});

/** GET ?branchId=&date=YYYY-MM-DD — personal de noche con su turno abierto / último. */
export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);

    const url = new URL(req.url);
    const branchId = url.searchParams.get("branchId");
    const date = url.searchParams.get("date");
    if (!branchId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return validationFail("branchId y date (YYYY-MM-DD) son requeridos");
    }
    requireBranchCapability(session, branchId, CAPABILITIES.CASH_SESSION_OPEN);

    return ok({ staff: await getNightShift(branchId, date) });
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}

/** POST — marca la llegada (ARRIVE) o el retiro (LEAVE) de un trabajador de noche. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);

    const parsed = markSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    requireBranchCapability(session, parsed.data.branchId, CAPABILITIES.CASH_SESSION_OPEN);

    return ok(await markNightShift(parsed.data, session!.userId));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
