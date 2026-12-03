import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { listTransfers, createTransfer, sendTransferNow } from "@/modules/transfers/service";
import { toHttpErrorResponse } from "@/lib/http";
import { requireCsrf } from "@/modules/security/csrf";
import { ok, created, fail } from "@/lib/api/response";

export async function GET(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);

    const url = new URL(request.url);
    const status = url.searchParams.get("status") as any;

    const transfers = await listTransfers(status ? { status } : undefined);
    return ok(transfers);
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);
    assertMaster(session);

    const body = await request.json();

    if (!body.fromBranchId || !body.toBranchId) {
      return fail("VALIDATION_ERROR", "fromBranchId y toBranchId son requeridos", 400);
    }
    if (!Array.isArray(body.lines) || body.lines.length === 0) {
      return fail("VALIDATION_ERROR", "Debe agregar al menos una línea", 400);
    }

    const input = {
      userId: session.userId,
      fromBranchId: body.fromBranchId,
      toBranchId: body.toBranchId,
      notes: body.notes,
      lines: body.lines,
    };
    // sendNow: "Mandar ahora" crea, aprueba y despacha de una vez; sin él queda guardado sin mover nada.
    const transfer = body.sendNow === true
      ? await sendTransferNow(input, { allowAutoOpen: body.allowAutoOpen === true })
      : await createTransfer(input);

    return created(transfer);
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
