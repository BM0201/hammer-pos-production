import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertFinanceAccess, assertMaster } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { ok, created, validationFail } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { listTruckPayments, recordTruckPayment, truckPaymentSchema } from "@/modules/internal-freight/trucks";

type Params = { params: Promise<{ id: string }> };

/** Historial de pagos del camión y su total. */
export async function GET(_req: NextRequest, { params }: Params) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertFinanceAccess(session);
    const { id } = await params;
    return ok(await listTruckPayments(id));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}

/** Registrar un pago del camión: sale de la gaveta abierta o de una cuenta de banco. Solo Master (mueve dinero). */
export async function POST(req: NextRequest, { params }: Params) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);
    await requireCsrf(req, session);

    const parsed = truckPaymentSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);

    const { id } = await params;
    return created(await recordTruckPayment(id, parsed.data, session.userId));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
