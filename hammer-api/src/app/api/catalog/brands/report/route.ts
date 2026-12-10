import { SaleOrderStatus } from "@prisma/client";
import { getCurrentSession } from "@/modules/auth/service";
import { assertAuthenticated, assertMaster } from "@/modules/auth/access";
import { toHttpErrorResponse } from "@/lib/http";
import { ok } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { buildBrandReport, type BrandPurchase } from "@/modules/catalog/brand-report";

const SOLD = [SaleOrderStatus.PAID, SaleOrderStatus.DISPATCH_PENDING, SaleOrderStatus.DISPATCHED];

/** Por marca: qué marca prefieren, cuánto deja y existencia estimada. ?days=90&branchId= */
export async function GET(request: Request) {
  try {
    const session = await getCurrentSession();
    assertAuthenticated(session);
    assertMaster(session);
    const url = new URL(request.url);
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 90, 1), 730);
    const branchId = url.searchParams.get("branchId") || undefined;
    const from = new Date(Date.now() - days * 86_400_000);
    const orderWhere = { status: { in: SOLD }, ...(branchId ? { branchId } : {}) };

    const [saleLines, soldAll, intakes] = await Promise.all([
      prisma.saleOrderLine.findMany({
        where: { brand: { not: null }, saleOrder: { ...orderWhere, createdAt: { gte: from } } },
        select: { productId: true, brand: true, quantity: true, lineSubtotal: true, costSnapshot: true, product: { select: { name: true } } },
      }),
      prisma.saleOrderLine.groupBy({ by: ["productId", "brand"], where: { brand: { not: null }, saleOrder: orderWhere }, _sum: { quantity: true } }),
      prisma.multiBranchIntake.findMany({
        where: { kind: "ADD_STOCK", branches: { some: { status: "DONE", ...(branchId ? { branchId } : {}) } } },
        select: { linesJson: true, branches: { where: { status: "DONE", ...(branchId ? { branchId } : {}) }, select: { branchId: true } } },
      }),
    ]);

    // shortcut: lee linesJson (lo pedido), no linesOverrideJson de una sucursal corregida; cambiar si se corrigen marcas desde esa pantalla.
    const rawPurchases: Array<Omit<BrandPurchase, "productName">> = [];
    for (const intake of intakes) {
      const lines = (Array.isArray(intake.linesJson) ? intake.linesJson : []) as Array<{ productId: string; quantity: number; overrides?: Record<string, number>; unitCost?: number; brand?: string }>;
      for (const line of lines) {
        if (!line.brand) continue;
        for (const b of intake.branches) {
          const quantity = line.overrides?.[b.branchId] ?? line.quantity;
          if (quantity > 0) rawPurchases.push({ productId: line.productId, brand: line.brand, quantity, unitCost: line.unitCost ?? null });
        }
      }
    }
    const names = new Map((await prisma.product.findMany({ where: { id: { in: [...new Set(rawPurchases.map((p) => p.productId))] } }, select: { id: true, name: true } })).map((p) => [p.id, p.name]));

    return ok({
      days,
      ...buildBrandReport({
        sales: saleLines.map((l) => ({ productId: l.productId, productName: l.product.name, brand: l.brand!, quantity: Number(l.quantity), revenue: Number(l.lineSubtotal), unitCostSnapshot: l.costSnapshot === null ? null : Number(l.costSnapshot) })),
        purchases: rawPurchases.map((p) => ({ ...p, productName: names.get(p.productId) ?? p.productId })),
        soldAllTime: soldAll.map((g) => ({ productId: g.productId, brand: g.brand!, quantity: Number(g._sum.quantity ?? 0) })),
      }),
    });
  } catch (error) {
    return toHttpErrorResponse(error);
  }
}
