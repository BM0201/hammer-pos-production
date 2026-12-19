import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { computeRealPerformance, managuaMonthRangeUtc, managuaNowParts } from "@/modules/finance/service";
import { readConfig as readEmergencySavingsConfig } from "@/modules/treasury/emergency-savings";

/**
 * Ganancia por producto en el mes: venta − costo = ganancia bruta; − su parte
 * del gasto operativo = ganancia neta; − el % del fondo de emergencia = lo que
 * queda libre.
 *
 * La parte del gasto se reparte por venta: cada sucursal tiene su % (gastos
 * reales del mes ÷ ventas, mismo cálculo de Finanzas › Resumen) y los gastos
 * de cuentas centrales se reparten entre todas por igual sobre la venta.
 */

export type ProductSalesRow = {
  branchId: string;
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  sales: number;
  cost: number;
  /** Unidades vendidas sin costo guardado en la línea: su ganancia sale inflada. */
  uncostedQuantity: number;
};

export type BranchExpenseRate = { branchId: string; sales: number; expenses: number };

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null);

/** % de gasto operativo por sucursal: lo suyo ÷ su venta + lo central ÷ la venta total. */
export function expenseRateByBranch(branches: BranchExpenseRate[], centralExpenses: number): Map<string, number> {
  const totalSales = branches.reduce((s, b) => s + b.sales, 0);
  const centralRate = totalSales > 0 ? centralExpenses / totalSales : 0;
  return new Map(branches.map((b) => [b.branchId, b.sales > 0 ? b.expenses / b.sales + centralRate : 0]));
}

export function buildProductProfit(lines: ProductSalesRow[], rates: Map<string, number>, emergencyPercent: number) {
  const byProduct = new Map<string, { productId: string; sku: string; name: string; quantity: number; sales: number; cost: number; expenseShare: number; uncostedQuantity: number }>();
  for (const l of lines) {
    const p = byProduct.get(l.productId) ?? { productId: l.productId, sku: l.sku, name: l.name, quantity: 0, sales: 0, cost: 0, expenseShare: 0, uncostedQuantity: 0 };
    p.quantity += l.quantity;
    p.sales += l.sales;
    p.cost += l.cost;
    p.uncostedQuantity += l.uncostedQuantity;
    p.expenseShare += l.sales * (rates.get(l.branchId) ?? 0);
    byProduct.set(l.productId, p);
  }
  return [...byProduct.values()]
    .map((p) => {
      const grossProfit = p.sales - p.cost;
      const netProfit = grossProfit - p.expenseShare;
      const emergency = (p.sales * emergencyPercent) / 100;
      const free = netProfit - emergency;
      return {
        productId: p.productId,
        sku: p.sku,
        name: p.name,
        quantity: Math.round(p.quantity * 10000) / 10000,
        sales: round2(p.sales),
        cost: round2(p.cost),
        grossProfit: round2(grossProfit),
        grossMarginPercent: pct(grossProfit, p.sales),
        expenseShare: round2(p.expenseShare),
        netProfit: round2(netProfit),
        netMarginPercent: pct(netProfit, p.sales),
        emergency: round2(emergency),
        free: round2(free),
        freePercent: pct(free, p.sales),
        missingCost: p.uncostedQuantity > 0,
      };
    })
    .sort((a, b) => b.free - a.free);
}

export async function getProductProfit(input: { branchId?: string | null; year?: number; month?: number }) {
  const now = managuaNowParts();
  const year = input.year ?? now.year;
  const month = input.month ?? now.month;
  const branchId = input.branchId ?? null;
  const { start, end } = managuaMonthRangeUtc(year, month);

  const [perf, emergencyConfig, lines] = await Promise.all([
    // Siempre toda la red: los gastos de cuentas centrales se reparten entre todas las sucursales.
    computeRealPerformance(null, start, end, { monthlyTotal: 0 }),
    readEmergencySavingsConfig(prisma),
    prisma.$queryRaw<Array<{ branch_id: string; product_id: string; sku: string; name: string; quantity: number; sales: number; cost: number; uncosted_quantity: number; uncosted_sales: number }>>`
      SELECT
        o."branchId"                                                         AS branch_id,
        l."productId"                                                        AS product_id,
        pr.sku,
        pr.name,
        SUM(l.quantity)::float8                                              AS quantity,
        SUM(l."lineSubtotal")::float8                                        AS sales,
        SUM(COALESCE(l."costSnapshot", 0) * l.quantity)::float8              AS cost,
        SUM(CASE WHEN COALESCE(l."costSnapshot", 0) <= 0 THEN l.quantity ELSE 0 END)::float8 AS uncosted_quantity,
        SUM(CASE WHEN COALESCE(l."costSnapshot", 0) <= 0 THEN l."lineSubtotal" ELSE 0 END)::float8 AS uncosted_sales
      FROM "SaleOrderLine" l
      INNER JOIN "SaleOrder" o ON o.id = l."saleOrderId"
      INNER JOIN "Product" pr ON pr.id = l."productId"
      WHERE o.status IN ('PAID', 'DISPATCH_PENDING', 'DISPATCHED')
        AND o.id IN (
          SELECT p."saleOrderId" FROM "Payment" p
          WHERE p.status = 'POSTED' AND p."paidAt" >= ${start} AND p."paidAt" < ${end}
        )
        ${branchId ? Prisma.sql`AND o."branchId" = ${branchId}` : Prisma.empty}
      GROUP BY o."branchId", l."productId", pr.sku, pr.name
    `,
  ]);

  const branchRates = perf.byBranch.map((b) => ({ branchId: b.branchId, sales: b.netSales, expenses: b.operatingExpenses }));
  const rates = expenseRateByBranch(branchRates, perf.central.operatingExpenses);
  const rows = buildProductProfit(
    lines.map((l) => ({ branchId: l.branch_id, productId: l.product_id, sku: l.sku, name: l.name, quantity: l.quantity, sales: l.sales, cost: l.cost, uncostedQuantity: l.uncosted_quantity })),
    rates,
    emergencyConfig.percent,
  );
  const sum = (k: "sales" | "cost" | "grossProfit" | "expenseShare" | "netProfit" | "emergency" | "free") => round2(rows.reduce((s, r) => s + r[k], 0));
  const totals = { sales: sum("sales"), cost: sum("cost"), grossProfit: sum("grossProfit"), expenseShare: sum("expenseShare"), netProfit: sum("netProfit"), emergency: sum("emergency"), free: sum("free") };

  return {
    period: { year, month },
    branchId,
    emergencyPercent: emergencyConfig.percent,
    expenseRates: perf.byBranch
      .filter((b) => !branchId || b.branchId === branchId)
      .map((b) => ({ branchId: b.branchId, branchCode: b.branchCode, branchName: b.branchName, sales: b.netSales, expenses: b.operatingExpenses, percent: Math.round((rates.get(b.branchId) ?? 0) * 1000) / 10 })),
    centralExpenses: perf.central.operatingExpenses,
    totals: { ...totals, netMarginPercent: pct(totals.netProfit, totals.sales), freePercent: pct(totals.free, totals.sales) },
    missingCostCount: rows.filter((r) => r.missingCost).length,
    /** Venta de líneas sin costo guardado: su ganancia sale inflada. */
    uncostedSales: round2(lines.reduce((s, l) => s + l.uncosted_sales, 0)),
    rows,
  };
}
