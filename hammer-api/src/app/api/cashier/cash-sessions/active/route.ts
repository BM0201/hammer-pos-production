import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { isMaster } from "@/modules/rbac/guards";
import { getActiveCashSessionSchema } from "@/modules/cash-session/validators";
import { getActiveCashSession, logCashSessionDenied } from "@/modules/cash-session/service";
import { getCashAutoCloseConfig } from "@/modules/cash-session/auto-close-config";
import { getOperationalDayAutoConfig } from "@/modules/operations/auto-day-config";
import { isBlindCountTime } from "@/modules/cash-session/auto-close-service";
import { toHttpErrorResponse } from "@/lib/http";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { ok, fail } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { getLatestUsdToNioRate } from "@/modules/treasury/service";

export async function GET(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);

    const { searchParams } = new URL(request.url);
    const parsed = getActiveCashSessionSchema.safeParse({
      branchId: searchParams.get("branchId"),
      physicalCashBoxId: searchParams.get("physicalCashBoxId"),
    });

    if (!parsed.success) {
      return fail("VALIDATION_ERROR", "Invalid query", 400);
    }

    const canOperateCash = canInBranch(session, parsed.data.branchId, CAPABILITIES.CASH_SESSION_OPERATE);
    const canSubmitDirectSale = canInBranch(session, parsed.data.branchId, CAPABILITIES.SALES_SUBMIT_PAYMENT);

    if (!isMaster(session) && !canOperateCash && !canSubmitDirectSale) {
      await logCashSessionDenied({
        actorUserId: session.userId,
        branchId: parsed.data.branchId,
        entityId: parsed.data.physicalCashBoxId ?? parsed.data.branchId,
        reason: "FORBIDDEN_ROLE",
        metadata: { role: session.roleCode },
      });
      return fail("FORBIDDEN", "Forbidden", 403);
    }

    const data = await getActiveCashSession(parsed.data);

    if (!data) {
      return ok(null);
    }

    // Determine if the current user is an authorized operator of this session.
    // Masters/Owners/SystemAdmins bypass the operator check; branch-level users
    // must be explicitly assigned as operators before they can collect payments.
    let canOperate = false;
    // Con rol de caja en la sucursal se usa la caja abierta, la haya abierto quien sea (una sola gaveta).
    if (isMaster(session) || canOperateCash) {
      canOperate = true;
    } else {
      const op = await prisma.cashSessionOperator.findFirst({
        where: {
          cashSessionId: data.id,
          userId: session.userId,
          isActive: true,
          revokedAt: null,
        },
        select: { id: true },
      });
      canOperate = Boolean(op);
    }

    // Conteo a ciegas: la sucursal nunca ve cuánto debe haber; se ve al cerrar el turno.
    // blindCount = hora del conteo (contando, o desde 20 min antes del cierre del negocio).
    const blindCount = data.status === "RECONCILING" || isBlindCountTime(new Date(), await getCashAutoCloseConfig(), await getOperationalDayAutoConfig());

    return ok({
      ...data,
      expectedCashAmount: null,
      blindCount,
      canOperate,
      // Solo para mostrar "US$ X equivale a C$ Y" en el conteo; los dólares no suman al contado.
      usdToNioRate: data.status === "RECONCILING" ? await getLatestUsdToNioRate() : null,
    });
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
