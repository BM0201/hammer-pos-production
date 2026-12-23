import { ExpenseCategory } from "@prisma/client";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { ok, fail } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { requireCsrf } from "@/modules/security/csrf";
import { retainedCountSchema } from "@/modules/treasury/validators";
import { explainRetainedDifference, recordRetainedCount } from "@/modules/treasury/retained-count";

/** Contar lo guardado en la sucursal: explicar la diferencia (un movimiento por explicación) o dejar escrito que cuadra. */
export async function POST(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);
    await requireCsrf(request, session);

    const parsed = retainedCountSchema.safeParse(await request.json());
    if (!parsed.success) return fail("VALIDATION_ERROR", "Payload invalido.", 400, parsed.error.flatten());
    const { branchId, countedAmount, explain } = parsed.data;

    if (!explain) return ok(await recordRetainedCount({ branchId, countedAmount, actorUserId: session.userId }));

    const category = explain.category ? (Object.values(ExpenseCategory) as string[]).includes(explain.category) ? (explain.category as ExpenseCategory) : undefined : null;
    if (category === undefined) return fail("VALIDATION_ERROR", "Categoría de gasto inválida.", 400);
    return ok(await explainRetainedDifference({ branchId, countedAmount, ...explain, category, actorUserId: session.userId }));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
