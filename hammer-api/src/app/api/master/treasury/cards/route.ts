import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { ok } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { getTreasuryCardsOverview } from "@/modules/treasury/cards-overview";

/** Tarjetas del negocio con su cuenta, corte y fecha de pago, y la presión de gastos por cuenta. */
export async function GET() {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);
    return ok(await getTreasuryCardsOverview());
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
