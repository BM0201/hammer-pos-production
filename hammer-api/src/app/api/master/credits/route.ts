import { NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated } from "@/modules/auth/access";
import { requireCsrf } from "@/modules/security/csrf";
import { toHttpErrorResponse } from "@/lib/http";
import { created, fail, ok, validationFail } from "@/lib/api/response";
import { isMaster } from "@/modules/rbac/guards";
import { listCreditInvoices, listPendingPickups, searchCreditCustomers, upsertCreditCustomer } from "@/modules/credit/service";

/** GET /api/master/credits — todo el crédito de la red: facturas, pendientes de entrega y clientes. */
export async function GET() {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    if (!isMaster(session)) return fail("FORBIDDEN", "Solo Master", 403);
    const [invoices, pickups, customers] = await Promise.all([
      listCreditInvoices({ includePaid: true }),
      listPendingPickups({}),
      searchCreditCustomers(""),
    ]);
    return ok({ invoices, pickups, customers });
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}

const customerSchema = z.object({
  customerId: z.string().optional(),
  name: z.string().trim().min(2).max(160),
  taxId: z.string().trim().max(40).optional().nullable(),
  phone: z.string().trim().max(40).optional().nullable(),
  creditLimit: z.coerce.number().min(0),
  termsDays: z.coerce.number().int().min(1).max(120),
  surchargePercent: z.coerce.number().min(0).max(50).optional(),
});

/** POST /api/master/credits — crea un cliente o cambia su límite y plazo. */
export async function POST(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    await requireCsrf(req, session);
    const parsed = customerSchema.safeParse(await req.json());
    if (!parsed.success) return validationFail(parsed.error.issues);
    return created(await upsertCreditCustomer(parsed.data, session));
  } catch (err: unknown) {
    return toHttpErrorResponse(err);
  }
}
