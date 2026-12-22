import { Prisma, PrismaClient, PaymentStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { excludeDerivedStockGroupMembers } from "@/modules/catalog/service";
import { listSupplierPayables } from "@/modules/purchase-orders/payables";
import { isCountableTreasuryExpenseEntry, payrollEmployerCostPaid } from "@/modules/finance/expense-rules";
import { getExpenseLedger } from "@/modules/finance/expense-ledger";
import { isOutsideOperation, OUTSIDE_OPERATION_CATEGORIES } from "@/modules/finance/expense-groups";

export { isCountableTreasuryExpenseEntry, payrollEmployerCostPaid };

type DbClient = PrismaClient | Prisma.TransactionClient;

/**
 * Servicio central de Finanzas & Contabilidad.
 *
 * Fuente ÚNICA y oficial de las métricas financieras que antes vivían dispersas
 * (proyección comercial del inventario en catalog-inventory, gastos, planilla,
 * desempeño real). Inventario ya no es responsable del cálculo de venta potencial
 * ni del margen bruto: eso vive aquí.
 */

const SALE_OUT_TYPES = ["SALE_OUT", "PACKAGE_SALE_OUT", "LOOSE_UNIT_SALE_OUT"] as const;
// Devoluciones que reingresan inventario VENDIBLE: reducen el costo de ventas.
// RETURN_IN_DAMAGED queda fuera a propósito: esa mercadería ya no es vendible,
// su costo permanece consumido (merma) — regla contable correcta.
const SELLABLE_RETURN_IN_TYPES = ["RETURN_IN", "LOOSE_UNIT_RETURN_IN"] as const;

function num(value: Prisma.Decimal | number | null | undefined): number {
  return Number(value ?? 0);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Auditoría 2026-07-22 (ALTO Finanzas, resuelto): reportes de meses ya
 * cerrados cambiaban retroactivamente al anular una venta que cruza el
 * corte de mes. Causa: el filtro de pagos usaba el status ACTUAL
 * (payment.status=POSTED, saleOrder.status≠CANCELLED) en vez del estado
 * "vigente al cierre del período" — así que cancelar en julio una venta de
 * junio hacía desaparecer esa venta de un reporte de junio vuelto a generar
 * en agosto, aunque en junio (cuando cerró ese período) la venta seguía
 * siendo válida.
 *
 * Decisión de diseño (igual que la práctica contable estándar: un período
 * cerrado no se reabre — la reversión se asienta en el período en que
 * ocurre, no reescribiendo el original): un pago cuenta para el período
 * [start, end) si seguía POSTED, o si se anuló pero la anulación
 * (SaleOrder.cancelledAt, sellado en cancelSaleOrder) ocurrió DESPUÉS de
 * que ese período cerrara. Esto no requiere migración: cancelledAt ya
 * existe y se sella en la misma transacción que voidea el pago.
 *
 * El lado del costo (COGS) ya era correcto sin tocar nada: cogsOut/
 * cogsReturned se calculan por la fecha REAL del InventoryMovement
 * (SALE_OUT en el mes de la venta, RETURN_IN en el mes de la anulación),
 * sin ningún filtro de status — por eso nunca cambia retroactivamente.
 */
/**
 * Ventas al crédito donde el cliente se llevó efectivo en vez del producto: no hay
 * salida de inventario, así que su costo es el efectivo entregado.
 * shortcut: una anulada deja de contar también en su mes original; afinar con cancelledAt si llega a importar.
 */
function fetchCashHandedSales(branchId: string | null, start: Date, end: Date, db: DbClient) {
  return db.saleOrder.findMany({
    where: { ...(branchId ? { branchId } : {}), cashHandedAmount: { gt: 0 }, status: { not: "CANCELLED" }, createdAt: { gte: start, lt: end } },
    select: { branchId: true, cashHandedAmount: true, createdAt: true },
  });
}

export function paymentValidAsOfPeriodEnd(end: Date, branchId: string | null): Prisma.PaymentWhereInput {
  return {
    saleOrder: branchId ? { branchId } : {},
    OR: [
      { status: PaymentStatus.POSTED },
      { status: PaymentStatus.VOIDED, saleOrder: { cancelledAt: { gte: end } } },
    ],
  };
}

/**
 * Límites del mes contable en hora de Managua (UTC-6, Nicaragua no usa DST):
 * medianoche Managua del día 1 = 06:00 UTC. Antes se cortaba en medianoche UTC,
 * lo que empujaba las ventas de 6pm-12am Managua del último día al mes siguiente.
 */
export function managuaMonthRangeUtc(year: number, month: number) {
  return {
    start: new Date(Date.UTC(year, month - 1, 1, 6)),
    end: new Date(Date.UTC(year, month, 1, 6)),
  };
}

/** Año/mes "actuales" según el calendario de Managua (no el del servidor). */
export function managuaNowParts(now: Date = new Date()) {
  const ymd = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Managua", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const [year, month] = ymd.split("-").map(Number);
  return { year, month };
}

export type FinanceSummaryInput = {
  branchId?: string | null;
  year?: number;
  month?: number; // 1-12
};

export type FinanceSummary = {
  period: { year: number; month: number; start: string; end: string };
  branchId: string | null;
  inventoryProjection: {
    inventoryValue: number;
    potentialRevenue: number;
    potentialGrossProfit: number;
    potentialGrossMarginPercent: number | null;
    productsWithoutPrice: number;
    productsWithoutCost: number;
  };
  operatingExpenses: {
    monthlyTotal: number;
    periodTotal: number;
    byCategory: Array<{ category: string; amount: number }>;
    byBranch: Array<{ branchId: string; branchCode: string | null; amount: number }>;
  };
  payroll: {
    payrollTotal: number;
    employerCostTotal: number;
    pendingPayrollTotal: number;
  };
  realPerformance: {
    grossSales: number;
    refunds: number;
    netSales: number;
    cogs: number;
    grossProfit: number;
    grossMarginPercent: number | null;
    /** Gastos pagados desde caja de sucursal en el período (luz, agua, compras del momento…), sin planilla. */
    cashExpenses: number;
    /** prompt-tesoreria-cerrar-circuito.md H-2 — gastos/pagos a proveedor pagados desde una cuenta bancaria registrada (recordAccountPaymentTx), sin planilla ni comisión de tarjeta. */
    bankExpenses: number;
    /** Comisión que cobra el banco al liquidar las ventas con tarjeta (CARD_FEE). Línea propia: con tarjeta se cobra 6% más y aquí se ve lo que se va. */
    cardFees: number;
    /** prompt-tesoreria-cerrar-circuito.md H-3 — gastos pagados con efectivo retenido en caja fuerte (recordRetainedCashExpenseTx), sin anulados. */
    retainedCashExpenses: number;
    /**
     * Costo EMPRESA de la planilla desembolsada (PAID) en el período: el neto
     * pagado escalado a employerCost (incluye retenciones, INSS patronal,
     * INATEC y provisiones). Línea propia — ver computeRealPerformance.
     */
    payrollPaid: number;
    /** Total de gastos REALES del período = cashExpenses + bankExpenses + cardFees + retainedCashExpenses + payrollPaid. */
    operatingExpenses: number;
    /** Sobrante de caja: diferencia positiva (contado − esperado, C$) de las cajas cerradas en el período. Ingreso aparte, suma a operatingProfit. */
    cashOverages: number;
    /** Cada caja con sobrante, para que Master la revise. */
    cashOverageItems: CashOverageItem[];
    /** Faltante de caja: diferencia negativa de las cajas cerradas, en positivo. Esa plata ya contó como venta y no está: resta a operatingProfit. */
    cashShortages: number;
    /** Cada caja con faltante (amount en positivo). */
    cashShortageItems: CashOverageItem[];
    /** Gastos de cuentas centrales sin sucursal (banco central, comisión de tarjeta): la fila "Central" para que las sucursales sumen el total. */
    central: { bankExpenses: number; cardFees: number; operatingExpenses: number };
    /** Presupuesto mensual configurado (OperatingExpense) — referencia, no se resta. */
    expensesBudgetMonthly: number;
    operatingProfit: number;
    estimatedNetProfit: number;
    /**
     * prompt-cxp.md Fase 3 — INFORMACIÓN, no se resta de operatingProfit (ver
     * fetchTreasuryExpenseEntries: el pago de una orden de compra ya se
     * excluyó de ahí porque su costo entra por COGS al vender, no acá).
     * purchasesPaid: pagado a proveedores contra órdenes de compra EN el
     * período. payablesOpen: saldo pendiente total a la fecha de corte
     * (`end`, no "ahora") — mismo criterio que paymentValidAsOfPeriodEnd,
     * un pago o una recepción posteriores al corte no deben mover el
     * número de un período ya cerrado.
     */
    purchasesPaid: number;
    payablesOpen: number;
    /**
     * 2026-11-26 — salió plata pero NO es costo de operar (expense-groups.ts):
     * equipo y mejoras del local (inversión) y gastos personales del dueño
     * (retiro). Información aparte, NO se resta de operatingProfit.
     */
    outsideOperation: { equipment: number; ownerPersonal: number; total: number };
    byBranch: Array<{
      branchId: string;
      branchCode: string | null;
      branchName: string | null;
      grossSales: number;
      refunds: number;
      netSales: number;
      cogs: number;
      grossProfit: number;
      grossMarginPercent: number | null;
      cashExpenses: number;
      bankExpenses: number;
      cardFees: number;
      retainedCashExpenses: number;
      payrollPaid: number;
      operatingExpenses: number;
      cashOverages: number;
      cashShortages: number;
      operatingProfit: number;
    }>;
  };
};

export type CashOverageItem = {
  cashSessionId: string;
  branchId: string;
  branchCode: string | null;
  cashBoxCode: string | null;
  closedAt: string;
  closedByName: string | null;
  amount: number;
};

/**
 * Sobrante y faltante de caja (pedido 2026-11-21: "la diferencia positiva debe
 * contarse"; 2026-11-25: el faltante resta igual, si no la utilidad sale inflada).
 * Solo cajas ya cerradas con conteo real — AUTO_CLOSED_PENDING_REVIEW no tiene
 * conteo todavía. Si Master corrige un cobro después, syncCashSessionSnapshotTx
 * recalcula differenceAmount y esto cambia solo.
 * shortcut: solo C$; un sobrante en dólares no entra todavía, sumarlo cuando haya ventas en US$ reales.
 */
async function fetchCashDifferences(branchId: string | null, start: Date, end: Date, db: DbClient) {
  return db.cashSession.findMany({
    where: {
      status: { in: ["CLOSED", "AUTO_CLOSED", "PERMANENTLY_CLOSED"] },
      closedAt: { gte: start, lt: end },
      differenceAmount: { not: 0 },
      ...(branchId ? { physicalCashBox: { branchId } } : {}),
    },
    select: {
      id: true, closedAt: true, differenceAmount: true,
      physicalCashBox: { select: { code: true, branchId: true } },
      closedBy: { select: { fullName: true, username: true } },
    },
    orderBy: { closedAt: "desc" },
  });
}

/**
 * Proyección comercial del inventario (NO es utilidad real): valor a costo vs valor
 * de venta potencial y margen bruto potencial. Excluye miembros derivados de fusiones
 * (su stock vive en el canónico) para no doblar el conteo.
 */
async function computeInventoryProjection(branchId?: string | null) {
  // excludeDerivedStockGroupMembers() devuelve { NOT: {...} } → se aplica al product
  // para no contar los miembros derivados de una fusión (su stock vive en el canónico).
  const balanceWhere: Prisma.InventoryBalanceWhereInput = {
    ...(branchId ? { branchId } : {}),
    product: { isActive: true, ...excludeDerivedStockGroupMembers() },
  };

  const [balances, settings] = await Promise.all([
    prisma.inventoryBalance.findMany({
      where: balanceWhere,
      select: {
        branchId: true,
        productId: true,
        quantityOnHand: true,
        inventoryValue: true,
        weightedAverageCost: true,
        product: { select: { standardSalePrice: true } },
      },
    }),
    prisma.branchProductSetting.findMany({
      where: { ...(branchId ? { branchId } : {}), branchPrice: { not: null } },
      select: { branchId: true, productId: true, branchPrice: true },
    }),
  ]);

  const branchPriceByKey = new Map<string, number>();
  for (const s of settings) {
    const bp = num(s.branchPrice);
    if (bp > 0) branchPriceByKey.set(`${s.productId}:${s.branchId}`, bp);
  }

  let inventoryValue = 0;
  let potentialRevenue = 0;
  const productsNoPrice = new Set<string>();
  const productsNoCost = new Set<string>();

  for (const row of balances) {
    const qty = Math.max(0, num(row.quantityOnHand));
    inventoryValue += num(row.inventoryValue);
    // La valorización potencial sigue usando standardSalePrice como estimacion cuando
    // no hay precio de sucursal (reporte de valorizacion, no precio de venta real).
    // El contador "sin precio" en cambio debe reflejar precio de sucursal genuino,
    // igual que el resto del sistema tras quitar el fallback global de venta.
    const branchPrice = branchPriceByKey.get(`${row.productId}:${row.branchId}`);
    const effectivePrice = branchPrice ?? Math.max(0, num(row.product.standardSalePrice));
    potentialRevenue += qty * effectivePrice;
    if (branchPrice === undefined) productsNoPrice.add(row.productId);
    if (qty > 0 && num(row.weightedAverageCost) <= 0) productsNoCost.add(row.productId);
  }

  const potentialGrossProfit = potentialRevenue - inventoryValue;
  const potentialGrossMarginPercent =
    potentialRevenue > 0 ? Math.round((potentialGrossProfit / potentialRevenue) * 1000) / 10 : null;

  return {
    inventoryValue: round2(inventoryValue),
    potentialRevenue: round2(potentialRevenue),
    potentialGrossProfit: round2(potentialGrossProfit),
    potentialGrossMarginPercent,
    productsWithoutPrice: productsNoPrice.size,
    productsWithoutCost: productsNoCost.size,
  };
}

/**
 * Gastos operativos configurados VIGENTES en el período: total mensual, por
 * categoría y por sucursal. Sin el filtro de vigencia, un gasto de nómina de
 * mayo (effectiveTo puntual) seguiría sumando en el presupuesto de julio.
 */
async function computeOperatingExpenses(branchId: string | null, start: Date, end: Date) {
  const where: Prisma.OperatingExpenseWhereInput = {
    isActive: true,
    // prompt-gastos-semana-quincena.md Fase 1 — ESTE es el presupuesto
    // mensual configurado: RECURRING (alquiler) y PAYROLL_SYNC (costo
    // laboral del mes — siempre fue una categoría más de este total, antes
    // y después de este fix) cuentan. Un gasto puntual del POS (kind:PAID)
    // ya NO entra acá — antes se sumaba como gasto de todos los meses
    // siguientes (el bug de fondo de este doc).
    kind: { not: "PAID" },
    category: { notIn: [...OUTSIDE_OPERATION_CATEGORIES] },
    ...(branchId ? { branchId } : {}),
    effectiveFrom: { lt: end },
    // Cubre recurrentes sin fecha de fin y recurrentes con un effectiveTo
    // futuro (ej. un presupuesto que se dio de baja a mitad de mes).
    OR: [{ effectiveTo: null }, { effectiveTo: { gte: start } }],
  };
  const [byCategoryRaw, byBranchRaw, branches] = await Promise.all([
    prisma.operatingExpense.groupBy({ by: ["category"], where, _sum: { amount: true } }),
    prisma.operatingExpense.groupBy({ by: ["branchId"], where, _sum: { amount: true } }),
    prisma.branch.findMany({ select: { id: true, code: true } }),
  ]);
  const branchCode = new Map(branches.map((b) => [b.id, b.code]));
  const monthlyTotal = byCategoryRaw.reduce((sum, r) => sum + num(r._sum.amount), 0);

  return {
    monthlyTotal: round2(monthlyTotal),
    // Gasto recurrente mensual = gasto del periodo (los OperatingExpense son mensuales).
    periodTotal: round2(monthlyTotal),
    byCategory: byCategoryRaw
      .map((r) => ({ category: r.category as string, amount: round2(num(r._sum.amount)) }))
      .sort((a, b) => b.amount - a.amount),
    byBranch: byBranchRaw
      .map((r) => ({ branchId: r.branchId, branchCode: branchCode.get(r.branchId) ?? null, amount: round2(num(r._sum.amount)) }))
      .sort((a, b) => b.amount - a.amount),
  };
}

/** Planilla: desembolsos pagados en el período y pendientes por pagar. */
async function computePayroll(branchId: string | null, year: number, month: number) {
  // scheduledDate es una fecha pura (medianoche UTC): límites en UTC explícito.
  // Antes usaba `new Date(year, month-1, 1)` = zona horaria DEL SERVIDOR, con
  // resultados distintos entre local y Vercel.
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 1));
  const disbWhere: Prisma.PayrollDisbursementWhereInput = {
    scheduledDate: { gte: start, lt: end },
    ...(branchId ? { branchId } : {}),
  };
  const [paid, pending, employerCost] = await Promise.all([
    prisma.payrollDisbursement.aggregate({
      where: { ...disbWhere, status: "PAID" },
      _sum: { amount: true },
    }),
    prisma.payrollDisbursement.aggregate({
      where: { ...disbWhere, status: "PENDING" },
      _sum: { amount: true },
    }),
    // Costo patronal: de la corrida completa POSTED, no se desembolsa en mitades
    prisma.payrollRun.aggregate({
      where: { year, month, status: "POSTED", ...(branchId ? { branchId } : {}) },
      _sum: { totalEmployerCost: true },
    }),
  ]);
  return {
    payrollTotal: round2(num(paid._sum.amount)),
    employerCostTotal: round2(num(employerCost._sum.totalEmployerCost)),
    pendingPayrollTotal: round2(num(pending._sum.amount)),
  };
}

/**
 * Desempeño REAL del periodo (utilidad de verdad, no proyección):
 *  netSales = pagos POSTED del periodo; cogs = costo de los movimientos de salida por
 *  venta (cantidad × costo base); grossProfit = netSales − cogs; operatingProfit =
 *  grossProfit − (cashExpenses + payrollPaid).
 *
 * CRITERIO PLANILLA (sin doble conteo):
 *  - La planilla entra como LÍNEA PROPIA valorada a costo EMPRESA (employerCost:
 *    bruto + INSS patronal + INATEC + provisiones), no al neto desembolsado ni al
 *    grossSalary. Como los desembolsos registran el NETO (mitades del netPay),
 *    cada desembolso pagado se escala por employerCost/netPay de su PayrollLine.
 *  - Del lado caja se excluye TODO egreso vinculado a planilla: los EXPENSE_OUT
 *    de desembolsos (payrollDisbursements: none) y los EXPENSE_OUT de partidas de
 *    OperatingExpense categorizadas PAYROLL pagadas desde caja. Así la nómina no
 *    se cuenta dos veces (una por la línea de planilla y otra como gasto de caja).
 */
type TreasuryExpenseEntry = { amount: number; occurredAt: Date; branchId: string | null; kind: "BANK" | "CARD_FEE" | "RETAINED_CASH" };

/**
 * prompt-tesoreria-cerrar-circuito.md H-2/H-3 — el otro sumidero de gasto
 * real que este módulo no veía: un pago desde cuenta bancaria
 * (recordAccountPaymentTx, treasury/service.ts) o un gasto pagado con
 * efectivo retenido (recordRetainedCashExpenseTx) bajan el saldo de
 * tesorería, pero solo CashMovement EXPENSE_OUT (gaveta abierta) contaba acá.
 *
 * Exclusiones, mismo criterio que cashExpenseMovs de abajo:
 *  - PAYROLL fuera: entra por su línea propia a costo empresa
 *    (payrollEmployerCostPaid), no al neto pagado — doble-contarla la
 *    inflaría.
 *  - Un gasto de efectivo retenido ANULADO tampoco cuenta. La reversión que
 *    escribe voidRetainedCashExpense es una fila IN RECONCILIATION —
 *    invisible para este filtro (direction=OUT, entryType EXPENSE/
 *    SUPPLIER_PAYMENT) — Y no reutiliza expensePaymentId (TreasuryEntry.
 *    expensePaymentId es @unique, así que la reversión no podría tener el
 *    mismo). Sin este chequeo, un gasto anulado seguiría bajando la utilidad
 *    para siempre. Se usa OperatingExpense.isActive (que voidRetainedCashExpense
 *    sí apaga) en vez de perseguir la reversión.
 *
 * No hay solape con CashMovement EXPENSE_OUT hoy: recordAccountPaymentTx/
 * recordRetainedCashExpenseTx nunca crean un CashMovement, y
 * createOperatingExpense(registerCashMovement:true) nunca crea un
 * TreasuryEntry — universos disjuntos. El chequeo de PAYROLL/isActive de acá
 * sigue aplicando si eso cambia: expensePaymentId es la trazabilidad que el
 * schema ya declara para esto.
 *
 * CARD_FEE (prompt-tesoreria-cerrar-circuito.md H-1/Fase 2,
 * confirmCardSettlementTx) también entra: es gasto financiero real (la
 * comisión que cobra el adquirente al liquidar), no gasto operativo de
 * sucursal. Sale siempre de la cuenta SETTLEMENT-CENTRAL (branchId null,
 * findOrCreateSettlementAccountTx) — cae en el bucket BANK más abajo (no es
 * SAFE) y, al no tener sucursal, queda sin atribuir a ningún byBranch, igual
 * que cualquier otro gasto de cuenta central.
 *
 * prompt-cxp.md Fase 3 — EXCLUSIÓN NUEVA, la razón de prioridad de ese
 * trabajo: un SUPPLIER_PAYMENT con purchaseOrderId (Fase 2 de ese doc) es
 * un pago de MERCADERÍA — su costo ya entra a la utilidad como COGS cuando
 * el producto se vende (resolveCostChain, catalog/effective-pricing.ts).
 * Contarlo TAMBIÉN acá como gasto operativo lo infla dos veces: una vez al
 * vender (costo de la línea), otra vez al pagarle al proveedor. Un
 * SUPPLIER_PAYMENT sin purchaseOrderId (servicios, fletes de terceros, lo
 * que sea que no pasó por una orden) sigue contando igual que siempre — la
 * exclusión es específica al vínculo, no al entryType.
 *
 * NO TOCAR esta exclusión sin entender esto primero: quien la revierta
 * infla el gasto y desinfla la utilidad dos veces, en silencio, para toda
 * orden de compra pagada.
 *
 * prompt-gastos-semana-quincena.md Fase 2.2 — movida a expense-rules.ts
 * (misma lógica, cero cambios) para que expense-ledger.ts pueda reusar
 * EXACTAMENTE esta regla sobre su propia consulta (select más rico) sin
 * arriesgar que las dos un día decidan cosas distintas para la misma fila.
 */
export async function fetchTreasuryExpenseEntries(
  branchId: string | null,
  start: Date,
  end: Date,
  db: DbClient = prisma,
): Promise<TreasuryExpenseEntry[]> {
  const entries = await db.treasuryEntry.findMany({
    where: {
      direction: "OUT",
      entryType: { in: ["EXPENSE", "SUPPLIER_PAYMENT", "CARD_FEE"] },
      // Totales en C$ sin conversión automática: una fila en USD sumaría dólares como córdobas.
      currencyCode: "NIO",
      occurredAt: { gte: start, lt: end },
      ...(branchId ? { account: { is: { branchId } } } : {}),
    },
    select: {
      amount: true,
      occurredAt: true,
      expensePaymentId: true,
      purchaseOrderId: true,
      entryType: true,
      account: { select: { branchId: true, type: true } },
    },
  });

  const expensePaymentIds = entries.map((e) => e.expensePaymentId).filter((id): id is string => id !== null);
  const linkedExpenses = expensePaymentIds.length > 0
    ? await db.operatingExpense.findMany({
        where: { id: { in: expensePaymentIds } },
        select: { id: true, category: true, isActive: true },
      })
    : [];
  const linkedById = new Map(linkedExpenses.map((e) => [e.id, e]));

  return entries
    .filter((e) => isCountableTreasuryExpenseEntry(e, linkedById.get(e.expensePaymentId ?? "")))
    // Equipo/mejoras y personal del dueño no son gasto operativo (expense-groups.ts).
    .filter((e) => !isOutsideOperation(linkedById.get(e.expensePaymentId ?? "")?.category))
    .map((e) => ({
      amount: num(e.amount),
      occurredAt: e.occurredAt,
      branchId: e.account.branchId,
      kind: e.entryType === "CARD_FEE" ? ("CARD_FEE" as const) : e.account.type === "SAFE" || e.account.type === "CUSTODY" ? ("RETAINED_CASH" as const) : ("BANK" as const),
    }));
}

export async function computeRealPerformance(
  branchId: string | null,
  start: Date,
  end: Date,
  operatingExpenses: { monthlyTotal: number },
  db: DbClient = prisma,
) {
  const branchFilter = branchId ? { branchId } : {};
  const [payments, refunds, movements, branches, expenseLedger, purchasesPaidAgg, supplierPayables, cashDifferences, cashHandedSales] = await Promise.all([
    db.payment.findMany({
      where: {
        paidAt: { gte: start, lt: end },
        ...paymentValidAsOfPeriodEnd(end, branchId),
      },
      select: { amount: true, saleOrder: { select: { branchId: true } } },
    }),
    db.refund.findMany({
      where: { ...branchFilter, status: "POSTED", postedAt: { gte: start, lt: end } },
      select: { amount: true, branchId: true },
    }),
    db.inventoryMovement.findMany({
      where: {
        ...branchFilter,
        movementType: { in: [...SALE_OUT_TYPES, ...SELLABLE_RETURN_IN_TYPES] },
        createdAt: { gte: start, lt: end },
      },
      select: { quantity: true, unitCost: true, movementType: true, branchId: true },
    }),
    db.branch.findMany({ select: { id: true, code: true, name: true } }),
    // prompt-gastos-semana-quincena.md Fase 2.2 — ÚNICA fuente de los gastos
    // reales del período (caja + banco/retenido/comisión + planilla pagada a
    // costo empresa): antes eran 3 consultas separadas acá Y otras 3 (casi)
    // iguales en expense-ledger.ts para el libro — ahora las dos cuentan
    // EXACTAMENTE lo mismo porque es LA MISMA consulta.
    getExpenseLedger({ start, end, branchId, basis: "PAID" }, db),
    // prompt-cxp.md Fase 3 — purchasesPaid: lo que el libro excluye (pagos de
    // mercadería, ya no cuentan como gasto operativo) se cuenta acá aparte,
    // como información de flujo de caja.
    db.treasuryEntry.aggregate({
      where: {
        direction: "OUT",
        entryType: "SUPPLIER_PAYMENT",
        purchaseOrderId: { not: null },
        occurredAt: { gte: start, lt: end },
        ...(branchId ? { account: { is: { branchId } } } : {}),
      },
      _sum: { amount: true },
    }),
    // payablesOpen: saldo pendiente a la fecha de CORTE (end), no "ahora" —
    // un período ya cerrado no debe moverse por un pago o recepción
    // posteriores (ver asOf en payables.ts).
    listSupplierPayables({ branchId, onlyOpen: true, asOf: end }, db),
    fetchCashDifferences(branchId, start, end, db),
    fetchCashHandedSales(branchId, start, end, db),
  ]);
  const overages = cashDifferences.filter((o) => num(o.differenceAmount) > 0);
  const shortages = cashDifferences.filter((o) => num(o.differenceAmount) < 0);

  const branchMeta = new Map(branches.map((b) => [b.id, { code: b.code, name: b.name }]));

  type BranchAcc = {
    grossSales: number; refunds: number; cogsOut: number; cogsReturned: number;
    cashExpenses: number; bankExpenses: number; cardFees: number; retainedCashExpenses: number; payrollPaid: number;
    cashOverages: number; cashShortages: number;
  };
  const perBranch = new Map<string, BranchAcc>();
  const acc = (id: string): BranchAcc => {
    let entry = perBranch.get(id);
    if (!entry) {
      entry = { grossSales: 0, refunds: 0, cogsOut: 0, cogsReturned: 0, cashExpenses: 0, bankExpenses: 0, cardFees: 0, retainedCashExpenses: 0, payrollPaid: 0, cashOverages: 0, cashShortages: 0 };
      perBranch.set(id, entry);
    }
    return entry;
  };

  for (const p of payments) acc(p.saleOrder.branchId).grossSales += num(p.amount);
  for (const r of refunds) acc(r.branchId).refunds += num(r.amount);
  for (const o of overages) acc(o.physicalCashBox.branchId).cashOverages += num(o.differenceAmount);
  for (const o of shortages) acc(o.physicalCashBox.branchId).cashShortages -= num(o.differenceAmount);
  for (const m of movements) {
    const cost = num(m.quantity) * num(m.unitCost);
    if ((SALE_OUT_TYPES as readonly string[]).includes(m.movementType)) acc(m.branchId).cogsOut += cost;
    else acc(m.branchId).cogsReturned += cost;
  }
  for (const s of cashHandedSales) acc(s.branchId).cogsOut += num(s.cashHandedAmount);
  // prompt-gastos-semana-quincena.md Fase 2.2 — cada fila del libro ya trae
  // su `source`; se mapea a la MISMA forma de acumulador que antes (BANCO y
  // COMISION_TARJETA siguen cayendo juntas en bankExpenses — la comisión de
  // tarjeta ya era "BANK" antes de que el libro la distinguiera por nombre,
  // esto no cambia ese total, solo de dónde sale).
  // Cuenta bancaria CENTRAL (branchId null, ej. SETTLEMENT/pagos generales) no
  // tiene una sucursal a la que atribuirse — cuenta en el total consolidado,
  // fuera de todo byBranch. Solo puede pasar con BANCO/COMISION_TARJETA: las
  // cuentas SAFE siempre tienen branchId (findSafeAccountForBranch las exige).
  // 2026-11-25: la comisión de tarjeta va en su propia línea (cardFees), ya no dentro de bankExpenses.
  let unattributedBankExpenses = 0;
  let unattributedCardFees = 0;
  const outside = { equipment: 0, ownerPersonal: 0 };
  for (const row of expenseLedger.rows) {
    if (row.source !== "PLANILLA" && isOutsideOperation(row.category)) {
      if (row.category === "EQUIPMENT") outside.equipment += row.amount;
      else outside.ownerPersonal += row.amount;
      continue;
    }
    if (row.source === "CAJA") { acc(row.branchId!).cashExpenses += row.amount; continue; }
    if (row.source === "PLANILLA") { acc(row.branchId!).payrollPaid += row.amount; continue; }
    if (row.source === "EFECTIVO_RETENIDO") { acc(row.branchId!).retainedCashExpenses += row.amount; continue; }
    if (row.source === "COMISION_TARJETA") {
      if (!row.branchId) { unattributedCardFees += row.amount; continue; }
      acc(row.branchId).cardFees += row.amount;
      continue;
    }
    if (row.source === "BANCO") {
      if (!row.branchId) { unattributedBankExpenses += row.amount; continue; }
      acc(row.branchId).bankExpenses += row.amount;
    }
  }

  const byBranch = [...perBranch.entries()]
    .map(([id, b]) => {
      const netSales = b.grossSales - b.refunds;
      const cogs = b.cogsOut - b.cogsReturned;
      const grossProfit = netSales - cogs;
      const realExpenses = b.cashExpenses + b.bankExpenses + b.cardFees + b.retainedCashExpenses + b.payrollPaid;
      return {
        branchId: id,
        branchCode: branchMeta.get(id)?.code ?? null,
        branchName: branchMeta.get(id)?.name ?? null,
        grossSales: round2(b.grossSales),
        refunds: round2(b.refunds),
        netSales: round2(netSales),
        cogs: round2(cogs),
        grossProfit: round2(grossProfit),
        grossMarginPercent: netSales > 0 ? Math.round((grossProfit / netSales) * 1000) / 10 : null,
        cashExpenses: round2(b.cashExpenses),
        bankExpenses: round2(b.bankExpenses),
        cardFees: round2(b.cardFees),
        retainedCashExpenses: round2(b.retainedCashExpenses),
        payrollPaid: round2(b.payrollPaid),
        operatingExpenses: round2(realExpenses),
        cashOverages: round2(b.cashOverages),
        cashShortages: round2(b.cashShortages),
        operatingProfit: round2(grossProfit - realExpenses + b.cashOverages - b.cashShortages),
      };
    })
    .sort((a, b) => b.netSales - a.netSales);

  const grossSales = byBranch.reduce((s, b) => s + b.grossSales, 0);
  const refundsTotal = byBranch.reduce((s, b) => s + b.refunds, 0);
  const netSales = grossSales - refundsTotal;
  const cogs = byBranch.reduce((s, b) => s + b.cogs, 0);
  const grossProfit = netSales - cogs;
  const grossMarginPercent = netSales > 0 ? Math.round((grossProfit / netSales) * 1000) / 10 : null;
  const cashExpenses = byBranch.reduce((s, b) => s + b.cashExpenses, 0);
  // unattributedBankExpenses (cuenta central, sin sucursal) solo suma acá —
  // total > sum(byBranch.bankExpenses) es correcto y esperado cuando existe.
  const bankExpenses = byBranch.reduce((s, b) => s + b.bankExpenses, 0) + unattributedBankExpenses;
  const cardFees = byBranch.reduce((s, b) => s + b.cardFees, 0) + unattributedCardFees;
  const retainedCashExpenses = byBranch.reduce((s, b) => s + b.retainedCashExpenses, 0);
  const payrollPaid = byBranch.reduce((s, b) => s + b.payrollPaid, 0);
  const realExpenses = cashExpenses + bankExpenses + cardFees + retainedCashExpenses + payrollPaid;
  const cashOverages = byBranch.reduce((s, b) => s + b.cashOverages, 0);
  const cashShortages = byBranch.reduce((s, b) => s + b.cashShortages, 0);
  const operatingProfit = grossProfit - realExpenses + cashOverages - cashShortages;
  const differenceItem = (o: (typeof cashDifferences)[number]): CashOverageItem => ({
    cashSessionId: o.id,
    branchId: o.physicalCashBox.branchId,
    branchCode: branchMeta.get(o.physicalCashBox.branchId)?.code ?? null,
    cashBoxCode: o.physicalCashBox.code ?? null,
    closedAt: (o.closedAt ?? end).toISOString(),
    closedByName: o.closedBy ? o.closedBy.fullName ?? o.closedBy.username : null,
    amount: round2(Math.abs(num(o.differenceAmount))),
  });

  return {
    grossSales: round2(grossSales),
    refunds: round2(refundsTotal),
    netSales: round2(netSales),
    cogs: round2(cogs),
    grossProfit: round2(grossProfit),
    grossMarginPercent,
    cashExpenses: round2(cashExpenses),
    bankExpenses: round2(bankExpenses),
    cardFees: round2(cardFees),
    retainedCashExpenses: round2(retainedCashExpenses),
    payrollPaid: round2(payrollPaid),
    operatingExpenses: round2(realExpenses),
    cashOverages: round2(cashOverages),
    cashOverageItems: overages.map(differenceItem),
    cashShortages: round2(cashShortages),
    cashShortageItems: shortages.map(differenceItem),
    central: {
      bankExpenses: round2(unattributedBankExpenses),
      cardFees: round2(unattributedCardFees),
      operatingExpenses: round2(unattributedBankExpenses + unattributedCardFees),
    },
    expensesBudgetMonthly: round2(operatingExpenses.monthlyTotal),
    operatingProfit: round2(operatingProfit),
    // Sin impuestos modelados: la utilidad neta estimada = utilidad operativa.
    estimatedNetProfit: round2(operatingProfit),
    purchasesPaid: round2(num(purchasesPaidAgg._sum.amount ?? 0)),
    payablesOpen: round2(supplierPayables.reduce((s, sp) => s + sp.totalBalance, 0)),
    outsideOperation: { equipment: round2(outside.equipment), ownerPersonal: round2(outside.ownerPersonal), total: round2(outside.equipment + outside.ownerPersonal) },
    byBranch,
  };
}

export async function getFinanceSummary(input: FinanceSummaryInput = {}): Promise<FinanceSummary> {
  const branchId = input.branchId ?? null;
  const nowParts = managuaNowParts();
  const year = input.year ?? nowParts.year;
  const month = input.month ?? nowParts.month;
  const { start, end } = managuaMonthRangeUtc(year, month);

  const [inventoryProjection, operatingExpenses, payroll] = await Promise.all([
    computeInventoryProjection(branchId),
    computeOperatingExpenses(branchId, start, end),
    computePayroll(branchId, year, month),
  ]);

  const realPerformance = await computeRealPerformance(branchId, start, end, operatingExpenses);

  return {
    period: { year, month, start: start.toISOString(), end: end.toISOString() },
    branchId,
    inventoryProjection,
    operatingExpenses,
    payroll,
    realPerformance,
  };
}

/* ══════════════════════════════════════════════════════
 *  TRAYECTORIA MES A MES (paquete financiero ejecutivo)
 * ══════════════════════════════════════════════════════ */

type FinanceTrendPoint = {
  year: number;
  month: number; // 1-12
  grossSales: number;
  refunds: number;
  netSales: number;
  cogs: number;
  grossProfit: number;
  grossMarginPercent: number | null;
  cashExpenses: number;
  bankExpenses: number;
  retainedCashExpenses: number;
  payrollPaid: number;
  cashOverages: number;
  cardFees: number;
  cashShortages: number;
  operatingProfit: number;
};

/** Índice de mes absoluto (año*12 + mes-1) del instante, en calendario Managua. */
function managuaMonthIndex(d: Date): number {
  // UTC-6 fijo (Nicaragua no usa DST): restar 6h y leer el calendario UTC.
  const shifted = new Date(d.getTime() - 6 * 3_600_000);
  return shifted.getUTCFullYear() * 12 + shifted.getUTCMonth();
}

/**
 * Serie mensual del desempeño REAL (mismas reglas contables que
 * computeRealPerformance, todo base caja) para los últimos `months` meses
 * incluyendo el actual. UNA pasada de 5 queries sobre el rango completo,
 * bucketeada por mes Managua — no una consulta por mes.
 */
export async function getFinanceTrend(input: { branchId?: string | null; months?: number } = {}) {
  const branchId = input.branchId ?? null;
  const months = Math.min(12, Math.max(1, input.months ?? 6));
  const nowParts = managuaNowParts();
  const endIdx = nowParts.year * 12 + (nowParts.month - 1);
  const startIdx = endIdx - (months - 1);
  const { start } = managuaMonthRangeUtc(Math.floor(startIdx / 12), (startIdx % 12) + 1);
  const { end } = managuaMonthRangeUtc(nowParts.year, nowParts.month);

  const branchFilter = branchId ? { branchId } : {};
  const [payments, refunds, movements, cashExpenseMovs, payrollDisbursed, treasuryExpenseEntries, cashDifferences, cashHandedSales] = await Promise.all([
    prisma.payment.findMany({
      where: {
        paidAt: { gte: start, lt: end },
        ...paymentValidAsOfPeriodEnd(end, branchId),
      },
      select: { amount: true, paidAt: true },
    }),
    prisma.refund.findMany({
      where: { ...branchFilter, status: "POSTED", postedAt: { gte: start, lt: end } },
      select: { amount: true, postedAt: true },
    }),
    prisma.inventoryMovement.findMany({
      where: {
        ...branchFilter,
        movementType: { in: [...SALE_OUT_TYPES, ...SELLABLE_RETURN_IN_TYPES] },
        createdAt: { gte: start, lt: end },
      },
      select: { quantity: true, unitCost: true, movementType: true, createdAt: true },
    }),
    // Mismas exclusiones de planilla que computeRealPerformance (criterio único),
    // más lo que está fuera de la operación (expense-groups.ts).
    prisma.cashMovement.findMany({
      where: {
        type: "EXPENSE_OUT",
        createdAt: { gte: start, lt: end },
        payrollDisbursements: { none: {} },
        operatingExpense: { isNot: { category: { in: ["PAYROLL", ...OUTSIDE_OPERATION_CATEGORIES] } } },
        ...(branchId ? { cashSession: { physicalCashBox: { branchId } } } : {}),
      },
      select: { amount: true, createdAt: true },
    }),
    prisma.payrollDisbursement.findMany({
      where: { status: "PAID", paidAt: { gte: start, lt: end }, ...(branchId ? { branchId } : {}) },
      select: { amount: true, paidAt: true, payrollLine: { select: { netPay: true, employerCost: true } } },
    }),
    fetchTreasuryExpenseEntries(branchId, start, end),
    fetchCashDifferences(branchId, start, end, prisma),
    fetchCashHandedSales(branchId, start, end, prisma),
  ]);

  type Acc = { grossSales: number; refunds: number; cogsOut: number; cogsReturned: number; cashExpenses: number; bankExpenses: number; cardFees: number; retainedCashExpenses: number; payrollPaid: number; cashOverages: number; cashShortages: number };
  const buckets = new Map<number, Acc>();
  // Pre-crear todos los meses para que la serie no tenga huecos (meses sin ventas = 0).
  for (let idx = startIdx; idx <= endIdx; idx++) {
    buckets.set(idx, { grossSales: 0, refunds: 0, cogsOut: 0, cogsReturned: 0, cashExpenses: 0, bankExpenses: 0, cardFees: 0, retainedCashExpenses: 0, payrollPaid: 0, cashOverages: 0, cashShortages: 0 });
  }
  const at = (d: Date | null): Acc | undefined => (d ? buckets.get(managuaMonthIndex(d)) : undefined);

  for (const p of payments) { const b = at(p.paidAt); if (b) b.grossSales += num(p.amount); }
  for (const r of refunds) { const b = at(r.postedAt); if (b) b.refunds += num(r.amount); }
  for (const o of cashDifferences) {
    const b = at(o.closedAt);
    if (!b) continue;
    const diff = num(o.differenceAmount);
    if (diff > 0) b.cashOverages += diff;
    else b.cashShortages -= diff;
  }
  for (const m of movements) {
    const b = at(m.createdAt);
    if (!b) continue;
    const cost = num(m.quantity) * num(m.unitCost);
    if ((SALE_OUT_TYPES as readonly string[]).includes(m.movementType)) b.cogsOut += cost;
    else b.cogsReturned += cost;
  }
  for (const s of cashHandedSales) { const b = at(s.createdAt); if (b) b.cogsOut += num(s.cashHandedAmount); }
  for (const e of cashExpenseMovs) { const b = at(e.createdAt); if (b) b.cashExpenses += num(e.amount); }
  for (const d of payrollDisbursed) { const b = at(d.paidAt); if (b) b.payrollPaid += payrollEmployerCostPaid(d); }
  // unattributed (cuenta central sin sucursal) queda fuera de la serie por
  // mes-y-sucursal — mismo criterio que computeRealPerformance, esto es una
  // serie que no desglosa por sucursal así que en la práctica no hay a dónde
  // más atribuirlo que a "todas" (branchId=null); con branchId específico, la
  // query de fetchTreasuryExpenseEntries ya filtró por cuenta de esa sucursal.
  for (const e of treasuryExpenseEntries) {
    const b = at(e.occurredAt);
    if (!b) continue;
    if (e.kind === "BANK") b.bankExpenses += e.amount;
    else if (e.kind === "CARD_FEE") b.cardFees += e.amount;
    else b.retainedCashExpenses += e.amount;
  }

  const points: FinanceTrendPoint[] = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([idx, b]) => {
      const netSales = b.grossSales - b.refunds;
      const cogs = b.cogsOut - b.cogsReturned;
      const grossProfit = netSales - cogs;
      const operatingProfit = grossProfit - b.cashExpenses - b.bankExpenses - b.cardFees - b.retainedCashExpenses - b.payrollPaid + b.cashOverages - b.cashShortages;
      return {
        year: Math.floor(idx / 12),
        month: (idx % 12) + 1,
        grossSales: round2(b.grossSales),
        refunds: round2(b.refunds),
        netSales: round2(netSales),
        cogs: round2(cogs),
        grossProfit: round2(grossProfit),
        grossMarginPercent: netSales > 0 ? Math.round((grossProfit / netSales) * 1000) / 10 : null,
        cashExpenses: round2(b.cashExpenses),
        bankExpenses: round2(b.bankExpenses),
        retainedCashExpenses: round2(b.retainedCashExpenses),
        payrollPaid: round2(b.payrollPaid),
        cashOverages: round2(b.cashOverages),
        cardFees: round2(b.cardFees),
        cashShortages: round2(b.cashShortages),
        operatingProfit: round2(operatingProfit),
      };
    });

  return { branchId, months, points };
}
