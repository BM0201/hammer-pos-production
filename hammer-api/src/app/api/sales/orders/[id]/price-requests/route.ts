import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { ok, created, validationFail } from "@/lib/api/response";
import { listSaleLinePriceRequests, requestSaleLinePrice } from "@/modules/sales/line-price-request";

/** GET /api/sales/orders/:id/price-requests — precios especiales pedidos para las líneas de esta venta. */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    const { id } = await context.params;
    return ok(await listSaleLinePriceRequests(id, session));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}

/** POST /api/sales/orders/:id/price-requests — el cajero pide a Master un precio especial para una línea. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(request, session);
    const parsed = z.object({
      lineId: z.string().min(1),
      unitPrice: z.coerce.number().positive(),
      note: z.string().trim().min(3, "Escribe por qué (al menos 3 letras).").max(300),
    }).safeParse(await request.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    const { id } = await context.params;
    return created(await requestSaleLinePrice({ saleOrderId: id, ...parsed.data }, session));
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
