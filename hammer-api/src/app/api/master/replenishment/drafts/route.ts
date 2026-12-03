import { NextRequest } from "next/server";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { ok } from "@/lib/api/response";
import { toHttpErrorResponse } from "@/lib/http";
import { listReplenishmentDrafts } from "@/modules/inventory/replenishment-draft-service";
import { parseListLimit } from "@/lib/api/list-limit";

export async function GET(req: NextRequest) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);

    const { searchParams } = new URL(req.url);
    const drafts = await listReplenishmentDrafts({
      branchId: searchParams.get("branchId") || undefined,
      status: searchParams.get("status") || undefined,
      limit: parseListLimit(searchParams.get("limit"), { default: 50 }),
    });
    return ok(drafts);
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
