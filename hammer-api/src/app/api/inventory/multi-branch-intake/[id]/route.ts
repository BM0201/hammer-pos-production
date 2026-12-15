import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { toHttpErrorResponse } from "@/lib/http";
import { ok } from "@/lib/api/response";
import { getMultiBranchIntake } from "@/modules/inventory/multi-branch-intake-service";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { isMaster } from "@/modules/rbac/guards";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);

    const { id } = await params;
    const intake = await getMultiBranchIntake(id);
    // Trae costos de compra: solo quien puede registrar inventario en alguna de sus sucursales (mismo permiso que el POST).
    if (!isMaster(session) && !intake.branches.some((b) => canInBranch(session, b.branchId, CAPABILITIES.INVENTORY_MOVEMENT_POST))) {
      throw new Error("FORBIDDEN: No tienes permiso para ver esta entrada.");
    }
    return ok(intake);
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
