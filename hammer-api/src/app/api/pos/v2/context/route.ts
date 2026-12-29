import { prisma } from "@/lib/prisma";
import { assertAuthenticated } from "@/modules/auth/access";
import { getCurrentSession } from "@/modules/auth/service";
import { ok, validationFail } from "@/lib/api/response";
import { toApiErrorResponse } from "@/lib/api/errors";
import { getBranchWorkflowConfig } from "@/modules/workflow/branch-workflow";
import { CAPABILITIES, canCollectSale } from "@/modules/rbac/policies";
import { canInBranch, requireBranchCapability } from "@/modules/rbac/guards";
import { businessDateFromNow } from "@/modules/operations/service";
import { z } from "zod";
import { getCashAutoCloseConfig } from "@/modules/cash-session/auto-close-config";
import { getBlindCountStart, getCashAutoCloseInstant } from "@/modules/cash-session/auto-close-service";
import { getOperationalDayAutoConfig } from "@/modules/operations/auto-day-config";

const querySchema = z.object({
  branchId: z.string().cuid(),
});

export async function GET(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);

    const url = new URL(request.url);
    const parsed = querySchema.safeParse({ branchId: url.searchParams.get("branchId") });
    if (!parsed.success) return validationFail(parsed.error.flatten());

    const branchId = parsed.data.branchId;

    // Auditoría 2026-08-03: solo se exigía sesión — branchId nunca se
    // validaba contra el usuario. CAPABILITIES.SALES_VIEW es la misma
    // capability que ya decide si el link "Punto de Venta" aparece en el
    // sidebar (app-sidebar.tsx) — sin este chequeo, cualquier usuario
    // autenticado (de cualquier rol/sucursal) podía pedir ?branchId=<otra>
    // y ver las cajas físicas abiertas, sus operadores (nombre/usuario) y
    // el estado operativo de una sucursal ajena.
    requireBranchCapability(session, branchId, CAPABILITIES.SALES_VIEW);

    const todayBusinessDate = businessDateFromNow();

    const [workflow, cashBoxes, openSessions, todayDay, branchBlockingSession] = await Promise.all([
      getBranchWorkflowConfig(branchId),
      prisma.physicalCashBox.findMany({
        where: { branchId, isActive: true },
        include: {
          sessions: {
            where: { status: "OPEN" },
            include: {
              operators: {
                where: { isActive: true, revokedAt: null },
                include: { user: { select: { id: true, username: true, fullName: true } } },
              },
            },
            orderBy: { openedAt: "desc" },
            take: 1,
          },
        },
        orderBy: { code: "asc" },
      }),
      prisma.cashSession.findMany({
        where: {
          status: "OPEN",
          physicalCashBox: { branchId, isActive: true },
        },
        include: { physicalCashBox: true, operators: { where: { userId: session.userId, isActive: true, revokedAt: null }, select: { id: true } } },
        orderBy: { openedAt: "desc" },
      }),
      prisma.operationalDay.findFirst({
        where: { branchId, businessDate: todayBusinessDate },
        select: { id: true, lifecycle: true },
      }),
      prisma.cashSession.findFirst({
        where: {
          status: { in: ["RECONCILING", "AUTO_CLOSED_PENDING_REVIEW"] },
          physicalCashBox: { branchId, isActive: true },
        },
        select: { id: true, status: true, physicalCashBoxId: true },
        orderBy: { openedAt: "asc" },
      }),
    ]);

    const rbacCanCollect = canCollectSale(session, branchId, workflow.paymentWorkflowMode);
    // Una sola gaveta: con rol de caja, o vendiendo donde no hay fila de Cobros, se usa la caja abierta
    // de la sucursal la haya abierto quien sea. Si no, solo la caja donde uno es operador.
    const sharesBranchBox = canInBranch(session, branchId, CAPABILITIES.CASH_SESSION_OPERATE)
      || (rbacCanCollect && workflow.paymentWorkflowMode === "DIRECT_ONLY");
    const assignedSessions = openSessions.filter((s) => sharesBranchBox || s.operators.length > 0);
    const canCollectHere = rbacCanCollect
      && workflow.paymentWorkflowMode !== "QUEUE_ONLY"
      && workflow.allowSellerDirectPayment;

    const hasOpenCashSession = assignedSessions.length > 0;
    const anyOpenSessionOnBranch = cashBoxes.some(box => box.sessions.length > 0);

    let cashSessionProblem: string | null = null;
    if (canCollectHere && !hasOpenCashSession) {
      // Fase 5 (Día Operativo v2): un día abierto de fecha anterior ya NO es
      // un "problema" que impida cobrar — la próxima apertura de caja lo
      // barre a Pendiente de cierre y abre hoy de forma transparente. Antes
      // esto reportaba "STALE_OPERATIONAL_DAY_OPEN" como si hiciera falta que
      // Master interviniera; ya no hace falta, así que se quitó esa señal.
      if (!todayDay) {
        cashSessionProblem = "NO_OPERATIONAL_DAY";
      } else if (todayDay && todayDay.lifecycle !== "ACTIVE") {
        cashSessionProblem = "OPERATIONAL_DAY_CLOSED";
      } else if (branchBlockingSession?.status === "RECONCILING") {
        cashSessionProblem = "CASH_SESSION_RECONCILING";
      } else if (branchBlockingSession?.status === "AUTO_CLOSED_PENDING_REVIEW") {
        cashSessionProblem = "CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW";
      } else if (anyOpenSessionOnBranch) {
        cashSessionProblem = "USER_NOT_ASSIGNED_TO_OPEN_SESSION";
      } else if (cashBoxes.length > 1) {
        cashSessionProblem = "CASH_BOX_REQUIRES_SELECTION";
      } else {
        cashSessionProblem = "NO_OPEN_CASH_SESSION";
      }
    }

    // Aviso de contar: 20 min antes del cierre del negocio; cashAutoCloseAt es aparte (la caja se cierra sola).
    const [autoCloseConfig, businessHours] = hasOpenCashSession ? await Promise.all([getCashAutoCloseConfig(), getOperationalDayAutoConfig()]) : [null, null];
    const cashAutoCloseAt = autoCloseConfig ? getCashAutoCloseInstant(new Date(), autoCloseConfig) : null;
    const cashCountFrom = autoCloseConfig ? getBlindCountStart(new Date(), autoCloseConfig, businessHours) : null;

    return ok({
      workflow,
      cashAutoCloseAt: cashAutoCloseAt?.toISOString() ?? null,
      cashCountFrom: cashCountFrom?.toISOString() ?? null,
      permissions: {
        canSendToCashier: canInBranch(session, branchId, CAPABILITIES.POS_SEND_TO_CASHIER),
        canCollectHere,
        canCollectByRole: canCollectHere,
        canUseCashSession: canInBranch(session, branchId, CAPABILITIES.CASH_SESSION_USE),
        canCloseCash: canInBranch(session, branchId, CAPABILITIES.CASH_SESSION_OPERATE),
      },
      cashBoxes,
      assignedSessions,
      hasOpenCashSession,
      activeCashSessionId: assignedSessions[0]?.id ?? null,
      cashSessionProblem,
      messages: {
        noCashBoxes: cashBoxes.length === 0 ? "No hay cajas fisicas configuradas para esta sucursal." : null,
        noAssignedSession: !hasOpenCashSession ? "No tienes una sesion de caja abierta asignada." : null,
        cashSessionProblem: cashSessionProblem === "NO_OPERATIONAL_DAY"
          ? "No hay dia operativo abierto para esta sucursal."
          : cashSessionProblem === "CASH_SESSION_AUTO_CLOSED_PENDING_REVIEW"
            ? "Caja cerrada automaticamente y pendiente de revision."
            : cashSessionProblem === "CASH_SESSION_RECONCILING"
              ? "Caja en conciliacion. Debe completarse antes de continuar."
              : cashSessionProblem === "CASH_BOX_REQUIRES_SELECTION"
                ? "Selecciona una caja fisica para continuar."
                : null,
        permittedButNotAssigned: canCollectHere && !hasOpenCashSession
          ? "Tienes permiso para cobrar pero no estas asignado a ninguna sesion de caja abierta. Pide a un cajero que te asigne."
          : null,
      },
    });
  } catch (error) {
    return toApiErrorResponse(error);
  }
}
