import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertFinanceAccess } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok } from "@/lib/api/response";
import { deleteAbsence } from "@/modules/payroll/employee-absences-service";
import { readjustAfterAttendance } from "@/modules/payroll/payroll-service";

type Params = { params: Promise<{ id: string }> };

/** DELETE /api/payroll/absences/[id] — elimina una falta registrada por error. */
export async function DELETE(req: NextRequest, { params }: Params) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    assertFinanceAccess(session!);

    const { id } = await params;
    const result = await deleteAbsence(id, session!.userId);
    await readjustAfterAttendance([result.employeeId], result.date, session!.userId);
    return ok({ deleted: result.deleted });
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
