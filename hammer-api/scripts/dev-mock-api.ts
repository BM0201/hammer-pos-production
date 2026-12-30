/**
 * Servidor MOCK del backend para previsualizar el frontend SIN base de datos.
 *
 * Uso (dos terminales):
 *   1. hammer-api:      npm run dev:mock          (este servidor, puerto 4000)
 *   2. hammer-frontend: npm run dev               (Next.js, puerto 3000)
 *   3. Navegador:       http://localhost:3000/api/dev/login
 *      → setea la cookie de sesión (Master) y redirige a Finanzas › Planilla.
 *
 * Qué hace:
 *  - Emula el envelope { ok, data } del backend real.
 *  - /api/employees calcula payrollEstimate con los MÓDULOS PUROS REALES
 *    (payroll-nicaragua.ts + prestaciones-sociales.ts): lo que se ve en el
 *    panel es la aritmética legal de verdad, no números inventados.
 *  - Datos en memoria: 3 empleados reales (Carolina/Harry/Marvin) en la
 *    sucursal Central + 2 de demo en la sucursal "Demo antigüedad" para ver
 *    los tramos del Art. 45 (4–6 años: 5.556%; 7+ años: tope 0%).
 *  - Mutaciones (crear/editar/desactivar empleado, PATCH de config) editan la
 *    memoria del proceso: reiniciar el script restaura el estado inicial.
 *  - Cualquier endpoint no implementado responde ok(null) y se loguea, para
 *    que el resto del shell no reviente.
 *
 * SOLO para desarrollo local. No toca Prisma ni requiere DATABASE_URL.
 */
import http from "node:http";
import { resolveUsdTenders } from "../src/modules/payments/usd-tender";
import { applyCardPrice, CARD_PRICE_PERCENT, isWholeSaleByCard } from "../src/modules/payments/card-price";
import { raisedUnitPrice, retentionAmountFor } from "../src/modules/sales/line-surcharge";
import { Prisma } from "@prisma/client";
import { cashDifferenceMessage } from "../src/modules/operations/day-summary";
import { absenceDeductionDays } from "../src/modules/payroll/absence-pay";
import { buildProductProfit, expenseRateByBranch } from "../src/modules/finance/product-profit";
import { randomUUID } from "node:crypto";
import { handleReplenishmentMock, MockError, mockWarehouse } from "./dev-mock-replenishment";
import {
  DEFAULT_PAYROLL_RATES,
  IR_TABLE_ANNUAL,
  computePayrollLineBreakdown,
  resolveInssRates,
  round2,
  type BenefitAccrualMode,
  type InssRegime,
  type PayrollRates,
} from "../src/modules/payroll/payroll-nicaragua";
import {
  aguinaldoAccrued,
  aguinaldoPaymentDeadline,
  currentVacationPeriod,
  indemnizacionAccrualRate,
  indemnizacionAccruedTotal,
  indemnizacionPayout,
  monthsOfService,
  vacationDaysAccrued,
  vacationPayout,
} from "../src/modules/payroll/prestaciones-sociales";
import { checkOutlier, computeCategoryStats } from "../src/modules/finance/expense-intelligence";
import { calculateReconciliation, calculateTimber, calculateTimberTrip, DEFAULT_CLASSIFICATION_CONFIG, DEFAULT_PRICING } from "../src/modules/timber/calculator";
import { timberTripAccount } from "../src/modules/timber/payments";
import { buildCatalogExportWorkbookFromRows } from "../src/modules/catalog-inventory/export-service";
import { calculatePricingSuggestion } from "../src/modules/pricing/calculator";
import { branchPriceSpread, expensePerUnitForRate, expenseRateFrom } from "../src/modules/pricing/branch-comparison-service";
import { suggestExpenseCategory } from "../src/modules/finance/expense-category-suggestion";
import { formatEvidence, getDecisionCatalogEntry } from "../src/modules/brain/decision-catalog";
import { buildDecisionSuggestion } from "../src/modules/brain/suggestions";
import { verdictFor } from "../src/modules/brain/learning";

const PORT = Number(process.env.PORT) || 4000;
const SESSION_COOKIE = "__Host-hammer_session=dev-preview; Path=/; Secure; HttpOnly; SameSite=Lax";

/* ── Madera: viajes con la aritmética real y un catálogo corto, nombres en varas como el real ── */

type MockTripBody = { lines?: Array<{ thickness: number; width: number; length: number; pieces: number }>; woodTripTotalCost?: number; costPerFoot?: number; expenses?: Record<string, number>; invoicedFeet?: number | null; pricePolicy?: string; supplierName?: string | null; origin?: string | null };
type MockTrip = { id: string; tripCode: string; status: string; destinationBranchId: string; createdAt: string; confirmedAt?: string; body: MockTripBody };
const mockTrips: MockTrip[] = [];
const mockTripPayments = new Map<string, Array<{ id: string; kind: string; amount: number; method: string | null; occurredAt: string; notes: string | null }>>();
// Dos viajes ya ingresados para ver la corrección: uno dentro de las 24 h y otro ya cerrado.
// La REGLA 1X3X6 entró 10 y quedan 3 en bodega (mockWood): quitarla toda tiene que fallar.
for (const [code, hoursAgo] of [["VJM-2026-001", 30], ["VJM-2026-002", 3]] as const) {
  const confirmedAt = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  mockTrips.push({
    id: `trip-${code.slice(-3)}`, tripCode: code, status: "TRANSFERRED", destinationBranchId: "br-central", createdAt: confirmedAt, confirmedAt,
    body: { lines: [{ thickness: 1, width: 12, length: 16, pieces: 40 }, { thickness: 1, width: 3, length: 16, pieces: 10 }], costPerFoot: 22, expenses: { freightAmount: 1500 }, supplierName: "Aserrío El Pino" },
  });
}
const mockWood = [
  { id: "wood-tabla", sku: "MAD-TAB-1126-0001", name: "TABLA 1X12X6", subtype: "TABLA", t: 1, w: 12, varas: 6, stock: 270, price: 1360, cost: 1150 },
  { id: "wood-regla", sku: "MAD-REG-136-0001", name: "REGLA 1X3X6", subtype: "REGLA", t: 1, w: 3, varas: 6, stock: 3, price: 300, cost: 260 },
  { id: "wood-cuarton", sku: "MAD-CUA-246-0001", name: "CUARTON 2X4X6", subtype: "CUARTON", t: 2, w: 4, varas: 6, stock: 116, price: 706, cost: 590 },
  { id: "wood-tablilla", sku: "MAD-TAB-163-0001", name: "TABLILLA 1X6X3", subtype: "TABLILLA", t: 1, w: 6, varas: 3, stock: 7, price: 265, cost: 111 },
  // Precio de relleno (C$1) y sin costo, como CUARTON 3X3X5 en Rivas.
  { id: "wood-cuarton-335", sku: "MAD-CUA-335-0001", name: "CUARTON 3X3X5", subtype: "CUARTON", t: 3, w: 3, varas: 5, stock: 0, price: 1, cost: null as number | null },
];
const MOCK_FEET_BY_VARAS: Record<number, number> = { 3: 8, 4: 11, 5: 14, 6: 16 };
const mockFixedCostPerFoot = new Map<string, number>();

function mockNextTripCode() {
  return `VJM-2026-${String(mockTrips.filter((t) => t.status === "TRANSFERRED").length + 1).padStart(3, "0")}`;
}

function mockTripDetail(trip: MockTrip) {
  const lines = trip.body.lines ?? [];
  const calc = calculateTimberTrip(lines, trip.body.woodTripTotalCost ?? 0, DEFAULT_PRICING, { costPerFootInput: trip.body.costPerFoot, expenses: trip.body.expenses });
  return {
    ...trip,
    ...trip.body,
    destinationBranch: branches.find((b) => b.id === trip.destinationBranchId) ?? branches[0],
    ...calc.totals,
    totalCost: calc.totals.totalCostFeet,
    marginPercent: calc.totals.globalMarginPct,
    pricePolicy: trip.body.pricePolicy ?? "RECALC_FROM_PRICE_PER_INCH",
    invoicedFeet: trip.body.invoicedFeet ?? null,
    freightAmount: trip.body.expenses?.freightAmount ?? 0, fuelAmount: trip.body.expenses?.fuelAmount ?? 0, perDiemAmount: trip.body.expenses?.perDiemAmount ?? 0, permitsAmount: trip.body.expenses?.permitsAmount ?? 0, otherExpensesAmount: trip.body.expenses?.otherExpensesAmount ?? 0, sawingAmount: trip.body.expenses?.sawingAmount ?? 0,
    supplierName: trip.body.supplierName ?? null,
    origin: trip.body.origin ?? null,
    reconciliation: calculateReconciliation(calc.totals.totalFeet, trip.body.invoicedFeet ?? null, 0.01),
    nextTripCode: trip.status === "DRAFT" ? mockNextTripCode() : null,
    confirmedAt: trip.confirmedAt ?? null,
    pricePerInchTabla: DEFAULT_PRICING.pricePerInchTabla, pricePerInchTablilla: DEFAULT_PRICING.pricePerInchTablilla, pricePerInchCuadro: DEFAULT_PRICING.pricePerInchCuadro,
    correctableUntil: trip.status === "TRANSFERRED" && trip.confirmedAt && Date.parse(trip.confirmedAt) + 86_400_000 > Date.now() ? new Date(Date.parse(trip.confirmedAt) + 86_400_000).toISOString() : null,
    lines: calc.lines.map((line, i) => ({ id: `line-${i}`, thicknessIn: line.dimensions.thickness, widthIn: line.dimensions.width, lengthIn: line.dimensions.length, ...line })),
  };
}

function mockTripPreview(trip: MockTrip) {
  return {
    tripId: trip.id, tripCode: trip.tripCode, pricePolicy: trip.body.pricePolicy, hash: "mock",
    lines: mockTripDetail(trip).lines.map((line) => {
      const wood = mockWood.find((w) => w.t === line.thicknessIn && w.w === line.widthIn && w.varas === line.varaLength);
      const before = wood?.price ?? null;
      const after = trip.body.pricePolicy === "COST_ONLY" ? (before ?? line.calculatedSalePricePerPiece) : line.calculatedSalePricePerPiece;
      return {
        lineId: line.id, dimensions: line.dimensions, isNewProduct: !wood, productName: wood?.name ?? `CUARTON ${line.thicknessIn}X${line.widthIn}X${line.varaLength}`, sku: wood?.sku ?? null, piecesToAdd: line.pieces,
        costPerPiece: { before: wood?.cost ?? null, after: line.calculatedCostPerPiece }, wac: { before: wood?.cost ?? null, after: line.calculatedCostPerPiece },
        branchCost: { before: null, after: line.calculatedCostPerPiece }, sellingPrice: { before, after },
      };
    }),
  };
}

/* ── Estado en memoria ──────────────────────────────────────────────────────── */

const mockBankAccounts: Array<{ id: string; bankName: string; accountAlias: string; accountNumber: string; currencyCode: string; owner: string | null; branchIds: string[] }> = [
  { id: "ba-1", bankName: "BAC", accountAlias: "Operativa", accountNumber: "100200300", currencyCode: "NIO", owner: null, branchIds: [] },
  { id: "ba-2", bankName: "Banpro", accountAlias: "Dólares", accountNumber: "500600700", currencyCode: "USD", owner: null, branchIds: [] },
];
const branches = [
  { id: "br-central", code: "CEN", name: "Central", cashFundAmount: 400 },
  { id: "br-demo", code: "DEMO", name: "Demo antigüedad", cashFundAmount: 400 },
];

/* ── Centro de decisiones: una decisión de cada forma de sugerencia ── */
type MockDecision = { id: string; type: string; category: string; severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW" | "INFO"; status: string; branchId: string | null; productId: string | null; title: string; description: string; recommendation: string; impact: number; createdAt: string; evidence: Record<string, unknown>; action: Record<string, unknown> };
const mockDecisionAt = new Date(Date.now() - 3 * 3600000).toISOString();
const mockDecisions: MockDecision[] = [
  { id: "bd-below", type: "REVIEW_PRICE_BELOW_COST", category: "PRICING", severity: "CRITICAL", status: "OPEN", branchId: "br-central", productId: "p-varilla", title: "Bajo el costo: VARILLA 3/8", description: "CEN vende a C$ 110.00 con costo C$ 120.00.", recommendation: "Precio efectivo debajo del costo efectivo.", impact: 280, createdAt: mockDecisionAt, evidence: { effectivePrice: 110, effectiveCost: 120, marginPct: -9.1 }, action: { productId: "p-varilla", branchId: "br-central", currentPrice: 110, suggestedPrice: 145 } },
  { id: "bd-stale", type: "COST_CHANGED_PRICE_STALE", category: "PRICING", severity: "HIGH", status: "OPEN", branchId: "br-central", productId: "p-pintura", title: "Costo actualizado, precio sin tocar", description: "CEN: el costo pasó a C$ 300.00. Margen efectivo hoy: 16.7%.", recommendation: "Recalcular el precio con el costo actual.", impact: 120, createdAt: mockDecisionAt, evidence: { effectivePrice: 360, effectiveCost: 300, marginPct: 16.7 }, action: { productId: "p-pintura", branchId: "br-central", currentPrice: 360, suggestedPrice: 410 } },
  { id: "bd-dudoso", type: "REVIEW_PRICE_MARGIN_POLICY", category: "PRICING", severity: "MEDIUM", status: "OPEN", branchId: "br-demo", productId: "p-plywood", title: "Margen bajo: PLYWOOD", description: "DEMO opera con margen de 3%.", recommendation: "Costo dudoso: revisar antes de confiar en este margen.", impact: 0, createdAt: mockDecisionAt, evidence: { effectivePrice: 300, effectiveCost: 290, costLooksWrong: true }, action: { productId: "p-plywood", branchId: "br-demo", currentPrice: 300, suggestedPrice: 380 } },
  { id: "bd-cash", type: "RECALCULATE_CASH_SESSION", category: "CASH", severity: "HIGH", status: "OPEN", branchId: "br-central", productId: null, title: "Caja con snapshot desactualizado", description: "Caja 01: el esperado guardado no coincide con los pagos.", recommendation: "Recalcular la caja.", impact: 0, createdAt: mockDecisionAt, evidence: { cashSessionId: "cs-1" }, action: { cashSessionId: "cs-1" } },
  { id: "bd-cam", type: "REVIEW_CAMERA_HEALTH", category: "SECURITY", severity: "LOW", status: "OPEN", branchId: "br-demo", productId: null, title: "Cámara 2 sin reportar", description: "La cámara 2 no reporta hace 3 h.", recommendation: "Revisar energía y red.", impact: 0, createdAt: mockDecisionAt, evidence: {}, action: {} },
];

type MockEmployee = {
  id: string;
  fullName: string;
  position: string;
  branchId: string;
  monthlySalary: string;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
  /** Retener IR salarial (varía por trabajador; los 3 reales tributan por su cuenta). */
  applyIrRetention: boolean;
  /** Salario COTIZABLE reportado al INSS (los reales están con 6,519.58). */
  inssSalary: string | null;
  /** INSS laboral a mano por mes: null = % de ley, "0" = no asegurado. */
  inssFixedLaboral?: string | null;
  /** Número de cédula de identidad. */
  nationalId: string | null;
  /** Última liquidación y recontratación (rollover) — null = nunca se liquidó. */
  lastLiquidationAt: string | null;
};

const employees: MockEmployee[] = [
  { id: "emp-carolina", fullName: "Carolina Méndez", position: "Vendedor", branchId: "br-central", monthlySalary: "10000", startDate: "2026-01-04T00:00:00.000Z", endDate: null, isActive: true, applyIrRetention: false, inssSalary: "6519.58", nationalId: "401-070390-0001A", lastLiquidationAt: null },
  { id: "emp-harry", fullName: "Harry López", position: "Supervisor", branchId: "br-central", monthlySalary: "12000", startDate: "2026-01-04T00:00:00.000Z", endDate: null, isActive: true, applyIrRetention: false, inssSalary: "6519.58", nationalId: "401-150988-0002B", lastLiquidationAt: null },
  { id: "emp-marvin", fullName: "Marvin Ruiz", position: "Bodeguero", branchId: "br-central", monthlySalary: "9500", startDate: "2026-03-15T00:00:00.000Z", endDate: null, isActive: true, applyIrRetention: false, inssSalary: "6519.58", nationalId: "401-220595-0003C", lastLiquidationAt: null },
  { id: "emp-cpf", fullName: "Julio Téllez", position: "CPF (guarda / cuidador)", branchId: "br-central", monthlySalary: "9500", startDate: "2026-03-15T00:00:00.000Z", endDate: null, isActive: true, applyIrRetention: false, inssSalary: "6519.58", nationalId: "401-010180-0004D", lastLiquidationAt: null },
  // Demo de tramos Art. 45 — mismo salario que Carolina para ver que cuestan distinto.
  // Diana además CON retención de IR, para ver la variación por trabajador:
  { id: "emp-diana", fullName: "Diana Castillo (4a 5m)", position: "Administrador", branchId: "br-demo", monthlySalary: "10000", startDate: "2022-02-01T00:00:00.000Z", endDate: null, isActive: true, applyIrRetention: true, inssSalary: null, nationalId: null, lastLiquidationAt: null },
  { id: "emp-ernesto", fullName: "Ernesto Vargas (7a — tope)", position: "Supervisor", branchId: "br-demo", monthlySalary: "10000", startDate: "2019-05-01T00:00:00.000Z", endDate: null, isActive: true, applyIrRetention: false, inssSalary: null, nationalId: null, lastLiquidationAt: null },
];

/** Liquidaciones registradas (ROLLOVER o TERMINATION) — historial en memoria. */
type MockSettlement = {
  id: string;
  employeeId: string;
  kind: "ROLLOVER" | "TERMINATION";
  causal: string | null;
  date: string;
  aguinaldoPaid: number;
  vacationDaysPaid: number;
  vacationValuePaid: number;
  indemnizacionPaid: number;
  loanDeduction: number;
  totalPaid: number;
  notes: string | null;
};
const settlements: MockSettlement[] = [];
const CAUSAL_PAYS_INDEMNIZACION: Record<string, boolean> = {
  DESPIDO_SIN_CAUSA: true,
  MUTUO_ACUERDO: true,
  RENUNCIA_CON_PREAVISO: true,
  DESPIDO_CON_CAUSA: false,
  RENUNCIA_SIN_PREAVISO: false,
};

/** Saldos de préstamos ACTIVOS (se descuentan al liquidar): Harry debe 2,000. */
const LOAN_OUTSTANDING: Record<string, number> = { "emp-harry": 2000 };

/** Ledger de vacaciones (reemplaza el contador suelto): días GOZADAS/PAGADAS con fecha. */
type MockVacationEntry = { id: string; employeeId: string; date: string; days: number; kind: string; notes: string | null };
const aguinaldoPayments: Array<{ id: string; employeeId: string; periodYear: number; kind: string; amount: string; date: string; notes: string | null }> = [];
const vacationEntries: MockVacationEntry[] = [
  { id: "vac-1", employeeId: "emp-diana", date: "2026-06-01T00:00:00.000Z", days: 20, kind: "GOZADAS", notes: "Saldo histórico migrado (demo)" },
  { id: "vac-2", employeeId: "emp-ernesto", date: "2026-06-01T00:00:00.000Z", days: 45, kind: "GOZADAS", notes: "Saldo histórico migrado (demo)" },
];
function vacationDaysTaken(employeeId: string): number {
  return round2(vacationEntries.filter((v) => v.employeeId === employeeId).reduce((sum, v) => sum + v.days, 0));
}

/** Pagos de facturas del patrón (INSS/INATEC) marcados en el preview. */
const contributionPayments: Array<{ id: string; year: number; month: number; kind: string; amount: string; paidAt: string }> = [];

/** Faltas registradas (asistencia): las INJUSTIFICADAS descuentan día de pago. */
type MockAbsence = { id: string; employeeId: string; date: string; kind: string; notes: string | null };
const absences: MockAbsence[] = [
  { id: "abs-1", employeeId: "emp-marvin", date: "2026-07-08T00:00:00.000Z", kind: "UNJUSTIFIED", notes: "No avisó" },
];

/** Pases de asistencia tomados (para que el modal solo aparezca 1 vez/día). */
type MockRollCall = {
  id: string;
  branchId: string;
  date: string;
  presentCount: number;
  absentCount: number;
  reviewStatus: "PENDING" | "CONFIRMED";
  reviewedByUserId: string | null;
  reviewedAt: string | null;
};
const rollCalls: MockRollCall[] = [];

type MockAttendanceMark = { id: string; rollCallId: string; employeeId: string; status: string; arrivalAt: string | null; departureAt?: string | null; notes: string | null };
/** PRESENT y PRESENT_LATE cuentan como "vino" — no generan falta. */
function attended(status: string): boolean {
  return status === "PRESENT" || status === "PRESENT_LATE";
}
const attendanceMarks: MockAttendanceMark[] = [];

function unjustifiedDays(employeeId: string, year: number, month: number): number {
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  return absences.filter((a) => a.employeeId === employeeId && a.kind === "UNJUSTIFIED" && a.date.startsWith(prefix)).length;
}

/* Cortes quincenales en memoria: dos mitades del NETO por empleado activo
   (misma regla que generateDisbursementsForRun). Se crean al arrancar. */
type MockDisbursement = {
  id: string;
  branchId: string;
  employeeId: string;
  period: "FIRST_HALF" | "SECOND_HALF";
  amount: string;
  status: "PENDING" | "PAID";
  scheduledDate: string;
  paidAt: string | null;
};
const disbursements: MockDisbursement[] = [];

/* Gastos operativos manuales en memoria (los de planilla se derivan SIEMPRE
   de los empleados activos con la aritmética real — ver payrollExpenses). */
type MockExpense = {
  id: string;
  branchId: string;
  category: string;
  description: string;
  amount: string;
  isActive: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
};
const manualExpenses: MockExpense[] = [
  { id: "exp-rent", branchId: "br-central", category: "RENT", description: "Alquiler del local", amount: "8000", isActive: true, effectiveFrom: "2026-07-01T00:00:00.000Z", effectiveTo: null },
  { id: "exp-luz", branchId: "br-central", category: "UTILITIES", description: "Luz + agua + internet", amount: "2500", isActive: true, effectiveFrom: "2026-07-01T00:00:00.000Z", effectiveTo: null },
];

/* Historial de gastos PAGADOS (para el presupuesto inteligente): meses previos
   sembrados para que el card muestre último gasto / promedio / sugerido y el
   aviso de montos atípicos tenga contra qué comparar. */
type MockPaidExpense = { branchId: string; category: string; description: string; amount: number; date: string };
const paidExpenseHistory: MockPaidExpense[] = [
  { branchId: "br-central", category: "UTILITIES", description: "Luz mayo (DISNORTE)", amount: 2400, date: "2026-05-10T00:00:00.000Z" },
  { branchId: "br-central", category: "UTILITIES", description: "Luz junio (DISNORTE)", amount: 2650, date: "2026-06-10T00:00:00.000Z" },
  { branchId: "br-central", category: "UTILITIES", description: "Agua junio (ENACAL)", amount: 480, date: "2026-06-12T00:00:00.000Z" },
  { branchId: "br-central", category: "FOOD", description: "Comida / refrigerio — almuerzos", amount: 350, date: "2026-06-05T00:00:00.000Z" },
  { branchId: "br-central", category: "FOOD", description: "Comida / refrigerio — café y agua", amount: 180, date: "2026-06-20T00:00:00.000Z" },
  { branchId: "br-central", category: "FOOD", description: "Comida / refrigerio", amount: 260, date: "2026-07-03T00:00:00.000Z" },
  { branchId: "br-central", category: "TRANSPORT", description: "Transporte / flete — acarreo hierro", amount: 600, date: "2026-06-08T00:00:00.000Z" },
  { branchId: "br-central", category: "TRANSPORT", description: "Transporte / flete — taxi banco", amount: 150, date: "2026-06-25T00:00:00.000Z" },
  { branchId: "br-central", category: "TRANSPORT", description: "Transporte / flete", amount: 400, date: "2026-07-02T00:00:00.000Z" },
  { branchId: "br-central", category: "RENT", description: "Alquiler del local", amount: 8000, date: "2026-05-01T00:00:00.000Z" },
  { branchId: "br-central", category: "RENT", description: "Alquiler del local", amount: 8000, date: "2026-06-01T00:00:00.000Z" },
  { branchId: "br-central", category: "RENT", description: "Alquiler del local", amount: 8000, date: "2026-07-01T00:00:00.000Z" },
  { branchId: "br-central", category: "TAXES", description: "Alcaldía (impuesto municipal)", amount: 1200, date: "2026-05-05T00:00:00.000Z" },
  { branchId: "br-central", category: "TAXES", description: "Alcaldía (impuesto municipal)", amount: 1200, date: "2026-06-05T00:00:00.000Z" },
  { branchId: "br-central", category: "TAXES", description: "DGI (impuestos)", amount: 950, date: "2026-06-14T00:00:00.000Z" },
];

function paidHistoryStats(branchId: string, category: string) {
  return computeCategoryStats(
    category,
    paidExpenseHistory
      .filter((e) => e.branchId === branchId && e.category === category)
      .map((e) => ({ amount: e.amount, date: new Date(e.date), description: e.description })),
  );
}

const config: { inssRegime: InssRegime; aguinaldoMode: BenefitAccrualMode; vacacionesMode: BenefitAccrualMode; indemnizacionMode: BenefitAccrualMode; salarioMinimoSectorial: number } = {
  inssRegime: "INTEGRAL",
  aguinaldoMode: "ACCRUE_MONTHLY",
  vacacionesMode: "ACCRUE_MONTHLY",
  indemnizacionMode: "ACCRUE_MONTHLY",
  salarioMinimoSectorial: 0,
};

function currentRates(): PayrollRates {
  return {
    ...DEFAULT_PAYROLL_RATES,
    ...config,
    activeEmployeeCount: employees.filter((e) => e.isActive).length,
  };
}

/* ── Réplica del estimado por empleado de listEmployees (payroll-service) ───── */

function withEstimate(emp: MockEmployee) {
  const rates = currentRates();
  const branch = branches.find((b) => b.id === emp.branchId) ?? branches[0];
  if (!emp.isActive) return { ...emp, branch, payrollEstimate: null, payrollRates: rates };

  const at = new Date();
  const salary = Number(emp.monthlySalary);
  // Ancla de antigüedad: si ya se liquidó-y-recontrató, el reloj se resetea
  // desde ahí (evita la "bola de nieve" de indemnización) — igual que en
  // payroll-service.ts.
  const anchor = emp.lastLiquidationAt ?? emp.startDate;
  const months = monthsOfService(anchor, at);
  const indemnizacionRate = indemnizacionAccrualRate(months);
  const b = computePayrollLineBreakdown({
    monthlySalary: salary,
    grossSalary: salary,
    daysWorked: 1,
    totalDays: 1,
    rates: { ...rates, aguinaldoMode: "ACCRUE_MONTHLY", vacacionesMode: "ACCRUE_MONTHLY", indemnizacionMode: "ACCRUE_MONTHLY" },
    indemnizacionRate,
    applyIrRetention: emp.applyIrRetention,
    inssMonthlySalary: emp.inssSalary != null ? Number(emp.inssSalary) : undefined,
    inssFixedLaboral: emp.inssFixedLaboral != null ? Number(emp.inssFixedLaboral) : null,
  });
  const daysAccrued = vacationDaysAccrued(anchor, at);
  const daysTaken = vacationDaysTaken(emp.id);
  const vacationDaysBalance = round2(daysAccrued - daysTaken);
  const period = currentVacationPeriod(anchor, at);

  return {
    ...emp,
    branch,
    payrollEstimate: {
      inssLaboral: b.inssLaboral,
      ir: b.ir,
      netPay: b.netPay,
      inssPatronal: b.inssPatronal,
      inatec: b.inatec,
      dailyRate: b.dailyRate,
      provisions: b.provisions,
      aguinaldoAccrual: b.aguinaldoAccrual,
      vacacionesAccrual: b.vacacionesAccrual,
      indemnizacionAccrual: b.indemnizacionAccrual,
      employerCost: b.employerCost,
      monthsOfService: round2(months),
      aguinaldoAccrued: aguinaldoAccrued(salary, anchor, at),
      aguinaldoDeadline: aguinaldoPaymentDeadline(at).toISOString().slice(0, 10),
      vacationDaysAccrued: daysAccrued,
      vacationDaysTaken: daysTaken,
      vacationDaysBalance,
      vacationBalanceValue: vacationPayout(Math.max(0, vacationDaysBalance), salary),
      vacationPeriodIndex: period?.index ?? null,
      vacationPeriodAccrued: period?.accruedDays ?? 0,
      vacationPeriodStart: period?.start.toISOString().slice(0, 10) ?? null,
      vacationPeriodEnd: period?.end.toISOString().slice(0, 10) ?? null,
      indemnizacionAccrued: indemnizacionAccruedTotal(salary, anchor, at),
      indemnizacionRateActual: indemnizacionRate,
      belowMinimumWage: config.salarioMinimoSectorial > 0 && salary < config.salarioMinimoSectorial,
      // Perfil del trabajador: faltas del mes/año y préstamos pendientes.
      absencesMonthUnjustified: unjustifiedDays(emp.id, at.getFullYear(), at.getMonth() + 1),
      absencesMonthJustified: absences.filter((a) => a.employeeId === emp.id && a.kind === "JUSTIFIED" && a.date.startsWith(`${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}`)).length,
      absencesYearUnjustified: absences.filter((a) => a.employeeId === emp.id && a.kind === "UNJUSTIFIED" && a.date.startsWith(String(at.getFullYear()))).length,
      loanOutstanding: LOAN_OUTSTANDING[emp.id] ?? 0,
    },
    payrollRates: rates,
  };
}

/* ── Gastos operativos y cortes derivados de los empleados ──────────────────── */

/** Único gasto de planilla: costo laboral mensual por empleado (como el real). */
function payrollExpenses(): MockExpense[] {
  return employees
    .filter((e) => e.isActive)
    .map((e) => {
      const est = withEstimate(e).payrollEstimate!;
      return {
        id: `exp-payroll-${e.id}`,
        branchId: e.branchId,
        category: "PAYROLL",
        description: `Costo laboral: ${e.fullName} (${e.position})`,
        amount: String(est.employerCost),
        isActive: true,
        effectiveFrom: "2026-07-01T00:00:00.000Z",
        effectiveTo: "2026-07-31T23:59:59.999Z",
      };
    });
}

function allExpenses(): MockExpense[] {
  return [...payrollExpenses(), ...manualExpenses.filter((e) => e.isActive)];
}

function expenseSummaryFor(branchId: string) {
  const rows = allExpenses().filter((e) => e.branchId === branchId);
  const byCategory: Record<string, { total: number; count: number; items: unknown[] }> = {};
  let grandTotal = 0;
  for (const e of rows) {
    const branch = branches.find((b) => b.id === e.branchId);
    byCategory[e.category] = byCategory[e.category] ?? { total: 0, count: 0, items: [] };
    byCategory[e.category].total = round2(byCategory[e.category].total + Number(e.amount));
    byCategory[e.category].count += 1;
    byCategory[e.category].items.push({ ...e, branch });
    grandTotal = round2(grandTotal + Number(e.amount));
  }
  return { byCategory, grandTotal, totalExpenses: rows.length };
}

function allBranchesSummary() {
  const byBranch = branches.map((b) => {
    const rows = allExpenses().filter((e) => e.branchId === b.id);
    const byCategory: Record<string, number> = {};
    let total = 0;
    for (const e of rows) {
      byCategory[e.category] = round2((byCategory[e.category] ?? 0) + Number(e.amount));
      total = round2(total + Number(e.amount));
    }
    return { branchId: b.id, branchCode: b.code, branchName: b.name, byCategory, total };
  }).sort((a, b) => b.total - a.total);
  const grandTotal = round2(byBranch.reduce((s, b) => s + b.total, 0));
  const catTotals = new Map<string, number>();
  for (const b of byBranch) for (const [c, v] of Object.entries(b.byCategory)) catTotals.set(c, (catTotals.get(c) ?? 0) + v);
  const topCategory = [...catTotals.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return {
    grandTotal,
    branchesWithExpenses: byBranch.filter((b) => b.total > 0).length,
    totalBranches: branches.length,
    topCategory,
    byBranch,
  };
}

/** Dos quincenas PENDING por empleado activo (regla real: 1ª = ½ salario
 *  completo; las deducciones mensuales caen en la 2ª — biweekly-split.ts). */
function seedDisbursements() {
  for (const e of employees.filter((x) => x.isActive)) {
    const net = withEstimate(e).payrollEstimate!.netPay;
    const gross = Number(e.monthlySalary);
    const first = round2(Math.min(round2(gross / 2), net));
    const second = round2(net - first);
    disbursements.push(
      { id: `disb-${e.id}-1`, branchId: e.branchId, employeeId: e.id, period: "FIRST_HALF", amount: String(first), status: "PENDING", scheduledDate: "2026-07-15T00:00:00.000Z", paidAt: null },
      { id: `disb-${e.id}-2`, branchId: e.branchId, employeeId: e.id, period: "SECOND_HALF", amount: String(second), status: "PENDING", scheduledDate: "2026-07-31T00:00:00.000Z", paidAt: null },
    );
  }
}
seedDisbursements();

function serializeDisbursement(d: MockDisbursement) {
  const emp = employees.find((e) => e.id === d.employeeId);
  return {
    ...d,
    employee: { id: d.employeeId, fullName: emp?.fullName ?? "—", position: emp?.position ?? "—" },
    payrollRun: { id: "run-2026-07", year: 2026, month: 7, status: "POSTED" },
    // Lo que Cortes quincenales muestra como descontado: aquí solo INSS/IR (bruto − neto).
    payrollLine: emp?.isActive
      ? { grossSalary: Number(emp.monthlySalary), inssLaboral: round2(Number(emp.monthlySalary) - withEstimate(emp).payrollEstimate!.netPay), ir: 0, loanDeductions: 0, firstHalfDeductions: 0, firstHalfAbsence: 0, absenceDeduction: 0, otherDeductions: 0 }
      : null,
  };
}

/* ── Sesión Master de preview ───────────────────────────────────────────────── */

const sessionUser = {
  userId: "dev-preview-master",
  username: "preview.master",
  globalRoles: ["MASTER"],
  branchMemberships: branches.map((b) => ({ branchId: b.id, roleCode: "MASTER" })),
  primaryBranchId: branches[0].id,
  roleCode: "MASTER",
  branchIds: branches.map((b) => b.id),
  sessionVersion: 1,
  mustChangePassword: false,
  modules: { master: true, users: true, inventory: true, pricing: true, brain: true },
  activeBranchId: null,
  branches: branches.map((b) => ({ id: b.id, name: b.name, code: b.code, roles: ["MASTER"], capabilities: [], modules: { master: true }, activeCashSession: null })),
  exp: Math.floor(Date.now() / 1000) + 12 * 3600,
};

/* ── Catálogo de muestra (en memoria) ──────────────────────────────────────── */

const mockCategories = [
  { id: "cat-hierro", code: "HIE", name: "Hierro", isActive: true },
  { id: "cat-pintura", code: "PIN", name: "Pinturas", isActive: true },
];
type MockProduct = { id: string; sku: string; name: string; unit: string; categoryId: string; saleUnit?: string; factor?: number; canonical?: boolean };
const mockProducts: MockProduct[] = [
  { id: "p-varilla", sku: "MET-HIE-0001", name: "VARILLA DE HIERRO 3/8 STD", unit: "VARILLA", categoryId: "cat-hierro", saleUnit: "VARILLA", factor: 1, canonical: true },
  { id: "p-quintal", sku: "MET-HIE-0002", name: "HIERRO DE 3/8 STD (QUINTAL)", unit: "UNIDAD", categoryId: "cat-hierro", saleUnit: "QUINTAL", factor: 14, canonical: false },
  { id: "p-pintura", sku: "PIN-ACE-0001", name: "PINTURA DE ACEITE BLANCA", unit: "UN", categoryId: "cat-pintura" },
  { id: "p-plywood", sku: "WOO-PLY-STD-0004", name: 'PLYWOOD DE 3/16"', unit: "UNIDAD", categoryId: "cat-hierro" },
  ...Array.from({ length: 11 }, (_, i) => ({ id: `p-regla-${i}`, sku: `MAD-REG-${i}`, name: `REGLA 1X${2 + Math.floor(i / 4)}X${3 + (i % 4)}`, unit: "UNIDAD", categoryId: "cat-hierro" })),
];
const mockLoadLines: Array<{ id: string; productId: string; newPrice: number | null }> = [
  { id: "pl-1", productId: "p-pintura", newPrice: null },
  { id: "pl-2", productId: "p-plywood", newPrice: null },
];
function mockLoadPreview() {
  const lines = mockLoadLines.map((l) => {
    const p = mockProducts.find((x) => x.id === l.productId)!;
    const changePercent = l.newPrice === null ? null : ((l.newPrice - 100) / 100) * 100;
    return {
      id: l.id, productId: p.id, productSku: p.sku, productName: p.name, branchId: null, branchCode: null,
      costSnapshot: 60, currentPriceSnapshot: 100, priceSourceSnapshot: "STANDARD", newPrice: l.newPrice,
      status: l.newPrice === null ? "SKIPPED" : "PENDING", dbMessage: null, marginCurrent: 40,
      marginNew: l.newPrice ? ((l.newPrice - 60) / l.newPrice) * 100 : null, changePercent,
      classification: l.newPrice === null ? { status: "SKIPPED", reason: "Sin precio nuevo" } : { status: "PENDING", warnings: [], marginNew: null, changePercent },
    };
  });
  return { batch: { id: "pb-1", code: "CP-0001", status: "DRAFT", target: "GENERAL", branchIds: [], reason: "Prueba" }, lines,
    totals: { total: lines.length, toApply: lines.filter((l) => l.newPrice !== null).length, blocked: 0, withWarning: 0, withoutNewPrice: lines.filter((l) => l.newPrice === null).length } };
}
// Asignación manual por sucursal (BranchProductSetting.isAvailable), clave "productId:branchId".
const mockAssignments = new Set<string>();
// Precio general por producto y precio propio por sucursal (clave "productId:branchId").
const mockStandardPrices = new Map<string, number>([["p-varilla", 185], ["p-quintal", 2450], ["p-pintura", 360], ["p-plywood", 300]]);
const MOCK_USD_RATE = 36.6243;
const mockAutoClosed: Array<Record<string, unknown>> = [];
let mockRivasTender = { method: "CASH", referenceNumber: "" };
const mockExchangeRates: Array<Record<string, unknown>> = [{ id: "xr-0", fromCurrency: "USD", toCurrency: "NIO", rate: String(MOCK_USD_RATE), effectiveAt: "2026-12-10T12:00:00.000Z", source: "MANUAL", createdBy: { fullName: "Master Demo", username: "master" } }];
function mockRivasSummary() {
  return { id: "so-riv-1", orderNumber: "SO-RIV-MWPGCFFO", status: "PAID", grandTotal: 7600, commercialDate: "2026-11-20", createdAt: "2026-11-20T20:51:00Z",
    branch: { id: "br-central", code: "RIV", name: "Rivas" }, customerName: null, createdByName: "Cajera Rivas", linesCount: 1, cancellable: true,
    paymentStatus: "POSTED", paymentMethod: mockRivasTender.method, latestPaymentAt: "2026-11-20T20:51:00Z", requiresTransport: false, transportAmount: 0,
    requiresManualInvoice: false, manualInvoiceStatus: "NOT_REQUIRED", manualInvoiceNumber: null, deliveryOrderNumber: null };
}
function mockRivasDetail() {
  const cash = mockRivasTender.method === "CASH";
  return { id: "so-riv-1", orderNumber: "SO-RIV-MWPGCFFO", status: "PAID", cancellable: true, returnable: true, requiresTransport: false, transportAmount: 0,
    createdAt: "2026-11-20T20:51:00Z", updatedAt: "2026-11-20T20:51:00Z", notes: null, branch: { id: "br-central", code: "RIV", name: "Rivas" },
    createdBy: { id: "u-3", name: "Cajera Rivas", username: "riv" }, customer: null,
    totals: { subtotal: 7600, discountTotal: 0, taxTotal: 0, transportAmount: 0, grandTotal: 7600 }, documentMode: null,
    returns: { fullyReturned: false, totalRefundedAmount: 0, items: [] }, cancellations: [], requiresManualInvoice: false, manualInvoice: null,
    lines: [{ id: "l-1", productId: "p-quintal", productName: "Cemento quintal", sku: "CEM-42", unit: "UN", quantity: 3.1, unitPrice: 2450, discountAmount: 0, lineSubtotal: 7600, pendingOrReturnedQuantity: 0 }],
    payments: [{ id: "pay-1", method: mockRivasTender.method, status: "POSTED", amount: 7600, currencyCode: "NIO", referenceNumber: cash ? null : mockRivasTender.referenceNumber,
      paidAt: "2026-11-20T20:51:00Z", receivedByName: "Cajera Rivas",
      tenders: [{ id: "pt-1", method: mockRivasTender.method, amount: 7600, receivedAmount: cash ? 7600 : null, changeAmount: cash ? 0 : null, receivedUsdAmount: null, referenceNumber: cash ? null : mockRivasTender.referenceNumber }] }],
    auditTrail: [] };
}
function mockFinanceSummary() {
  const items = [
    { cashSessionId: "cs-1", branchId: "br-central", branchCode: "MSY", cashBoxCode: "CAJA-01", closedAt: "2026-11-18T23:30:00Z", closedByName: "Elena Bermúdez", amount: 150 },
    { cashSessionId: "cs-2", branchId: "br-central", branchCode: "RIV", cashBoxCode: "CAJA-01", closedAt: "2026-11-14T21:30:00Z", closedByName: "Cajera Rivas", amount: 45.5 },
  ];
  const cashOverages = items.reduce((t, i) => t + i.amount, 0);
  const shortageItems = [{ cashSessionId: "cs-3", branchId: "br-central", branchCode: "MSY", cashBoxCode: "CAJA-01", closedAt: "2026-11-23T23:10:00Z", closedByName: "Elena Bermúdez", amount: 200 }];
  const cashShortages = shortageItems.reduce((t, i) => t + i.amount, 0);
  // Banco de la sucursal 6,500 + comisión de tarjeta 1,500 en la cuenta central (sin sucursal).
  const branchExpenses = 12000 + 6500 + 1500 + 45000;
  const central = { bankExpenses: 0, cardFees: 1500, operatingExpenses: 1500 };
  const profit = 107000 - (branchExpenses + central.operatingExpenses) + cashOverages - cashShortages;
  const perf = { grossSales: 420000, refunds: 3000, netSales: 417000, cogs: 310000, grossProfit: 107000, grossMarginPercent: 25.7, cashExpenses: 12000, bankExpenses: 6500, cardFees: 1500,
    retainedCashExpenses: 1500, payrollPaid: 45000, operatingExpenses: branchExpenses + central.operatingExpenses, cashOverages, cashOverageItems: items, cashShortages, cashShortageItems: shortageItems,
    central, outsideOperation: { equipment: 1000, ownerPersonal: 310, total: 1310 }, expensesBudgetMonthly: 70000, operatingProfit: profit, estimatedNetProfit: profit, purchasesPaid: 0, payablesOpen: 0,
    byBranch: [{ branchId: "br-central", branchCode: "MSY", branchName: "Masaya", grossSales: 420000, refunds: 3000, netSales: 417000, cogs: 310000, grossProfit: 107000,
      grossMarginPercent: 25.7, cashExpenses: 12000, bankExpenses: 6500, cardFees: 0, retainedCashExpenses: 1500, payrollPaid: 45000, operatingExpenses: branchExpenses,
      cashOverages, cashShortages, operatingProfit: 107000 - branchExpenses + cashOverages - cashShortages }] };
  return { period: { year: 2026, month: 11 },
    inventoryProjection: { inventoryValue: 0, potentialRevenue: 0, potentialGrossProfit: 0, potentialGrossMarginPercent: null, productsWithoutPrice: 0, productsWithoutCost: 0 },
    operatingExpenses: { monthlyTotal: 70000, periodTotal: 70000, byCategory: [{ category: "PAYROLL", amount: 45000 }, { category: "RENT", amount: 15000 }, { category: "UTILITIES", amount: 10000 }] },
    payroll: { payrollTotal: 40000, employerCostTotal: 45000, pendingPayrollTotal: 0 }, realPerformance: perf };
}
// Ticket de Vender en memoria (uno solo, del usuario de preview): para probar Vender → Cobrar sin base de datos.
type MockTicketLine = { id: string; productId: string; quantity: number; unitPrice: number };
let mockTicket = { id: "so-mock-1", orderNumber: "CEN-MOCK-0001", lines: [] as MockTicketLine[] };
let mockTicketSeq = 1;
function mockTicketJson() {
  const total = mockTicket.lines.reduce((t, l) => t + l.quantity * l.unitPrice, 0).toFixed(2);
  return {
    id: mockTicket.id, orderNumber: mockTicket.orderNumber, status: "DRAFT", subtotal: total, discountTotal: "0", taxTotal: "0", grandTotal: total, transportAmount: "0", notes: null,
    lines: mockTicket.lines.map((l) => {
      const p = mockProducts.find((x) => x.id === l.productId);
      return { id: l.id, productId: l.productId, quantity: String(l.quantity), unitPrice: l.unitPrice.toFixed(2), discountAmount: "0", lineSubtotal: (l.quantity * l.unitPrice).toFixed(2), product: { name: p?.name, sku: p?.sku } };
    }),
  };
}
const mockBranchPrices = new Map<string, { price: number; reason: string }>();
// Precio especial de una línea (line-price-request.ts): aquí siempre se pide como cajero y se aprueba en Aprobaciones.
type MockPriceRequest = { id: string; lineId: string; status: "REQUESTED" | "APPROVED" | "REJECTED"; requestedPrice: number; currentPrice: number; productName: string; quantity: number; note: string; resolutionNotes: string | null; createdAt: string };
const mockPriceRequests: MockPriceRequest[] = [];
function mockPriceRequestApproval(r: MockPriceRequest) {
  return {
    id: r.id, type: "PRICE_OVERRIDE", status: r.status, branchId: "br-central", referenceType: "SALE_LINE_PRICE", referenceId: r.lineId, createdAt: r.createdAt,
    reason: `Precio especial: ${r.productName} de C$ ${r.currentPrice.toFixed(2)} a C$ ${r.requestedPrice.toFixed(2)}. ${r.note}`,
    requestedBy: { id: "caj-1", username: "cajero", fullName: "Cajero Central" },
    branch: { id: "br-central", code: "CEN", name: "Central" },
    payloadJson: { orderNumber: mockTicket.orderNumber, productName: r.productName, quantity: r.quantity, currentPrice: r.currentPrice, requestedPrice: r.requestedPrice, effectiveCost: 70, note: r.note },
  };
}
// Misma regla que productTextSearchSql: cada palabra en nombre o SKU.
const mockMatches = (p: MockProduct, q: string) => q.trim().toUpperCase().split(/\s+/).filter(Boolean).every((t) => `${p.sku} ${p.name}`.toUpperCase().includes(t));
function mockProductRow(p: MockProduct) {
  return {
    id: p.id, sku: p.sku, name: p.name, unit: p.unit, isActive: true, barcode: null, barcodes: [],
    category: mockCategories.find((c) => c.id === p.categoryId) ?? null,
    inventoryBalances: [], branchProductSettings: [], reorderPolicies: [], totalStock: 0, effectiveCost: null, basePrice: 100,
    allSharedInventoryBalances: [], branchEffectivePricing: [],
    stockConversion: p.saleUnit
      ? { stockGroupId: "g-hierro", stockGroupCode: "HIERRO_3_8_STD", stockGroupName: "Hierro 3/8 STD", baseUnit: "VARILLA", saleUnit: p.saleUnit, conversionFactor: p.factor ?? 1, isCanonical: Boolean(p.canonical) }
      : null,
  };
}

/* ── Servidor ───────────────────────────────────────────────────────────────── */

function send(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Set-Cookie": SESSION_COOKIE, ...extraHeaders });
  res.end(JSON.stringify(body));
}
const ok = (res: http.ServerResponse, data: unknown) => send(res, 200, { ok: true, data });

type MockCash = { id: string; status: "OPEN" | "RECONCILING" | "CLOSED"; opening: number; cashPayments: number; openedAt: string; counted?: number; declared?: boolean; usdPayments?: number };
const mockCashOpenedAt = (() => { const d = new Date(); d.setHours(7, 32, 0, 0); return d.toISOString(); })();
const mockCashCloseAt = new Date(Date.now() + 20 * 60_000).toISOString();
// El conteo a ciegas arranca 20 min antes del cierre: en el mock, desde que arranca.
const mockCashCountFrom = new Date(Date.now() - 60_000).toISOString();
const mockCash = new Map<string, MockCash>([["br-central", { id: "cs-1", status: "OPEN", opening: 2000, cashPayments: 17650.5, openedAt: mockCashOpenedAt }]]);
let mockLastCashFund: { amount: number; note: string | null; declaredAt: string } | null = { amount: 2000, note: "Sencillo: 40 × C$20, 60 × C$10, 80 × C$5, 200 × C$1", declaredAt: mockCashOpenedAt };
// Contar lo guardado: lo que el sistema cree que hay en Central y el último conteo que cuadró.
// % de comisión de tarjeta guardado en la cuenta por liquidar (el último que se usó).
let mockCardFeePercent: number | null = null;
let mockRetainedCentral = 34120;
let mockRetainedLastCount: { at: string; amount: number } | null = null;
const mockCashMovements: Array<{ id: string; sessionId: string; type: string; amount: number; reason: string; createdAt: string; expense?: { category: string; conceptId: null; concept: null; receiptNumber: null; receiptPhotoUrl: string | null } }> = [
  { id: "cm-1", sessionId: "cs-1", type: "EXPENSE_OUT", amount: 850, reason: "Almuerzo del personal", createdAt: mockCashOpenedAt, expense: { category: "FOOD", conceptId: null, concept: null, receiptNumber: null, receiptPhotoUrl: null } },
  { id: "cm-2", sessionId: "cs-1", type: "CASH_OUT", amount: 350, reason: "Retiro de efectivo (cambio a otra caja)", createdAt: mockCashOpenedAt },
];

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
  const path = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  // Login de preview: setea cookie y manda directo al panel de Planilla.
  if (path === "/api/dev/login") {
    res.writeHead(302, { Location: "/app/master/finance", "Set-Cookie": SESSION_COOKIE });
    res.end();
    return;
  }

  if (path === "/api/auth/session") {
    return ok(res, { authenticated: true, user: sessionUser });
  }
  if (path === "/api/auth/csrf") {
    return ok(res, { csrfToken: "dev-preview-csrf" });
  }
  if (path === "/api/auth/login" && method === "POST") {
    return ok(res, { authenticated: true, user: sessionUser });
  }

  // Reposición y envíos (dev-mock-replenishment.ts). El cuerpo solo se lee en sus rutas.
  if (/^\/api\/(inventory\/replenishment|master\/replenishment|master\/transfers|transfers\/groups)(\/|$)/.test(path) || (path === "/api/catalog/products" && method === "GET")) {
    try {
      const data = handleReplenishmentMock(path, method, url.searchParams, method === "GET" ? {} : await readJson(req));
      if (data !== undefined) return ok(res, data);
    } catch (error) {
      if (!(error instanceof MockError)) throw error;
      return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: error.message } });
    }
  }

  if (path === "/api/branches") {
    return ok(res, branches);
  }

  // "Mi día" de la caja: Central con día movido, Demo con caja cerrada y nada pendiente.
  // Caja (/app/branch/cash): br-central arranca abierta; abrir, pedir cierre y cerrar viven en memoria.
  if (path === "/api/cashier/cash-boxes") {
    const branchId = url.searchParams.get("branchId") ?? "";
    return ok(res, [{ id: `cb-${branchId}`, code: "CAJA-01", description: branchId === "br-central" ? "Caja principal Central" : "Caja principal" }]);
  }
  // Tipo de cambio (Configuración y Tesorería): arranca vacío, como producción; guardar agrega al histórico.
  const approvalMatch = path.match(/^\/api\/approvals\/([^/]+)$/);
  if (approvalMatch && method === "PATCH") {
    const r = mockPriceRequests.find((x) => x.id === approvalMatch[1]);
    if (!r) return ok(res, { id: approvalMatch[1] });
    const body = await readJson(req);
    r.status = body.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    r.resolutionNotes = (body.resolutionNotes as string | undefined) ?? null;
    const line = mockTicket.lines.find((l) => l.id === r.lineId);
    if (r.status === "APPROVED" && line) line.unitPrice = r.requestedPrice;
    return ok(res, mockPriceRequestApproval(r));
  }
  if (path === "/api/approvals" && method === "GET") {
    // Una solicitud de préstamo de muestra para la cola del Centro de mando.
    return ok(res, [...mockPriceRequests.filter((r) => r.status === "REQUESTED").map(mockPriceRequestApproval), {
      id: "apr-loan-1", type: "OPERATION_OVERRIDE", status: "REQUESTED", branchId: "br-central",
      reason: "Emergencia médica de su mamá", referenceType: "EMPLOYEE_LOAN", referenceId: "e2",
      createdAt: new Date().toISOString(),
      requestedBy: { id: "sup-1", username: "supervisor", fullName: "Supervisor Central" },
      branch: { id: "br-central", code: "CEN", name: "Central" },
      payloadJson: { employeeId: "e2", employeeName: "Empleado B", amount: 3000, installmentAmount: 500, installmentFrequency: "BIWEEKLY", activeLoanBalance: 0 },
    }, {
      id: "apr-material-1", type: "OPERATION_OVERRIDE", status: "REQUESTED", branchId: "br-central",
      reason: "Compra con dinero guardado: LATA DE ARENA", referenceType: "MATERIAL_PURCHASE", referenceId: "adj-1",
      createdAt: new Date().toISOString(),
      requestedBy: { id: "sup-1", username: "supervisor", fullName: "Supervisor Central" },
      branch: { id: "br-central", code: "CEN", name: "Central" },
      payloadJson: { paidFrom: "RETAINED", productName: "LATA DE ARENA", unit: "LATA", quantity: 40, amount: 4700, unitCost: 117.5, supplierName: "Arenera El Río" },
    }]);
  }
  if (path === "/api/payroll/loan-requests" && method === "GET") {
    return ok(res, {
      employees: [{ id: "e1", fullName: "Empleado A", position: "Cajero" }, { id: "e2", fullName: "Empleado B", position: "Bodeguero" }],
      requests: [{ id: "apr-loan-1", status: "REQUESTED", reason: "Emergencia médica", createdAt: new Date().toISOString(), resolutionNotes: null, payloadJson: { employeeName: "Empleado B", amount: 3000 } }],
    });
  }
  if (path === "/api/payroll/suggested") {
    // Muestra fija de la tarjeta "Planilla sugerida" del Centro de operaciones.
    const half = (amount: number, paid: boolean) => ({ amount, paid });
    return ok(res, {
      year: 2026, month: 11, draftRunId: null,
      pending: [
        { employeeId: "e1", fullName: "Empleado A", branchName: "Managua Central", grossSalary: 10000, totalDeductions: 700, netPay: 9300, firstHalf: 5000, secondHalf: 4300 },
        { employeeId: "e2", fullName: "Empleado B", branchName: "Rivas", grossSalary: 9000, totalDeductions: 630, netPay: 8370, firstHalf: 4500, secondHalf: 3870 },
      ],
      pendingTotals: { netPay: 17670, firstHalf: 9500, secondHalf: 8170 },
      posted: [
        { employeeId: "e3", fullName: "Empleado C", branchName: "Masaya", netPay: 7726.96, firstHalf: half(4750, true), secondHalf: half(2976.96, false) },
      ],
      nextPayday: { date: new Date(Date.now() + 86_400_000).toISOString(), nominalDay: 30, adjusted: false, adjustedReason: null, half: 2, year: 2026, month: 11 },
    });
  }
  if (path === "/api/master/treasury/exchange-rates" && method === "GET") return ok(res, mockExchangeRates);
  if (path === "/api/master/treasury/exchange-rates" && method === "POST") {
    const body = await readJson(req);
    const row = { id: `xr-${mockExchangeRates.length + 1}`, fromCurrency: "USD", toCurrency: "NIO", rate: String(body.rate), effectiveAt: new Date().toISOString(), source: "MANUAL", createdBy: { fullName: "Master Demo", username: "master" } };
    mockExchangeRates.unshift(row);
    return ok(res, row);
  }
  // Cuentas a las que puede entrar una transferencia (cobro): una en córdobas y una en dólares.
  // branchIds: sucursales que la usan (vacío = todas) — mismo filtro que accountsForBranchWhere.
  if (path === "/api/master/treasury/bank-accounts") {
    const branchId = url.searchParams.get("branchId");
    return ok(res, mockBankAccounts.filter((a) => !branchId || a.branchIds.length === 0 || a.branchIds.includes(branchId)));
  }
  if (path === "/api/master/treasury/bank-accounts/with-balances") {
    // Tesorería (pantalla Master): bancos con saldo + una cuenta "Por liquidar" (tarjeta) y una caja fuerte, para ver todas las tarjetas de la portada.
    const bal = (balance: number, pendingOpening = false) => ({ openingBalance: 0, openingBalanceAt: pendingOpening ? null : "2026-12-01T00:00:00.000Z", totalIn: balance, totalOut: 0, balance, pendingOpening });
    return ok(res, [
      ...mockBankAccounts.map((a, i) => ({ ...a, type: "BANK", branchId: null, isActive: true, acceptsCustomerPayments: true, cards: i === 0 ? [{ id: "card-1", accountId: a.id, label: "Tarjeta compras", brand: "VISA", last4: "4421", cardType: "DEBIT", isActive: true }] : [], balance: bal(i === 0 ? 48250.5 : 1200, i === 1) })),
      { id: "ta-settle", type: "SETTLEMENT", bankName: "BAC", accountAlias: "Por liquidar · tarjeta", accountNumber: "", currencyCode: "NIO", branchId: null, branchIds: [], isActive: true, owner: null, acceptsCustomerPayments: false, cardFeePercent: mockCardFeePercent, cards: [], balance: bal(6380) },
      { id: "ta-safe", type: "SAFE", bankName: "Caja fuerte", accountAlias: "Caja fuerte Central", accountNumber: "", currencyCode: "NIO", branchId: "br-central", branchIds: [], isActive: true, owner: null, acceptsCustomerPayments: false, cards: [], balance: bal(15000) },
    ]);
  }
  const bankAccountPatch = path.match(/^\/api\/master\/treasury\/bank-accounts\/([^/]+)$/);
  if (bankAccountPatch && method === "PATCH") {
    const body = await readJson(req);
    const acc = mockBankAccounts.find((a) => a.id === bankAccountPatch[1]);
    if (acc && Array.isArray(body.branchIds)) acc.branchIds = body.branchIds as string[];
    return ok(res, acc);
  }
  if (/^\/api\/master\/treasury\/bank-accounts\/[^/]+\/ledger$/.test(path)) {
    const day = (d: number) => new Date(Date.UTC(2026, 11, d, 15)).toISOString();
    return ok(res, { rangeStartBalance: 0, totalCount: 3, rows: [
      { id: "le-3", direction: "OUT", amount: 2500, entryType: "SUPPLIER_PAYMENT", counterpartyType: "SUPPLIER", counterpartyName: "Ferretería El Clavo", reference: "CK-0012", notes: null, occurredAt: day(9), runningBalance: 45750.5, bankDeposit: null },
      { id: "le-2", direction: "IN", amount: 18250.5, entryType: "DEPOSIT_CONFIRMED", counterpartyType: "BRANCH", counterpartyName: "Masaya", reference: "DEP-7781", notes: null, occurredAt: day(5), runningBalance: 48250.5, bankDeposit: { id: "bd-2", voidedAt: null, voidReason: null, confirmedBy: { fullName: "Master Demo", username: "master" } } },
      { id: "le-1", direction: "IN", amount: 30000, entryType: "DEPOSIT_CONFIRMED", counterpartyType: "BRANCH", counterpartyName: "Rivas", reference: "DEP-7702", notes: null, occurredAt: day(2), runningBalance: 30000, bankDeposit: { id: "bd-1", voidedAt: day(3), voidReason: "Depósito duplicado", confirmedBy: { fullName: "Master Demo", username: "master" } } },
    ] });
  }
  if (path === "/api/master/treasury/position") {
    const z = { total: 0, byCurrency: {} };
    return ok(res, {
      banks: { total: 48250.5, byCurrency: { NIO: 48250.5, USD: 1200 } }, settlement: { total: 6380, byCurrency: { NIO: 6380 } }, safe: { total: 15000, byCurrency: { NIO: 15000 } }, custody: z,
      latestExchangeRate: { rate: MOCK_USD_RATE, effectiveAt: "2026-12-10T12:00:00.000Z", source: "MANUAL" },
      accountsPendingOpening: [{ id: "ba-2", bankName: "Banpro", accountAlias: "Dólares", type: "BANK" }],
    });
  }
  if (path === "/api/master/treasury/deposit-policy" && method === "GET") return ok(res, [{ id: "dp-1", branchId: "br-central", thresholdAmount: "30000", maxDaysHolding: 3 }]);
  if (path === "/api/master/treasury/cash-positions") {
    // Una sucursal en cada estado que Tesorería distingue: lista para depositar, acumulando y al día.
    const pos = (branchId: string, accumulatedAmount: number, state: string, policy: { thresholdAmount: number; maxDaysHolding: number } | null) => ({
      branchId, cashInDrawerToday: 4200, accumulatedAmount, cashFundAmount: 400, pendingDeposit: accumulatedAmount + 4200, pendingDepositNote: null,
      directDepositAvailable: accumulatedAmount, inTransitAmount: 0, state, policy,
      projection: policy ? { earliestDate: "2026-12-12", likelyDate: "2026-12-13", basis: "promedio 7 días", confidence: "MEDIUM" } : null, anomaly: null,
    });
    return ok(res, [
      { branch: { id: "br-central", code: "CEN", name: "Central" }, position: pos("br-central", mockRetainedCentral, "READY", { thresholdAmount: 30000, maxDaysHolding: 3 }), consecutivePostponements: 1, lastCount: mockRetainedLastCount },
      { branch: { id: "br-demo", code: "DEMO", name: "Demo antigüedad" }, position: pos("br-demo", 9800, "ACCUMULATING", null), consecutivePostponements: 0 },
      { branch: { id: mockWarehouse.id, code: mockWarehouse.code, name: mockWarehouse.name }, position: pos(mockWarehouse.id, 0, "CLEAR", null), consecutivePostponements: 0 },
    ]);
  }
  if (path === "/api/master/treasury/card-settlements" && method === "POST") {
    const body = await readJson(req) as { grossAmount: number; feeAmount?: number; feePercent?: number };
    if (body.feePercent != null) mockCardFeePercent = Number(body.feePercent);
    return ok(res, { grossAmount: body.grossAmount, feeAmount: body.feeAmount ?? 0, netAmount: Number(body.grossAmount) - Number(body.feeAmount ?? 0) });
  }
  if (path === "/api/master/treasury/retained-count" && method === "POST") {
    const body = await readJson(req) as { countedAmount: number; explain?: { kind: string; amount: number } };
    if (!body.explain) {
      if (Math.abs(body.countedAmount - mockRetainedCentral) > 0.005) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "Todavía hay diferencia sin explicar" } });
      mockRetainedLastCount = { at: new Date().toISOString(), amount: body.countedAmount };
      return ok(res, { countedAt: mockRetainedLastCount.at, countedAmount: body.countedAmount });
    }
    mockRetainedCentral = Math.round((mockRetainedCentral + (body.explain.kind === "SURPLUS" ? body.explain.amount : -body.explain.amount)) * 100) / 100;
    return ok(res, { systemAmount: mockRetainedCentral, difference: Math.round((body.countedAmount - mockRetainedCentral) * 100) / 100 });
  }
  if (path === "/api/master/treasury/branch-deposits" && method === "POST") {
    const body = await readJson(req) as { amount: number };
    mockRetainedCentral = Math.round((mockRetainedCentral - Number(body.amount)) * 100) / 100;
    return ok(res, { depositId: "dep-mock" });
  }
  if (path === "/api/master/treasury/custody-accounts") return ok(res, [
    { account: { id: "cu-1", accountAlias: "Custodia Central", branch: { id: "br-central", code: "CEN", name: "Central" }, holderUser: { id: "u-2", fullName: "Cajera Central" } }, balance: { openingBalance: 0, openingBalanceAt: null, totalIn: 12500, totalOut: 0, balance: 12500, pendingOpening: false }, intendedBankAccountId: "ba-1", isLegacyCustody: false },
  ]);
  if (path === "/api/master/treasury/retained-cash-expenses") return ok(res, []);
  if (path === "/api/master/treasury/entries-by-account") return ok(res, [
    { account: { id: "ba-1", bankName: "BAC", accountAlias: "Operativa", accountNumber: "100200300", currencyCode: "NIO" }, total: 48250.5, breakdown: [{ entryType: "DEPOSIT_CONFIRMED", total: 48250.5, count: 2 }] },
  ]);
  if (path === "/api/master/treasury/payables") return ok(res, [
    { supplierId: "sup-1", supplierName: "Ferretería El Clavo", totalDebt: 16300, totalPaid: 6800, totalBalance: 9500, orders: [
      { purchaseOrderId: "po-1", orderNumber: "PO-000031", debt: 12000, paid: 2500, balance: 9500, dueDate: "2026-12-20", daysOverdue: null },
      { purchaseOrderId: "po-3", orderNumber: "PO-000029", debt: 4300, paid: 4300, balance: 0, dueDate: "2026-12-01", daysOverdue: null },
    ] },
    { supplierId: "sup-2", supplierName: "CEMEX NICARAGUA (CANAL)", totalDebt: 90348.83, totalPaid: 0, totalBalance: 90348.83, orders: [
      { purchaseOrderId: "po-2", orderNumber: "PO-000030", debt: 90348.83, paid: 0, balance: 90348.83, dueDate: "2026-12-10", daysOverdue: 8 },
    ] },
  ]);
  // Pedidos de compra: uno con deuda, uno vencido, uno pagado, uno por recibir y un borrador.
  if (path === "/api/master/purchase-orders" && method === "GET") {
    const po = (id: string, orderNumber: string, date: string, status: string, supplier: string, total: number) =>
      ({ id, orderNumber, date, status, receptionState: status === "RECEIVED" ? "FULL" : "NONE", supplierNameSnapshot: supplier, supplier, branch: { id: "br-central", code: "MGA", name: "Central" }, total, lines: [] });
    return ok(res, [
      po("po-1", "PO-000031", "2026-12-15", "RECEIVED", "Ferretería El Clavo", 12000),
      po("po-2", "PO-000030", "2026-11-10", "RECEIVED", "CEMEX NICARAGUA (CANAL)", 90348.83),
      po("po-3", "PO-000029", "2026-11-01", "RECEIVED", "Ferretería El Clavo", 4300),
      po("po-4", "PO-000032", "2026-12-17", "APPROVED", "Griven", 4330),
      po("po-5", "PO-000033", "2026-12-18", "DRAFT", "Griven", 2900),
    ]);
  }
  if (path === "/api/master/treasury/deposit-summary") return ok(res, { period: { from: "2026-12-01", to: "2026-12-11" }, deposited: { total: 48250.5, count: 2, accountsCount: 1 }, byAccount: [{ accountId: "ba-1", bankName: "BAC", accountAlias: "Operativa", accountNumber: "100200300", currencyCode: "NIO", total: 48250.5, count: 2, lastDepositAt: "2026-12-05T15:00:00.000Z" }], byBranch: [{ branchId: "br-central", branchName: "Central", total: 48250.5, count: 2 }] });
  if (path === "/api/cashier/exchange-rate") return ok(res, { usdToNioRate: MOCK_USD_RATE });

  // Historial de Master: la venta de Rivas que se cobró como efectivo y fue transferencia (para probar "Corregir").
  if (path === "/api/master/sales-orders" && method === "GET") return ok(res, { orders: [mockRivasSummary()] });
  if (path === "/api/master/sales-orders/so-riv-1" && method === "GET") return ok(res, { order: mockRivasDetail() });
  const correctMethod = path.match(/^\/api\/master\/payment-tenders\/([^/]+)\/correct-method$/);
  if (correctMethod && method === "POST") {
    const body = await readJson(req);
    if (!String(body.referenceNumber ?? "").trim()) return send(res, 400, { ok: false, error: { code: "PAYMENT_REFERENCE_REQUIRED", message: "Falta la referencia." } });
    mockRivasTender = { method: String(body.method), referenceNumber: String(body.referenceNumber) };
    return ok(res, { paymentTenderId: correctMethod[1], method: body.method, amount: 7600 });
  }
  if (path === "/api/master/finance/summary") return ok(res, mockFinanceSummary());
  if (path === "/api/master/finance/product-profit") {
    const rates = expenseRateByBranch([{ branchId: "b1", sales: 500000, expenses: 49000 }], 0);
    const rows = buildProductProfit([
      { branchId: "b1", productId: "p1", sku: "MAD-001", name: "TABLA 1X12X6", quantity: 120, sales: 90000, cost: 50000, uncostedQuantity: 0 },
      { branchId: "b1", productId: "p2", sku: "CEM-001", name: "CEMENTO CANAL 42.5KG", quantity: 450, sales: 187975, cost: 174902, uncostedQuantity: 0 },
      { branchId: "b1", productId: "p3", sku: "FER-002", name: "ALAMBRE DE AMARRE #18", quantity: 80, sales: 7075, cost: 6920, uncostedQuantity: 0 },
      { branchId: "b1", productId: "p4", sku: "HIE-003", name: "HIERRO DE 3/8 STD", quantity: 150, sales: 22417, cost: 0, uncostedQuantity: 150 },
    ], rates, 3);
    const sum = (k: "sales" | "cost" | "grossProfit" | "expenseShare" | "netProfit" | "emergency" | "free") => rows.reduce((s, r) => s + r[k], 0);
    const totals = { sales: sum("sales"), cost: sum("cost"), grossProfit: sum("grossProfit"), expenseShare: sum("expenseShare"), netProfit: sum("netProfit"), emergency: sum("emergency"), free: sum("free"), freePercent: 10 };
    return ok(res, { emergencyPercent: 3, expenseRates: [{ branchId: "b1", branchCode: "CEN", sales: 500000, expenses: 49000, percent: 9.8 }], centralExpenses: 0, totals, missingCostCount: 1, uncostedSales: 22417, rows });
  }
  // Día operativo: Masaya del 21-nov tal como quedó en la base (sobrante C$2,165, sencillo 40 → 10).
  if (path === "/api/master/operations/pending-review") return ok(res, [
    { id: "day-msy-21", branchId: "br-central", branchCode: "MSY", branchName: "Masaya", businessDate: "2026-11-21", daysWaiting: 2, salesTotal: 19505, paidSalesCount: 41, expectedCashTotal: 19545, countedCashTotal: 21710, cashDifferenceTotal: 2165, attention: { autoClosedPendingReviewCount: 0, openOrReconcilingCashSessionsCount: 0 } },
    { id: "day-riv-21", branchId: "br-demo", branchCode: "RIV", branchName: "Rivas", businessDate: "2026-11-21", daysWaiting: 2, salesTotal: 34880.5, paidSalesCount: 63, expectedCashTotal: 16615.5, countedCashTotal: 15164, cashDifferenceTotal: -1451.5, attention: { autoClosedPendingReviewCount: 0, openOrReconcilingCashSessionsCount: 0 } },
    { id: "day-mga-21", branchId: "br-mga", branchCode: "MGA", branchName: "Managua", businessDate: "2026-11-21", daysWaiting: 1, salesTotal: 9412, paidSalesCount: 12, expectedCashTotal: 9030.5, countedCashTotal: 0, cashDifferenceTotal: 0, attention: { autoClosedPendingReviewCount: 1, openOrReconcilingCashSessionsCount: 0 } },
    { id: "day-gasto-22", branchId: "br-demo", branchCode: "RIV", branchName: "Rivas", businessDate: "2026-11-22", daysWaiting: 1, salesTotal: 12000, paidSalesCount: 18, expectedCashTotal: 12000, countedCashTotal: 11000, cashDifferenceTotal: -1000, attention: { autoClosedPendingReviewCount: 0, openOrReconcilingCashSessionsCount: 0 } },
  ]);
  // Rivas 21-nov tal como está en la base: US$40 contados sin tasa (no había tasa en Tesorería).
  if (path === "/api/branch/operations/day-riv-21/close-preview") {
    const items = [{ key: "cash_difference", label: "Diferencia de caja", status: "ATTENTION", message: cashDifferenceMessage(-1451.5, 100, 0, 40) }];
    return ok(res, {
      summary: { salesTotal: 34880.5, expectedCashTotal: 16615.5, countedCashTotal: 15164, cashDifferenceTotal: -1451.5,
        cashSessions: [{ id: "cs-riv-21", status: "CLOSED", openingAmount: 485, expectedCashAmount: 16615.5, countedCashAmount: 15164, differenceAmount: -1451.5, cashFundClosedAmount: 464, expectedUsdAmount: null, countedUsdAmount: 40, countedUsdRate: null }] },
      checklist: { items, attention: items, ok: [] },
    });
  }
  // Faltante explicado por un gasto registrado sin caja abierta: debían 12,000, contaron 11,000.
  if (path === "/api/branch/operations/day-gasto-22/close-preview") {
    const items = [
      { key: "open_cash_sessions", label: "Cajas abiertas o en conciliacion", status: "OK", count: 0 },
      { key: "cash_difference", label: "Diferencia de caja", status: "ATTENTION", message: cashDifferenceMessage(-1000, 100, 1000) },
    ];
    return ok(res, {
      summary: { salesTotal: 12000, expectedCashTotal: 12000, countedCashTotal: 11000, cashDifferenceTotal: -1000,
        expensesOffDrawer: { count: 1, total: 1000, items: [{ description: "Pago de flete", amount: 1000 }] },
        cashSessions: [{ id: "cs-gasto-22", status: "CLOSED", openingAmount: 0, expectedCashAmount: 12000, countedCashAmount: 11000, differenceAmount: -1000, cashFundClosedAmount: 0, expectedUsdAmount: 0, countedUsdAmount: null }] },
      checklist: { items, attention: items.filter((i) => i.status === "ATTENTION"), ok: items.filter((i) => i.status === "OK") },
    });
  }
  if (path === "/api/branch/operations/day-msy-21/close-preview") {
    const items = [
      { key: "open_cash_sessions", label: "Cajas abiertas o en conciliacion", status: "OK", count: 0 },
      { key: "auto_closed_pending_review", label: "Cierres automaticos pendientes de revision", status: "OK", count: 0 },
      { key: "pending_payments", label: "Pagos pendientes", status: "OK" },
      { key: "pending_dispatch", label: "Despachos pendientes", status: "OK", count: 0 },
      { key: "critical_brain", label: "Decisiones criticas de Brain", status: "ATTENTION", count: 274 },
      { key: "cash_difference", label: "Diferencia de caja", status: "ATTENTION", message: cashDifferenceMessage(2165, 100) },
    ];
    return ok(res, {
      summary: { salesTotal: 19505, paidSalesCount: 41, expectedCashTotal: 19545, countedCashTotal: 21710, cashDifferenceTotal: 2165,
        cashTenderNetTotal: 16205, cardTenderTotal: 2400, transferTenderTotal: 900, otherTenderTotal: 0,
        pendingPaymentCount: 1, pendingPaymentTotal: 480, cancelledSalesCount: 1, cancelledSalesTotal: 220,
        cashMovements: { inflows: 0, outflows: 150, expenses: 150 },
        cashSessions: [{ id: "cs-msy-21", status: "CLOSED", openedAt: "2026-11-21T13:58:00Z", closedAt: "2026-11-21T23:12:00Z", openingAmount: 40, expectedCashAmount: 19545, countedCashAmount: 21710, differenceAmount: 2165, cashFundClosedAmount: 10, expectedUsdAmount: 0, countedUsdAmount: null, physicalCashBox: { code: "MSY-C1", description: "Caja principal" }, openedBy: { username: "cajera.msy", fullName: "Cajera Masaya" }, closedBy: { username: "cajera.msy", fullName: "Cajera Masaya" } }] },
      checklist: { items, attention: items.filter((i) => i.status === "ATTENTION"), ok: items.filter((i) => i.status === "OK") },
    });
  }
  // Gastos operativos (Finanzas): noviembre con alertas, presupuesto pasado y quincena pagada.
  if (path === "/api/master/finance/expenses/period") return ok(res, {
    period: { kind: "MONTH", start: "2026-11-01T06:00:00Z", end: "2026-12-01T05:59:59Z", label: "Noviembre 2026", previous: { start: "2026-10-01T06:00:00Z", end: "2026-11-01T05:59:59Z", label: "Octubre 2026" }, next: { start: "2026-12-01T06:00:00Z", end: "2027-01-01T05:59:59Z", label: "Diciembre 2026" } },
    basis: "PAID", branchId: null,
    totals: { expenseTotal: 49288.52, netSales: 616000, cogs: 496078.3, grossProfit: 119921.7, operatingProfit: 70633.18, expenseToSalesPercent: 8, outsideOperation: 1310 },
    byGroup: [
      { group: "FIXED", label: "Gastos fijos", total: 35344.52 },
      { group: "OPERATION", label: "Gastos de operación", total: 12619 },
      { group: "SUPPLIES", label: "Suministros", total: 1325 },
      { group: "OUTSIDE", label: "Fuera de la operación", total: 1310 },
    ],
    byCategory: [
      { category: "PAYROLL", total: 32044.52, previousTotal: 15000, average4: 14969.6, deltaPercent: 114, budgetProrated: 30000, budgetExecutedPercent: 107, byConcept: [{ conceptId: null, conceptName: null, total: 32044.52 }] },
      { category: "OTHER", total: 8333, previousTotal: 5000, average4: 5369.25, deltaPercent: 55, budgetProrated: 0, budgetExecutedPercent: null, byConcept: [{ conceptId: null, conceptName: null, total: 8333 }] },
    ],
    byBranch: [], bySource: [], byDay: [],
    comparison: { previousTotal: 29000, average4Total: 28000 },
    budget: { totalProrated: 44109.97, executedPercent: 112 },
    payroll: { netPaid: 15500, inssPatronal: 3332.5, inatec: 310, provisions: 0, pending: 0, halvesPaid: ["FIRST_HALF"] },
    alerts: [{ code: "CATEGORY_SPIKE", message: "Otro subió 55% vs el promedio (C$5,369.25 → C$8,333.00).", category: "OTHER", href: null }, { code: "NO_RECEIPT", message: "8 gastos sin recibo por más de C$1,000.00 (C$48,268.52 en total).", category: null, href: null }],
    informative: { purchasesPaid: 120000, internalFreightCost: 0, internalFreightOverlapWarning: null },
    rows: { items: [], total: 0, limit: 200, offset: 0 },
  });
  if (path === "/api/master/finance/trend") {
    // 12 meses de ejemplo (dic-2025 → nov-2026) para ver las gráficas del Resumen.
    const points = Array.from({ length: 12 }, (_, i) => {
      const month = ((11 + i) % 12) + 1;
      const year = i < 1 ? 2025 : 2026;
      const netSales = Math.round(330000 + i * 8000 + Math.sin(i * 1.3) * 25000);
      const cogs = Math.round(netSales * 0.745);
      const cashExpenses = 11000 + (i % 3) * 900, bankExpenses = 6000 + (i % 4) * 400, retainedCashExpenses = 1200;
      const payrollPaid = 45000, cardFees = i >= 9 ? 900 + (i - 9) * 300 : 300, cashOverages = 150, cashShortages = i % 5 === 0 ? 400 : 0;
      const operatingProfit = netSales - cogs - cashExpenses - bankExpenses - retainedCashExpenses - payrollPaid - cardFees + cashOverages - cashShortages;
      return { year, month, grossSales: netSales + 2000, refunds: 2000, netSales, cogs, grossProfit: netSales - cogs, grossMarginPercent: 25.5,
        cashExpenses, bankExpenses, retainedCashExpenses, payrollPaid, cardFees, cashOverages, cashShortages, operatingProfit };
    });
    return ok(res, { branchId: null, months: 12, points });
  }
  if (path === "/api/cashier/bank-accounts") return ok(res, [{ id: "ba-1", bankName: "BAC", accountAlias: "Operativa", accountNumber: "100200300", currencyCode: "NIO" }]);
  if (path === "/api/cashier/branch-people") return ok(res, [{ id: "u-2", fullName: "Elena Bermúdez", roleLabel: "Supervisora" }]);
  if (path === "/api/cashier/cash-sessions/active") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const cash = mockCash.get(branchId);
    if (!cash || cash.status === "CLOSED") return ok(res, null);
    const blindCount = cash.status === "RECONCILING" || Date.now() >= Date.parse(mockCashCountFrom);
    // Igual que la API: la sucursal nunca recibe cuánto debe haber.
    return ok(res, {
      id: cash.id, status: cash.status, openingAmount: String(cash.opening), openedAt: cash.openedAt,
      expectedCashAmount: null, openedBy: { username: "maria", fullName: "María López" }, canOperate: true, blindCount,
      usdToNioRate: cash.status === "RECONCILING" ? 36.6243 : null,
    });
  }
  // Caja que se cerró sola: GET /api/dev/mock-auto-closed la crea para probar la revisión.
  if (path === "/api/dev/mock-auto-closed") {
    mockAutoClosed.splice(0, mockAutoClosed.length, { id: "cs-auto-1", autoClosedAt: "2026-12-14T23:30:16.310Z", expectedCashAmount: null, hasUsd: true, physicalCashBox: { id: "box-1", code: "CASH-RIV-01" } });
    return ok(res, { created: true });
  }
  if (path === "/api/branch/cash/sessions/auto-closed-pending") return ok(res, mockAutoClosed);
  if (/^\/api\/(branch\/cash|master\/cash-sessions)\/(sessions\/)?[^/]+\/review-auto-close$/.test(path) && method === "POST") {
    const body = await readJson(req);
    const counted = Number(body.countedCashAmount ?? 0);
    const usd = Number(body.countedUsdAmount ?? 0);
    mockAutoClosed.splice(0, mockAutoClosed.length);
    const expectedCash = 21395;
    const difference = Math.round((counted + usd * MOCK_USD_RATE - expectedCash - 20 * MOCK_USD_RATE) * 100) / 100;
    return ok(res, { status: "AUTO_CLOSED", openingAmount: "116", expectedUsdAmount: "20", countedUsdRate: usd > 0 ? MOCK_USD_RATE : null, expectedCash, countedCash: counted, difference });
  }
  // Barra de la caja: mismas cifras que "Mi día" de Central.
  if (path === "/api/branch/pos/realtime-summary") {
    return ok(res, { summary: { paidSalesTotal: 48230.75, paidSalesCount: 23, pendingPaymentTotal: 3200, pendingPaymentCount: 2 } });
  }
  // Contexto de la caja: el cierre automático cae 20 min después de arrancar el mock, para ver el aviso previo.
  if (path === "/api/pos/v2/context") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const cash = mockCash.get(branchId);
    const open = cash?.status === "OPEN";
    return ok(res, {
      workflow: { enableCashier: true, enableDispatch: true, paymentWorkflowMode: "HYBRID", dispatchWorkflowMode: "ENABLED" },
      permissions: { canSendToCashier: true, canCollectHere: true, canCollectByRole: true, canUseCashSession: true, canCloseCash: true },
      cashAutoCloseAt: open ? mockCashCloseAt : null,
      cashCountFrom: open ? mockCashCountFrom : null,
      cashBoxes: [{ id: `cb-${branchId}`, code: "CAJA-01" }],
      assignedSessions: open ? [{ id: cash.id, physicalCashBox: { code: "CAJA-01", description: "Caja principal" } }] : [],
      hasOpenCashSession: open,
      activeCashSessionId: open ? cash.id : null,
      cashSessionProblem: open ? null : cash?.status === "RECONCILING" ? "CASH_SESSION_RECONCILING" : "NO_OPEN_CASH_SESSION",
      operatorUserId: "u-master",
    });
  }
  if (path === "/api/cashier/cash-sessions/open" && method === "POST") {
    const body = await readJson(req);
    const branchId = String(body.branchId ?? "");
    mockCash.set(branchId, { id: `cs-${randomUUID().slice(0, 6)}`, status: "OPEN", opening: Number(body.openingAmount ?? 0), cashPayments: 0, openedAt: new Date().toISOString() });
    return ok(res, { id: mockCash.get(branchId)!.id });
  }
  if (path === "/api/cashier/cash-sessions/close-request" && method === "POST") {
    const body = await readJson(req);
    const cash = [...mockCash.values()].find((c) => c.id === body.cashSessionId);
    if (cash) cash.status = "RECONCILING";
    return ok(res, { status: "RECONCILING" });
  }
  if (path === "/api/cashier/cash-sessions/close" && method === "POST") {
    const body = await readJson(req);
    const cash = [...mockCash.values()].find((c) => c.id === body.cashSessionId);
    if (!cash) return send(res, 400, { ok: false, error: { code: "CASH_SESSION_NOT_RECONCILING", message: "No está en conciliación" } });
    const net = -mockCashMovements.filter((m) => m.sessionId === cash.id).reduce((t, m) => t + m.amount, 0);
    const expectedCash = cash.opening + cash.cashPayments + net;
    const countedCash = Number(body.closingAmount ?? 0);
    const difference = Math.round((countedCash - expectedCash) * 100) / 100;
    cash.status = "CLOSED";
    cash.counted = countedCash;
    // Igual que el servidor real: el cierre guarda el destino solo (sencillo en la gaveta, el resto guardado).
    cash.declared = true;
    if (body.cashFundAmount != null) mockLastCashFund = { amount: Number(body.cashFundAmount), note: (body.cashFundNote as string | null) ?? null, declaredAt: new Date().toISOString() };
    return ok(res, { status: "CLOSED", openingAmount: cash.opening, expectedCash, countedCash, difference, expectedUsd: cash.usdPayments ?? 0, countedUsd: Number(body.countedUsdAmount ?? 0), ...(difference !== 0 ? { warning: { code: "CASH_DIFFERENCE_RECORDED", difference, threshold: 0 } } : {}) });
  }
  // Destino del efectivo al cerrar: obligatorio; si se recarga sin declarar, Caja lo vuelve a pedir.
  // El sencillo declarado es con lo que se propone abrir la próxima vez.
  if (path === "/api/cashier/cash-sessions/after-close") {
    const cash = mockCash.get(url.searchParams.get("branchId") ?? "");
    return ok(res, {
      pendingDeclaration: cash?.status === "CLOSED" && !cash.declared ? { cashSessionId: cash.id, countedAmount: cash.counted ?? 0 } : null,
      lastCashFund: mockLastCashFund,
    });
  }
  const declMatch = path.match(/^\/api\/cashier\/cash-sessions\/([^/]+)\/(destination-declaration|cash-destination)$/);
  if (declMatch && declMatch[2] === "cash-destination") return ok(res, { postponements: [], movements: [] });
  if (declMatch && method === "POST") {
    const body = await readJson(req);
    console.log("[mock] destino declarado", JSON.stringify(body));
    const cash = [...mockCash.values()].find((c) => c.id === declMatch[1]);
    if (cash) cash.declared = true;
    mockLastCashFund = { amount: Number(body.cashFundAmount ?? 0), note: (body.notes as string | null) ?? null, declaredAt: new Date().toISOString() };
    return ok(res, { id: `decl-${declMatch[1]}` });
  }
  if (/^\/api\/branches\/[^/]+\/members$/.test(path)) {
    return ok(res, [{ id: "u-maria", fullName: "María López", username: "maria" }, { id: "u-jose", fullName: "José Pérez", username: "jose" }]);
  }
  if (path === "/api/cashier/v2/cash-movements" && method === "GET") {
    const sessionId = url.searchParams.get("cashSessionId");
    return ok(res, mockCashMovements.filter((m) => m.sessionId === sessionId).map((m) => ({
      id: m.id, type: m.type, amount: String(m.amount), reason: m.reason, notes: null, createdAt: m.createdAt,
      createdBy: { fullName: "María López", username: "maria" }, operatingExpense: m.expense ?? null, cashPurchase: null,
    })));
  }
  // Crédito de clientes y facturas que retiran después (modules/credit).
  if (path === "/api/branch/credit-customers") {
    return ok(res, [
      { id: "cus-1", name: "Constructora El Pino", taxId: "J0310000012345", phone: "8888-1234", limit: 50000, outstanding: 18500, available: 31500, termsDays: 30, surchargePercent: 3 },
      { id: "cus-2", name: "Juan Pérez", taxId: null, phone: "8765-4321", limit: 5000, outstanding: 4200, available: 800, termsDays: 15, surchargePercent: 0 },
    ]);
  }
  if (path === "/api/branch/credits/limit-request" || path === "/api/branch/credits/collect" || path === "/api/branch/credits/deliver") {
    console.log("[mock] crédito", path, JSON.stringify(await readJson(req)));
    return ok(res, { ok: true, requestId: "apr-credit-mock" });
  }
  if (path === "/api/branch/credits" || path === "/api/master/credits") {
    const days = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
    const invoices = [
      { saleOrderId: "so-c1", orderNumber: "MGA-000812", branchId: "br-central", branchCode: "MGA", branchName: "Managua", pendingPickup: false, customerId: "cus-1", customerName: "Constructora El Pino", customerPhone: "8888-1234", credit: 12500, collected: 0, balance: 12500, soldAt: days(8), dueAt: days(-22), termsDays: 30, daysSinceSale: 8, overdue: false, collections: [], lines: [{ name: "CEMENTO CANAL 42.5KG", unit: "BOLSA", brand: "CANAL", quantity: 30, amount: 9000 }, { name: "VARILLA DE HIERRO 3/8 STD", unit: "UNIDAD", brand: null, quantity: 20, amount: 3500 }] },
      { saleOrderId: "so-c3", orderNumber: "MGA-000821", branchId: "br-central", branchCode: "MGA", branchName: "Managua", pendingPickup: false, cashHanded: 400, customerId: "cus-1", customerName: "Constructora El Pino", customerPhone: "8888-1234", credit: 2290, collected: 0, balance: 2290, soldAt: days(1), dueAt: days(-29), termsDays: 30, daysSinceSale: 1, overdue: false, collections: [], lines: [{ name: "CEMENTO CANAL 42.5KG", unit: "BOLSA", brand: "CANAL", quantity: 3, cashQuantity: 1, amount: 1290 }, { name: "SOLDADURA 6013 3/32", unit: "LB", brand: null, quantity: 10, cashQuantity: 0, amount: 900 }, { name: "REGLA 2X2X4", unit: "UNIDAD", brand: null, quantity: 1, cashQuantity: 0, amount: 100 }] },
      { saleOrderId: "so-c2", orderNumber: "MGA-000790", branchId: "br-central", branchCode: "MGA", branchName: "Managua", pendingPickup: true, customerId: "cus-2", customerName: "Juan Pérez", customerPhone: "8765-4321", credit: 4200, collected: 1000, balance: 3200, soldAt: days(19), dueAt: days(4), termsDays: 15, daysSinceSale: 19, overdue: true, collections: [], lines: [{ name: "CEMENTO CANAL 42.5KG", unit: "BOLSA", brand: null, quantity: 20, amount: 4200 }] },
    ];
    const pickups = [
      { saleOrderId: "so-c2", orderNumber: "MGA-000790", branchCode: "MGA", total: 4200, notes: null, customerName: "Juan Pérez", customerPhone: "8765-4321", paidAt: days(19), method: "CREDIT", lines: [{ name: "CEMENTO CANAL 42.5KG", unit: "BOLSA", quantity: 20 }] },
      { saleOrderId: "so-p1", orderNumber: "MGA-000820", branchCode: "MGA", total: 9800, notes: null, customerName: null, customerPhone: null, paidAt: days(1), method: "CASH", lines: [{ name: "BLOQUE 6\"", unit: "UNIDAD", quantity: 400 }, { name: "ARENA", unit: "LATA", quantity: 30 }] },
    ];
    const customers = [
      { id: "cus-1", name: "Constructora El Pino", taxId: "J0310000012345", phone: "8888-1234", limit: 50000, outstanding: 18500, available: 31500, termsDays: 30 },
      { id: "cus-2", name: "Juan Pérez", taxId: null, phone: "8765-4321", limit: 5000, outstanding: 4200, available: 800, termsDays: 15 },
    ];
    const delivered = [{ saleOrderId: "so-d1", orderNumber: "MGA-000801", total: 5037.98, customerName: "Ferretería Los Ángeles", deliveredAt: days(0.1), deliveredBy: "Carolina Méndez", lines: [{ name: "REGLA 1X3X6", quantity: 20 }] }];
    return ok(res, path === "/api/master/credits" ? { invoices, pickups, customers } : { invoices, pickups, delivered });
  }
  if (path === "/api/branch/material-purchases") {
    if (req.method === "POST") return ok(res, { requestId: "mp-mock", cashPurchaseId: "cp-mock" });
    return ok(res, {
      products: [
        { id: "p-lata-arena", name: "LATA DE ARENA", unit: "LATA" },
        { id: "p-lata-piedrin", name: "LATA DE PIEDRIN", unit: "LATA" },
      ],
      requests: [],
      cashOpen: url.searchParams.get("branchId") === "br-central",
      hasRetained: true,
    });
  }
  if (path === "/api/branch/dashboard") {
    const branch = branches.find((b) => b.id === url.searchParams.get("branchId")) ?? branches[0];
    const at = (h: number, m: number) => { const d = new Date(); d.setHours(h, m, 0, 0); return d.toISOString(); };
    if (branch.id !== "br-central") {
      return ok(res, {
        branchId: branch.id, branchName: branch.name, businessDate: new Date().toISOString().slice(0, 10),
        cashSessions: [], sales: { paidCount: 0, byMethod: [], cancelledCount: 0 },
        pending: [], recentSales: [], lowStock: [],
      });
    }
    return ok(res, {
      branchId: branch.id, branchName: branch.name, businessDate: new Date().toISOString().slice(0, 10),
      cashSessions: [{ id: "cs-1", status: "OPEN", openedAt: at(7, 32), boxCode: "CAJA-01", boxName: "Caja principal", openedByName: "María López", countTime: Date.now() >= Date.parse(mockCashCountFrom) }],
      sales: {
        paidCount: 23,
        byMethod: [{ method: "CASH", count: 16 }, { method: "CARD", count: 5 }, { method: "TRANSFER", count: 2 }],
        usdCount: 3,
        cancelledCount: 1,
      },
      pending: [{ key: "payments", count: 2 }, { key: "myDrafts", count: 1 }, { key: "dispatches", count: 3 }],
      recentSales: [
        { paymentId: "pay-1", orderId: "o-1", orderNumber: "MGA-000231", amount: 1250, method: "CASH", paidAt: at(14, 5) },
        { paymentId: "pay-2", orderId: "o-2", orderNumber: "MGA-000230", amount: 8900, method: "CARD", paidAt: at(13, 48) },
        { paymentId: "pay-3", orderId: "o-3", orderNumber: "MGA-000229", amount: 430.5, method: "CASH", paidAt: at(13, 12) },
        { paymentId: "pay-4", orderId: "o-4", orderNumber: "MGA-000228", amount: 6700, method: "TRANSFER", paidAt: at(12, 40) },
        { paymentId: "pay-5", orderId: "o-5", orderNumber: "MGA-000227", amount: 2100, method: "CASH", paidAt: at(11, 55) },
      ],
      lowStock: [
        { productId: "p-pintura", name: "PINTURA DE ACEITE BLANCA", unit: "UN", onHand: 0, soldToday: 3, daysOfCover: 0, level: "out" },
        { productId: "p-cemento", name: "CEMENTO CONTINENTAL", unit: "UN", onHand: 20, soldToday: 13, daysOfCover: 1.5, level: "short" },
        { productId: "p-varilla", name: "VARILLA DE HIERRO 3/8 STD", unit: "VARILLA", onHand: 40, soldToday: 36, daysOfCover: 4.6, level: "watch" },
        { productId: "p-arena", name: "LATA DE ARENA", unit: "LATA", onHand: 575, soldToday: 69, daysOfCover: 17.1, level: "ok" },
        { productId: "p-plywood", name: 'PLYWOOD DE 3/16"', unit: "UNIDAD", onHand: 12, soldToday: 2, daysOfCover: 84, level: "ok" },
      ],
    });
  }

  // ── Catálogo e Inventario (lo mínimo para previsualizar la Lista y su panel de edición) ──
  if (path === "/api/master/branches") return ok(res, [...branches, mockWarehouse].map((b) => ({ ...b, isActive: true })));
  if (path === "/api/master/inventory/config/primary-branch") return ok(res, { branchId: branches[0]?.id ?? null });
  if (path === "/api/master/inventory/nav-counts") return ok(res, { activeProducts: mockProducts.length, negativeStock: 0, lowStock: 0, staleTransfers: 0, pendingQuality: 0 });
  if (path === "/api/master/catalog-inventory" && method === "GET") {
    const listed = mockProducts.filter((p) => mockMatches(p, url.searchParams.get("q") ?? ""));
    return ok(res, {
      branches, categories: mockCategories, costScope: "NETWORK", costBranchId: null, costBranchName: null,
      kpis: { activeProducts: mockProducts.length, skusWithoutInventory: 0, criticalStockProducts: 0, zeroStockProducts: 0, totalInventoryValue: 0, productsWithoutCost: 0, productsWithoutPrice: 0, missingPriceCount: 0 },
      products: listed.map(mockProductRow), balances: [], movements: [], transfers: [], reorderAlerts: [], auditLogs: [],
      pagination: { page: 1, limit: 50, total: listed.length, totalPages: 1 },
    });
  }
  if (path === "/api/master/inventory/products" && method === "GET") {
    const found = mockProducts.filter((p) => mockMatches(p, url.searchParams.get("q") ?? ""));
    const limit = Number(url.searchParams.get("limit") ?? 50);
    return ok(res, { rows: found.slice(0, limit).map((p, i) => ({ id: p.id, sku: p.sku, name: p.name, unit: p.unit, barcode: null, quantityOnHand: (i * 7) % 25, branchStock: branches.map((b, j) => ({ branchId: b.id, quantityOnHand: j === 1 && i === 1 ? -3 : (i * 7 + j * 5) % 25 })) })), nextCursor: null, counts: { ALL: found.length } });
  }
  // ── Carga de precios (un borrador en memoria; PATCH tarda 400 ms como la red real) ──
  if (path === "/api/master/pricing/batches" && method === "GET") {
    return ok(res, { rows: [{ id: "pb-1", code: "CP-0001", status: "DRAFT", target: "GENERAL", branchIds: [], reason: "Prueba", source: "MANUAL", createdByName: "preview.master", appliedByName: null, createdAt: new Date().toISOString(), appliedAt: null, linesTotal: mockLoadLines.length, linesApplied: 0 }], total: 1 });
  }
  if (path === "/api/master/pricing/batches/pb-1" && method === "GET") return ok(res, mockLoadPreview());
  if (path === "/api/master/pricing/batches/pb-1/lines" && method === "PATCH") {
    const body = await readJson(req) as { update?: Array<{ lineId: string; newPrice: number | null }>; add?: Array<{ productId: string }> };
    await new Promise((r) => setTimeout(r, 400));
    for (const u of body.update ?? []) { const l = mockLoadLines.find((x) => x.id === u.lineId); if (l) l.newPrice = u.newPrice; }
    for (const a of body.add ?? []) { const p = mockProducts.find((x) => x.id === a.productId); if (p) mockLoadLines.push({ id: `pl-${p.id}`, productId: p.id, newPrice: null }); }
    return ok(res, mockLoadPreview());
  }
  if (path === "/api/master/catalog-inventory/export" && method === "GET") {
    const buffer = await buildCatalogExportWorkbookFromRows(mockProducts.map((p) => ({
      sku: p.sku, barcode: null, name: p.name, unit: p.unit, isActive: true,
      categoryName: mockCategories.find((c) => c.id === p.categoryId)?.name ?? "",
      standardSalePrice: mockStandardPrices.get(p.id) ?? 100, globalCost: null, stockByBranchId: {},
    })), branches);
    return ok(res, { filename: "catalogo-completo-mock.xlsx", base64: Buffer.from(buffer).toString("base64"), rowCount: mockProducts.length });
  }
  const branchPricingMatch = path.match(/^\/api\/master\/pricing\/product\/([^/]+)\/branches$/);
  if (branchPricingMatch && method === "GET") {
    const standard = mockStandardPrices.get(branchPricingMatch[1]) ?? 190;
    return ok(res, {
      standardSalePrice: standard,
      branches: branches.map((b, i) => ({
        branchId: b.id, branchName: b.name, followsStandard: false,
        effectivePrice: standard - 25 + i * 10, effectiveCost: 150,
        marginPercent: ((standard - 25 + i * 10 - 150) / (standard - 25 + i * 10)) * 100,
        priceExceptionReason: i === 0 ? "Lista de precios (fotos del dueño)" : null,
        priceExceptionAt: i === 0 ? new Date().toISOString() : null,
        hasUnexplainedException: i !== 0,
      })),
    });
  }
  if (path === "/api/catalog/categories" && method === "GET") return ok(res, mockCategories);
  const detailMatch = path.match(/^\/api\/master\/catalog-inventory\/products\/([^/]+)$/);
  if (detailMatch && method === "GET") {
    const p = mockProducts.find((x) => x.id === detailMatch[1]);
    if (!p) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Producto no encontrado." } });
    const branch = { id: branches[0].id, code: branches[0].code, name: branches[0].name };
    return ok(res, {
      product: {
        id: p.id, sku: p.sku, name: p.name, unit: p.unit, isActive: true, standardSalePrice: String(mockStandardPrices.get(p.id) ?? 100), barcode: null,
        category: mockCategories.find((c) => c.id === p.categoryId) ?? null,
        inventoryBalances: [{ id: "bal-1", quantityOnHand: "28", weightedAverageCost: "590", inventoryValue: "16520", branch }],
        inventoryMovements: [], reorderPolicies: [], brainDecisions: [],
        branchProductSettings: [...mockAssignments].filter((k) => k.startsWith(`${p.id}:`)).map((k) => {
          const b = branches.find((x) => x.id === k.split(":")[1])!;
          return { id: k, isAvailable: true, branchCost: null, branchPrice: null, branch: { id: b.id, code: b.code, name: b.name } };
        }),
      },
      auditLogs: [],
    });
  }
  const assignMatch = path.match(/^\/api\/catalog\/products\/([^/]+)\/branch-settings$/);
  if (assignMatch && method === "PATCH") {
    const body = await readJson(req);
    const key = `${assignMatch[1]}:${String(body.branchId)}`;
    if (body.isAvailable) mockAssignments.add(key); else mockAssignments.delete(key);
    return ok(res, { productId: assignMatch[1], branchId: body.branchId, isAvailable: Boolean(body.isAvailable) });
  }
  if (path === "/api/pricing/suggested" && method === "POST") {
    // Calculadora real (pura) para probar redondeo y avisos sin DB.
    const body = await readJson(req) as Parameters<typeof calculatePricingSuggestion>[0];
    try { return ok(res, { ...calculatePricingSuggestion(body), configExists: true }); }
    catch (e) { return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: (e as Error).message } }); }
  }
  if (path === "/api/pricing/product-context" && method === "GET") {
    const p = mockProducts.find((x) => x.id === url.searchParams.get("productId"));
    if (!p) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Producto no encontrado." } });
    return ok(res, {
      productId: p.id, branchId: url.searchParams.get("branchId"), sku: p.sku, name: p.name,
      standardSalePrice: mockStandardPrices.get(p.id) ?? 100, branchPrice: null, effectivePrice: mockStandardPrices.get(p.id) ?? 100, priceSource: "STANDARD",
      branchCost: null, weightedAverageCost: null, effectiveCost: 59, costSource: "NONE", categoryId: p.categoryId, categoryName: "Hierro",
      categoryPolicy: { targetMarginPercent: 30, minProfitAmount: 5, monthlyExpenseAllocation: 0, estimatedMonthlyUnits: 100, isVirtualDefault: true },
    });
  }
  if (path === "/api/pricing/branch-comparison" && method === "GET") {
    // Gasto y venta distintos por sucursal para ver la comparación; la fórmula es la real.
    const q = url.searchParams;
    const productId = q.get("productId") ?? "";
    const standard = mockStandardPrices.get(productId) ?? 100;
    const perBranch: Record<string, { expenses: number; sales: number; margin: number }> = { "br-central": { expenses: 54800, sales: 417000, margin: 30 }, "br-demo": { expenses: 7700, sales: 0, margin: 30 } };
    const rows = branches.map((b) => {
      const cfg = perBranch[b.id] ?? { expenses: 0, sales: 0, margin: 30 };
      const rate = expenseRateFrom(cfg.expenses, cfg.sales);
      const calc = (manual: number) => calculatePricingSuggestion({ baseCost: Number(q.get("baseCost")), taxPercent: Number(q.get("taxPercent") ?? 0), includeTaxInCost: q.get("includeTaxInCost") === "true", monthlyOperatingExpenses: cfg.expenses, expenseAllocationScope: "MANUAL", manualOperatingExpensePerUnit: manual, marginPercent: cfg.margin, roundingRule: (q.get("roundingRule") ?? "NEAREST_1") as Parameters<typeof calculatePricingSuggestion>[0]["roundingRule"] });
      const landed = calc(0).landedCost;
      const r = calc(expensePerUnitForRate(landed, cfg.margin, rate));
      const currentPrice = mockBranchPrices.get(`${productId}:${b.id}`)?.price ?? standard;
      return { branchId: b.id, branchName: b.name, configExists: b.id in perBranch, monthlyExpenses: cfg.expenses, monthlySales: cfg.sales, expenseRatePercent: rate, operatingExpensePerUnit: r.operatingExpensePerUnit, totalInternalCost: r.totalInternalCost, marginPercent: r.marginPercent, suggestedPrice: r.suggestedPrice, currentPrice, diffPercent: Math.round(((currentPrice - r.suggestedPrice) / r.suggestedPrice) * 1000) / 10, profitAfterExpensesAtCurrent: Math.round((currentPrice - landed - currentPrice * ((rate ?? 0) / 100)) * 100) / 100 };
    });
    return ok(res, { rows, spread: branchPriceSpread(rows.map((r) => r.suggestedPrice)) });
  }
  const setPriceMatch = path.match(/^\/api\/master\/pricing\/product\/([^/]+)\/branches\/([^/]+)\/set-price$/);
  if (setPriceMatch && method === "POST") {
    const body = await readJson(req);
    mockBranchPrices.set(`${setPriceMatch[1]}:${setPriceMatch[2]}`, { price: Number(body.price), reason: String(body.reason) });
    return ok(res, { ok: true });
  }
  if (path === "/api/master/pricing/follow-standard" && method === "POST") {
    const body = await readJson(req);
    for (const b of body.branchIds as string[]) mockBranchPrices.delete(`${String(body.productId)}:${b}`);
    return ok(res, { ok: true });
  }
  const pricingMatch = path.match(/^\/api\/master\/pricing\/product\/([^/]+)\/branches$/);
  if (pricingMatch && method === "GET") {
    const standard = mockStandardPrices.get(pricingMatch[1]) ?? 100;
    return ok(res, {
      standardSalePrice: standard,
      branches: branches.map((b) => {
        const own = mockBranchPrices.get(`${pricingMatch[1]}:${b.id}`);
        const price = own?.price ?? standard;
        return { branchId: b.id, branchName: b.name, followsStandard: !own, effectivePrice: price, priceExceptionReason: own?.reason ?? null, priceExceptionAt: own ? new Date().toISOString() : null, effectiveCost: 59, marginPercent: ((price - 59) / price) * 100, hasUnexplainedException: false };
      }),
    });
  }
  if (path === "/api/catalog/products" && method === "GET") {
    return ok(res, mockProducts.filter((p) => mockMatches(p, url.searchParams.get("q") ?? "")).map((p) => ({ ...p, effectivePrice: mockStandardPrices.get(p.id) ?? 100, availableSaleStock: 50 })));
  }

  if (path === "/api/sales/orders" && method === "GET") return ok(res, mockTicketJson());
  const ticketLines = path.match(/^\/api\/sales\/orders\/([^/]+)\/lines(?:\/([^/]+))?$/);
  if (ticketLines && method === "POST") {
    const body = await readJson(req);
    const productId = String(body.productId ?? "");
    mockTicket.lines.push({ id: `sol-${randomUUID().slice(0, 6)}`, productId, quantity: Number(body.quantity ?? 1), unitPrice: mockStandardPrices.get(productId) ?? 100 });
    return ok(res, mockTicketJson());
  }
  if (ticketLines?.[2] && method === "PATCH") {
    const body = await readJson(req);
    const line = mockTicket.lines.find((l) => l.id === ticketLines[2]);
    if (line) line.quantity = Number(body.quantity ?? line.quantity);
    return ok(res, mockTicketJson());
  }
  const priceReq = path.match(/^\/api\/sales\/orders\/([^/]+)\/price-requests$/);
  if (priceReq && method === "GET") return ok(res, [...mockPriceRequests].reverse().map(({ id, lineId, status, requestedPrice, resolutionNotes, createdAt }) => ({ id, lineId, status, requestedPrice, resolutionNotes, createdAt })));
  if (priceReq && method === "POST") {
    const body = await readJson(req);
    const line = mockTicket.lines.find((l) => l.id === body.lineId);
    if (!line) return send(res, 404, { ok: false, error: { code: "SALE_ORDER_LINE_NOT_FOUND", message: "Esa línea ya no está en la venta." } });
    if (!(Number(body.unitPrice) < line.unitPrice)) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: `El precio especial tiene que ser menor que C$ ${line.unitPrice.toFixed(2)}.` } });
    mockPriceRequests.push({ id: `apr-price-${randomUUID().slice(0, 6)}`, lineId: line.id, status: "REQUESTED", requestedPrice: Number(body.unitPrice), currentPrice: line.unitPrice, productName: mockProducts.find((p) => p.id === line.productId)?.name ?? "", quantity: line.quantity, note: String(body.note ?? ""), resolutionNotes: null, createdAt: new Date().toISOString() });
    return send(res, 201, { ok: true, data: { applied: false, created: true } });
  }
  if (ticketLines?.[2] && method === "DELETE") {
    mockTicket.lines = mockTicket.lines.filter((l) => l.id !== ticketLines[2]);
    return ok(res, mockTicketJson());
  }
  const directSale = path.match(/^\/api\/sales\/orders\/([^/]+)\/direct-sale$/);
  if (directSale && method === "POST") {
    const body = await readJson(req);
    if (body.credit || body.pickupLater) console.log("[mock] venta directa crédito/retira", JSON.stringify({ credit: body.credit, pickupLater: body.pickupLater, cashHandedAmount: body.cashHandedAmount, cashHandedLines: body.cashHandedLines }));
    type T = { method: "CASH" | "CARD" | "TRANSFER" | "RETENTION" | "CREDIT"; amount: number; receivedAmount?: number | null; changeAmount?: number | null; receivedUsdAmount?: number | null };
    let tenders: ReturnType<typeof resolveUsdTenders<T>>;
    try {
      tenders = resolveUsdTenders((body.tenders ?? []) as T[], MOCK_USD_RATE);
    } catch (error) {
      return send(res, 400, { ok: false, error: { code: (error as Error).message, message: (error as Error).message } });
    }
    // Factura con retención: misma cuenta que el servidor (line-surcharge.ts); rechaza si la pantalla calculó distinto.
    if (body.retentionPercent) {
      const pct = Number(body.retentionPercent);
      // Al crédito se suma el recargo del cliente (mismo dato que /api/branch/credit-customers).
      const creditPct = (body.credit as { customerId?: string } | undefined)?.customerId === "cus-1" ? 3 : 0;
      const invoice = mockTicket.lines.reduce((t, l) => t.add(raisedUnitPrice(new Prisma.Decimal(l.unitPrice.toFixed(2)), pct + creditPct).mul(l.quantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)), new Prisma.Decimal(0));
      const expected = retentionAmountFor(invoice, pct);
      const sent = tenders.find((t) => t.method === "RETENTION")?.amount ?? 0;
      console.log("[mock] retención", pct, "% factura", invoice.toFixed(2), "retención esperada", expected.toFixed(2), "mandada", sent);
      if (!expected.eq(sent)) return send(res, 400, { ok: false, error: { code: "INVALID_PAYMENT_AMOUNT", message: "INVALID_PAYMENT_AMOUNT" } });
    }
    // Igual que submitDirectSale: toda la venta con tarjeta sube cada producto 6%; mezclada, el extra va aparte.
    const wholeCard = isWholeSaleByCard(tenders, body.retentionPercent as number | undefined);
    if (wholeCard) for (const l of mockTicket.lines) l.unitPrice = raisedUnitPrice(new Prisma.Decimal(l.unitPrice.toFixed(2)), CARD_PRICE_PERCENT).toNumber();
    const cardPrice = wholeCard ? { tenders, extra: new Prisma.Decimal(0) } : applyCardPrice(tenders);
    tenders = cardPrice.tenders;
    console.log("[mock] cobro", JSON.stringify(tenders), "extra tarjeta", cardPrice.extra.toFixed(2));
    const cash = [...mockCash.values()].find((c) => c.id === body.cashSessionId);
    if (cash) {
      for (const t of tenders) {
        if (t.method !== "CASH") continue;
        // Mismo invariante que expected-cash.ts: en dólares queda −vuelto en C$ y los US$ aparte.
        cash.cashPayments += t.receivedUsdAmount == null ? t.amount : t.amount - (t.receivedAmount ?? t.amount);
        if (t.receivedUsdAmount != null) cash.usdPayments = (cash.usdPayments ?? 0) + t.receivedUsdAmount;
      }
    }
    const base = mockTicketJson();
    // Corte de madera: igual que el servidor, va dentro del total.
    const cutting = raisedUnitPrice(new Prisma.Decimal(Number(body.cuttingAmount ?? 0)), wholeCard ? CARD_PRICE_PERCENT : 0);
    if (cutting.gt(0)) console.log("[mock] corte de madera", cutting.toFixed(2));
    const paid = { ...base, status: "PAID", cardPriceAmount: cardPrice.extra.toFixed(2), cuttingAmount: cutting.toFixed(2), grandTotal: cardPrice.extra.add(base.grandTotal).add(cutting).toFixed(2) };
    mockTicketSeq += 1;
    mockTicket = { id: `so-mock-${mockTicketSeq}`, orderNumber: `CEN-MOCK-${String(mockTicketSeq).padStart(4, "0")}`, lines: [] };
    return ok(res, paid);
  }
  const productMatch = path.match(/^\/api\/catalog\/products\/([^/]+)$/);
  if (productMatch && method === "PATCH") {
    const product = mockProducts.find((p) => p.id === productMatch[1]);
    if (!product) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Producto no encontrado." } });
    const body = await readJson(req);
    if (typeof body.name === "string") product.name = body.name;
    if (typeof body.standardSalePrice === "number") mockStandardPrices.set(product.id, body.standardSalePrice);
    if (typeof body.unit === "string") {
      product.unit = body.unit.toUpperCase();
      if (product.saleUnit) product.saleUnit = product.unit;
    }
    return ok(res, product);
  }

  if (path === "/api/employees" && method === "GET") {
    return ok(res, employees.map(withEstimate));
  }
  if (path === "/api/employees" && method === "POST") {
    const body = await readJson(req);
    const emp: MockEmployee = {
      id: `emp-${randomUUID().slice(0, 8)}`,
      fullName: String(body.fullName ?? "Sin nombre"),
      position: String(body.position ?? "Vendedor"),
      branchId: String(body.branchId ?? branches[0].id),
      monthlySalary: String(body.monthlySalary ?? "0"),
      startDate: `${String(body.startDate ?? new Date().toISOString().slice(0, 10))}T00:00:00.000Z`,
      endDate: null,
      isActive: true,
      applyIrRetention: Boolean(body.applyIrRetention),
      inssSalary: body.inssSalary != null && body.inssSalary !== "" ? String(body.inssSalary) : null,
      inssFixedLaboral: body.inssFixedLaboral != null && body.inssFixedLaboral !== "" ? String(body.inssFixedLaboral) : null,
      nationalId: typeof body.nationalId === "string" && body.nationalId.trim() ? String(body.nationalId).trim() : null,
      lastLiquidationAt: null,
    };
    employees.push(emp);
    return send(res, 201, { ok: true, data: withEstimate(emp) });
  }
  const empMatch = path.match(/^\/api\/employees\/([^/]+)$/);
  if (empMatch) {
    const emp = employees.find((e) => e.id === empMatch[1]);
    if (!emp) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Empleado no existe" } });
    if (method === "PUT" || method === "PATCH") {
      const body = await readJson(req);
      if (body.fullName !== undefined) emp.fullName = String(body.fullName);
      if (body.position !== undefined) emp.position = String(body.position);
      if (body.branchId !== undefined) emp.branchId = String(body.branchId);
      if (body.monthlySalary !== undefined) emp.monthlySalary = String(body.monthlySalary);
      if (body.startDate !== undefined) emp.startDate = `${String(body.startDate)}T00:00:00.000Z`;
      if (body.applyIrRetention !== undefined) emp.applyIrRetention = Boolean(body.applyIrRetention);
      if (body.inssSalary !== undefined) emp.inssSalary = body.inssSalary != null && body.inssSalary !== "" ? String(body.inssSalary) : null;
      if (body.inssFixedLaboral !== undefined) emp.inssFixedLaboral = body.inssFixedLaboral != null && body.inssFixedLaboral !== "" ? String(body.inssFixedLaboral) : null;
      if (body.nationalId !== undefined) emp.nationalId = typeof body.nationalId === "string" && body.nationalId.trim() ? String(body.nationalId).trim() : null;
      return ok(res, withEstimate(emp));
    }
    if (method === "DELETE") {
      emp.isActive = false;
      emp.endDate = new Date().toISOString();
      return ok(res, withEstimate(emp));
    }
    return ok(res, withEstimate(emp));
  }

  // Gastos operativos (tab Gastos de Finanzas): lista, resumen y consolidado.
  if (path === "/api/expenses" && method === "GET") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const wantsSummary = url.searchParams.get("summary") === "true";
    if (branchId === "all" && wantsSummary) return ok(res, allBranchesSummary());
    if (wantsSummary) return ok(res, expenseSummaryFor(branchId));
    return ok(res, allExpenses().filter((e) => !branchId || e.branchId === branchId));
  }
  if (path === "/api/expenses" && method === "POST") {
    const body = await readJson(req);
    const exp: MockExpense = {
      id: `exp-${randomUUID().slice(0, 8)}`,
      branchId: String(body.branchId ?? branches[0].id),
      category: String(body.category ?? "OTHER"),
      description: String(body.description ?? ""),
      amount: String(body.amount ?? "0"),
      isActive: true,
      effectiveFrom: "2026-07-01T00:00:00.000Z",
      effectiveTo: null,
    };
    manualExpenses.push(exp);
    return send(res, 201, { ok: true, data: exp });
  }
  const expMatch = path.match(/^\/api\/expenses\/([^/]+)$/);
  if (expMatch && method === "DELETE") {
    const exp = manualExpenses.find((e) => e.id === expMatch[1]);
    if (exp) exp.isActive = false;
    return ok(res, { deactivated: true });
  }

  // Gastos del local (pantalla Caja del POS) + presupuesto inteligente.
  if (path === "/api/branch/expenses" && method === "GET") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const today = new Date().toISOString().slice(0, 10);
    return ok(
      res,
      manualExpenses.filter((e) => e.isActive && (!branchId || e.branchId === branchId) && e.effectiveFrom.slice(0, 10) === today),
    );
  }
  if (path === "/api/branch/expense-concepts" || path === "/api/master/finance/expense-concepts") {
    const all = [
      { id: "con-pasaje", name: "Pasaje", category: "TRANSPORT" }, { id: "con-flete", name: "Flete de mandado", category: "TRANSPORT" },
      { id: "con-bolsas", name: "Bolsas", category: "SUPPLIES" }, { id: "con-exhib", name: "Exhibición (bridas, ganchos)", category: "SUPPLIES" },
      { id: "con-herr", name: "Herramienta o equipo", category: "EQUIPMENT" }, { id: "con-mejora", name: "Mejora del local", category: "EQUIPMENT" },
      { id: "con-pers", name: "Gasto personal", category: "OWNER_PERSONAL" }, { id: "con-mand", name: "Mandado personal", category: "OWNER_PERSONAL" },
      { id: "con-rep", name: "Reparación", category: "MAINTENANCE" },
    ];
    const cat = url.searchParams.get("category");
    return ok(res, cat ? all.filter((c) => c.category === cat) : all);
  }
  if (path === "/api/master/finance/expenses/other-for-review" && method === "GET") {
    const rows = [
      { id: "rv-1", amount: 5640, description: "Viaje de arena", effectiveFrom: "2026-11-23T15:00:00Z", payee: null, branchId: "br-demo", category: "OTHER" },
      { id: "rv-2", amount: 1000, description: "Compra de una balanza", effectiveFrom: "2026-11-20T15:00:00Z", payee: null, branchId: "br-central", category: "SUPPLIES" },
      { id: "rv-3", amount: 1040, description: "Maíz quebrado para las gallinas", effectiveFrom: "2026-11-18T15:00:00Z", payee: null, branchId: "br-demo", category: "SUPPLIES" },
      { id: "rv-4", amount: 60, description: "Pasaje al banco", effectiveFrom: "2026-11-17T15:00:00Z", payee: null, branchId: "br-demo", category: "OTHER" },
      { id: "rv-5", amount: 125, description: "Bridas para exhibir", effectiveFrom: "2026-11-15T15:00:00Z", payee: null, branchId: "br-demo", category: "OTHER" },
      { id: "rv-6", amount: 80, description: "Varios", effectiveFrom: "2026-11-14T15:00:00Z", payee: null, branchId: "br-demo", category: "OTHER" },
    ];
    return ok(res, rows.map((r) => ({ ...r, suggestion: suggestExpenseCategory(r.description) })));
  }
  if (path === "/api/branch/expenses" && method === "POST") {
    const body = await readJson(req);
    if (!body.confirmedNotMerchandise) {
      const s = suggestExpenseCategory(String(body.description ?? ""));
      if (s?.isPurchase) return send(res, 409, { ok: false, error: { code: "LOOKS_LIKE_MERCHANDISE", message: `"${s.matchedKeyword}" parece mercadería para vender. Si es así, va como Compra de mercadería, no como gasto.`, details: { matchedKeyword: s.matchedKeyword } } });
    }
    const branchId = String(body.branchId ?? branches[0].id);
    const category = String(body.category ?? "OTHER");
    const amountNum = Number(body.amount ?? 0);
    const description = String(body.description ?? "");
    const outlier = checkOutlier(amountNum, paidHistoryStats(branchId, category));
    const now = new Date();
    const exp: MockExpense = {
      id: `exp-${randomUUID().slice(0, 8)}`,
      branchId,
      category,
      description,
      amount: String(amountNum),
      isActive: true,
      effectiveFrom: `${now.toISOString().slice(0, 10)}T00:00:00.000Z`,
      effectiveTo: `${now.toISOString().slice(0, 10)}T00:00:00.000Z`,
    };
    manualExpenses.push(exp);
    paidExpenseHistory.push({ branchId, category, description, amount: amountNum, date: exp.effectiveFrom });
    return send(res, 201, { ok: true, data: { ...exp, warning: outlier.message } });
  }
  if (path === "/api/finance/expense-history") {
    const branchId = url.searchParams.get("branchId") ?? "br-central";
    const cats = [...new Set(paidExpenseHistory.filter((e) => e.branchId === branchId).map((e) => e.category))];
    return ok(res, {
      historyMonths: 6,
      categories: cats.map((c) => paidHistoryStats(branchId, c)).sort((a, b) => b.monthlyAverage - a.monthlyAverage),
    });
  }

  // Cortes quincenales: pendientes consolidados, por corrida, y pago en bloque.
  if (path === "/api/payroll/disbursements" && method === "GET") {
    const runId = url.searchParams.get("payrollRunId");
    const branchId = url.searchParams.get("branchId");
    if (runId) return ok(res, disbursements.map(serializeDisbursement));
    return ok(
      res,
      disbursements
        .filter((d) => d.status === "PENDING" && (!branchId || d.branchId === branchId))
        .map(serializeDisbursement),
    );
  }
  if (path === "/api/payroll/disbursements/cash-status") {
    return ok(res, []);
  }
  if (path === "/api/payroll/disbursements/pay-pending" && method === "POST") {
    const body = await readJson(req);
    const period = body.period === "SECOND_HALF" ? "SECOND_HALF" : "FIRST_HALF";
    const branchId = typeof body.branchId === "string" && body.branchId ? body.branchId : null;
    const targets = disbursements.filter(
      (d) => d.status === "PENDING" && d.period === period && (!branchId || d.branchId === branchId),
    );
    const now = new Date().toISOString();
    for (const d of targets) {
      d.status = "PAID";
      d.paidAt = now;
    }
    return ok(res, {
      paid: targets.length,
      runsProcessed: targets.length > 0 ? 1 : 0,
      perRun: targets.length > 0 ? [{ payrollRunId: "run-2026-07", paid: targets.length }] : [],
      cashSync: [],
    });
  }

  // Cálculo de nómina (tab Calcular Nómina): misma aritmética real, honrando
  // la selección "esto sí, esto no" (includeEmployeeIds / skipLoanEmployeeIds).
  // Harry tiene un préstamo demo con cuota mensual de C$500.
  if (path === "/api/payroll/calculate" && method === "POST") {
    const body = await readJson(req);
    const include =
      Array.isArray(body.includeEmployeeIds) && body.includeEmployeeIds.length > 0
        ? new Set(body.includeEmployeeIds as string[])
        : null;
    const skipLoans = new Set(Array.isArray(body.skipLoanEmployeeIds) ? (body.skipLoanEmployeeIds as string[]) : []);
    const LOAN_MONTHLY: Record<string, number> = { "emp-harry": 500, "emp-carolina": 1500 };
    // Adelanto de Carolina (12-dic): sale completo de la 1ª quincena.
    const LOAN_FIRST_HALF: Record<string, number> = { "emp-carolina": 1500 };
    const rates = currentRates();
    const at = new Date();
    let totalGross = 0, totalDeductions = 0, totalNet = 0, totalEmployerCost = 0;
    const lines = employees
      .filter((e) => e.isActive && (!include || include.has(e.id)))
      .map((e) => {
        const salary = Number(e.monthlySalary);
        const b = computePayrollLineBreakdown({
          monthlySalary: salary,
          grossSalary: salary,
          daysWorked: 30,
          totalDays: 30,
          rates: { ...rates, aguinaldoMode: "ACCRUE_MONTHLY", vacacionesMode: "ACCRUE_MONTHLY", indemnizacionMode: "ACCRUE_MONTHLY" },
          indemnizacionRate: indemnizacionAccrualRate(monthsOfService(e.startDate, at)),
          applyIrRetention: e.applyIrRetention,
          inssMonthlySalary: e.inssSalary != null ? Number(e.inssSalary) : undefined,
          inssFixedLaboral: e.inssFixedLaboral != null ? Number(e.inssFixedLaboral) : null,
          loanDeductions: skipLoans.has(e.id) ? 0 : LOAN_MONTHLY[e.id] ?? 0,
          absenceDays: unjustifiedDays(e.id, at.getFullYear(), at.getMonth() + 1),
        });
        totalGross = round2(totalGross + b.grossSalary);
        totalDeductions = round2(totalDeductions + b.totalDeductions);
        totalNet = round2(totalNet + b.netPay);
        totalEmployerCost = round2(totalEmployerCost + b.employerCost);
        return {
          employeeId: e.id,
          fullName: e.fullName,
          position: e.position,
          branchId: e.branchId,
          monthlySalary: salary,
          daysWorked: 30,
          totalDays: 30,
          proratedSalary: b.grossSalary,
          isFullMonth: true,
          grossSalary: b.grossSalary,
          inssLaboral: b.inssLaboral,
          ir: b.ir,
          inssPatronal: b.inssPatronal,
          inatec: b.inatec,
          provisions: b.provisions,
          absenceDays: b.absenceDays,
          absenceDeduction: b.absenceDeduction,
          loanDeductions: b.loanDeductions,
          firstHalfDeductions: skipLoans.has(e.id) ? 0 : LOAN_FIRST_HALF[e.id] ?? 0,
          firstHalfAbsence: b.absenceDays > 0 ? b.absenceDeduction : 0,
          otherDeductions: b.otherDeductions,
          netPay: b.netPay,
          employerCost: b.employerCost,
        };
      });
    return ok(res, {
      payrollRunId: "run-preview",
      payrollRunStatus: "DRAFT",
      totalPayroll: totalGross,
      totalGross,
      totalDeductions,
      totalNet,
      totalEmployerCost,
      employeeCount: lines.length,
      rates,
      employees: lines,
    });
  }

  // Centro de Comando (pantalla principal de Master): payload mínimo en ceros
  // para que la página renderice (y se vea el recordatorio de pago 15/30).
  if (path === "/api/master/command-center") {
    return ok(res, {
      generatedAt: new Date().toISOString(),
      totals: {
        salesToday: 24850, openSessions: 0, pendingReviewSessions: 0, reconcilingSessions: 0,
        closuresCompletedToday: 0, boxesActive: 0, boxesTotal: 0, usersOnline: 1, usersIdle: 0,
        usersOffline: 0, paidSalesCount: 0, pendingPaymentTotal: 0, pendingPaymentCount: 0,
        openingCashTotal: 0, cashTenderNetTotal: 18350, cashMovementsNet: 0, cashExpensesTotal: 0,
        cashOutflowsTotal: 0, expectedCashOnHand: 0, cashNetWithoutOpening: 0,
        cardTenderTotal: 4200, transferTenderTotal: 2300, otherTenderTotal: 0,
        usdSales: { count: 3, usd: 120, nio: 4380 },
      },
      attention: {
        pendingApprovals: 1, criticalBrainDecisions: 0, openSecurityAlerts: 0,
        daysPendingApproval: 0, staleOpenDays: 0, productsMissingPrice: 0, pendingDispatchTotal: 0,
      },
      users: { summary: { online: 1, idle: 0, offline: 0, openCashSessions: 0 }, list: [] },
      // Sucursales en ceros: alimentan las tarjetas de sucursal y la de asistencia de hoy.
      byBranch: branches.map((b) => ({
        branchId: b.id, branchCode: b.code, branchName: b.name,
        boxesTotal: 0, boxesActive: 0, openSessions: 0, reconcilingSessions: 0, pendingReviewSessions: 0,
        salesToday: 0, paidSalesCount: 0, pendingPaymentTotal: 0, pendingPaymentCount: 0, openingCashTotal: 0,
        cashTenderNetTotal: 0, cashMovementsNet: 0, cashExpensesTotal: 0, cashOutflowsTotal: 0, expectedCashOnHand: 0,
        cashNetWithoutOpening: 0, cardTenderTotal: 0, transferTenderTotal: 0, otherTenderTotal: 0,
        estimatedCostOfGoodsSold: null, estimatedGrossProfit: null, activeCashSessionIds: [], lastSale: null, operationalDay: null,
        runningOut: { total: 9, outCount: 2, items: [
          { productId: "mock-ro-0", name: "CEMENTO CANAL 42.5KG", unit: "BOLSA", onHand: 12, perDay: 6.6, salesCount: 18, daysOfCover: 1.8, level: "short" },
          { productId: "mock-ro-1", name: "UNION LISA PVC 1/2\" NIC.", unit: "UNIDAD", onHand: 1, perDay: 1.6, salesCount: 9, daysOfCover: 0.6, level: "short" },
          { productId: "mock-ro-2", name: "REGLA 1X3X5", unit: "UNIDAD", onHand: 40, perDay: 7.4, salesCount: 12, daysOfCover: 5.4, level: "watch" },
          { productId: "mock-ro-3", name: "CUARTON 2X2X6", unit: "UNIDAD", onHand: 28, perDay: 4.1, salesCount: 12, daysOfCover: 6.9, level: "watch" },
          { productId: "mock-ro-4", name: "TABLA 1X12X6", unit: "UNIDAD", onHand: 3, perDay: 1.36, salesCount: 3, daysOfCover: 2.2, level: "short" },
          { productId: "mock-ro-5", name: "PLYWOOD DE 1/4\"", unit: "UNIDAD", onHand: 1, perDay: 0.29, salesCount: 2, daysOfCover: 3.5, level: "watch" },
          { productId: "mock-ro-6", name: "CODO MIXTO PVC 1/2\"", unit: "UNIDAD", onHand: 1, perDay: 0.36, salesCount: 4, daysOfCover: 2.8, level: "short" },
          { productId: "mock-ro-7", name: "LATA DE ARENA", unit: "LATA", onHand: 170, perDay: 58.6, salesCount: 8, daysOfCover: 2.9, level: "short" },
          { productId: "mock-ro-8", name: "APAGADOR TORTUGA", unit: "UNIDAD", onHand: 1, perDay: 0.21, salesCount: 3, daysOfCover: 4.7, level: "watch" },
        ], out: [
          { productId: "mock-out-1", name: "PALA REDONDA MANGO CORTO", unit: "UNIDAD", perDay: 0.21, salesCount: 3 },
          { productId: "mock-out-2", name: "LIBRA DE CEMENTO", unit: "LIBRA", perDay: null, salesCount: 1 },
        ] },
      })),
      // La caja de /api/dev/mock-auto-closed sale pendiente en el Centro (botón Contar).
      cashClosures: {
        pending: mockAutoClosed.map((c) => ({
          id: c.id, status: "AUTO_CLOSED_PENDING_REVIEW", branchCode: "RIV", branchName: "Rivas", boxCode: "CASH-RIV-01", boxName: "Caja 1",
          openedBy: "Cajero", closedBy: null, openedAt: "2026-12-14T13:00:00.000Z", closedAt: c.autoClosedAt, autoClosedBySystem: true,
          requiresReview: true, openingAmount: 116, expectedCashAmount: 21395, expectedUsdAmount: 20, countedCashAmount: null, differenceAmount: null,
        })),
        completedToday: [], history: [],
      },
    });
  }

  // Pase de asistencia (POS, antes de abrir caja): estado + roster + toma.
  if (path === "/api/payroll/attendance/roll-call" && method === "GET") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const date = `${url.searchParams.get("date")}T00:00:00.000Z`;
    const roster = employees
      .filter((e) => e.isActive && e.branchId === branchId && !/^cpf/i.test(e.position))
      .map((e) => ({ id: e.id, fullName: e.fullName, position: e.position }));
    const rc = rollCalls.find((r) => r.branchId === branchId && r.date === date);
    const marks = absences
      .filter((a) => a.date === date && roster.some((e) => e.id === a.employeeId))
      .map((a) => ({ employeeId: a.employeeId, kind: a.kind, notes: a.notes }));
    return ok(res, { taken: Boolean(rc), takenAt: null, reviewStatus: rc?.reviewStatus ?? null, presentCount: rc?.presentCount ?? null, absentCount: rc?.absentCount ?? null, roster, marks });
  }
  if (path === "/api/payroll/attendance/roll-call" && method === "POST") {
    const body = await readJson(req);
    const branchId = String(body.branchId ?? "");
    const date = `${String(body.date)}T00:00:00.000Z`;
    const entries = Array.isArray(body.entries) ? (body.entries as Array<{ employeeId: string; status: string; notes?: string }>) : [];
    const takenAt = new Date().toISOString();
    let present = 0;
    let absent = 0;
    for (const entry of entries) {
      const idx = absences.findIndex((a) => a.employeeId === entry.employeeId && a.date === date);
      if (attended(entry.status)) {
        present++;
        if (idx >= 0) absences.splice(idx, 1);
      } else {
        absent++;
        if (idx >= 0) {
          absences[idx].kind = entry.status;
          absences[idx].notes = entry.notes ?? null;
        } else {
          absences.push({ id: `abs-${randomUUID().slice(0, 8)}`, employeeId: entry.employeeId, date, kind: entry.status, notes: entry.notes ?? null });
        }
      }
    }
    // Re-tomar el pase (corrección) vuelve a dejarlo PENDIENTE: Master debe revisar de nuevo.
    let rc = rollCalls.find((r) => r.branchId === branchId && r.date === date);
    if (!rc) {
      rc = { id: `rc-${randomUUID().slice(0, 8)}`, branchId, date, presentCount: present, absentCount: absent, reviewStatus: "PENDING", reviewedByUserId: null, reviewedAt: null };
      rollCalls.push(rc);
    } else {
      rc.presentCount = present;
      rc.absentCount = absent;
      rc.reviewStatus = "PENDING";
      rc.reviewedByUserId = null;
      rc.reviewedAt = null;
    }
    for (const entry of entries) {
      const markIdx = attendanceMarks.findIndex((m) => m.rollCallId === rc!.id && m.employeeId === entry.employeeId);
      const mark: MockAttendanceMark = {
        id: markIdx >= 0 ? attendanceMarks[markIdx].id : `mark-${randomUUID().slice(0, 8)}`,
        rollCallId: rc.id,
        employeeId: entry.employeeId,
        status: entry.status,
        arrivalAt: attended(entry.status) ? takenAt : null,
        notes: entry.notes ?? null,
      };
      if (markIdx >= 0) attendanceMarks[markIdx] = mark;
      else attendanceMarks.push(mark);
    }
    return ok(res, { rollCall: rc, presentCount: present, absentCount: absent });
  }

  // Préstamos y adelantos de pago activos (sin cuota = adelanto de pago).
  if (path === "/api/payroll/loans" && method === "GET") {
    return ok(res, [
      { id: "loan-1", employeeId: "emp-carolina", branchId: "br-central", employee: { fullName: "Carolina Pérez", position: "Cajera" }, branch: { code: "MGA", name: "Managua" }, installments: [], principalAmount: "1500", outstandingBalance: "1500", installmentAmount: null, installmentFrequency: "ADVANCE", issuedAt: "2026-12-12T00:00:00.000Z", status: "ACTIVE", notes: "Solicitud aprobada: Adelanto" },
      { id: "loan-2", employeeId: "emp-harry", branchId: "br-central", employee: { fullName: "Harry Urbina", position: "Bodega" }, branch: { code: "MGA", name: "Managua" }, installments: [], principalAmount: "4000", outstandingBalance: "4000", installmentAmount: "500", installmentFrequency: "MONTHLY", issuedAt: "2026-11-14T00:00:00.000Z", status: "ACTIVE", notes: null },
    ]);
  }

  // Pagos y adelantos de aguinaldo (solo registro, igual que el backend).
  if (path === "/api/payroll/aguinaldo-payments" && method === "GET") {
    const periodYear = Number(url.searchParams.get("periodYear"));
    return ok(res, { periodYear, payments: aguinaldoPayments.filter((p) => p.periodYear === periodYear) });
  }
  if (path === "/api/payroll/aguinaldo-payments" && method === "POST") {
    const body = await readJson(req);
    const payment = { id: `agp-${randomUUID().slice(0, 8)}`, employeeId: String(body.employeeId), periodYear: Number(body.periodYear), kind: String(body.kind), amount: String(body.amount), date: `${String(body.date)}T00:00:00.000Z`, notes: body.notes ? String(body.notes) : null };
    aguinaldoPayments.push(payment);
    return ok(res, payment);
  }
  const agpMatch = /^\/api\/payroll\/aguinaldo-payments\/([^/]+)$/.exec(path);
  if (agpMatch && method === "DELETE") {
    const idx = aguinaldoPayments.findIndex((p) => p.id === agpMatch[1]);
    if (idx >= 0) aguinaldoPayments.splice(idx, 1);
    return ok(res, { deleted: true });
  }

  // Turno de noche (CPF): llegada en la tarde, retiro en la mañana.
  if (path === "/api/payroll/attendance/night" && method === "GET") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const staff = employees
      .filter((e) => e.isActive && e.branchId === branchId && /^cpf/i.test(e.position))
      .map((e) => {
        const mine = attendanceMarks.filter((m) => m.employeeId === e.id && m.arrivalAt).reverse();
        const open = mine.find((m) => !m.departureAt);
        const last = mine.find((m) => m.departureAt);
        return { id: e.id, fullName: e.fullName, position: e.position, openSince: open?.arrivalAt ?? null, last: last ? { arrivalAt: last.arrivalAt, departureAt: last.departureAt } : null };
      });
    return ok(res, { staff });
  }
  if (path === "/api/payroll/attendance/night" && method === "POST") {
    const body = await readJson(req);
    const branchId = String(body.branchId ?? "");
    const date = `${String(body.date)}T00:00:00.000Z`;
    const open = attendanceMarks.find((m) => m.employeeId === body.employeeId && m.arrivalAt && !m.departureAt);
    if (body.action === "LEAVE") {
      if (!open) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "no tiene un turno abierto (no marcó llegada)" } });
      open.departureAt = new Date().toISOString();
    } else {
      if (open) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "ya está en turno; marque primero el retiro" } });
      let rc = rollCalls.find((r) => r.branchId === branchId && r.date === date);
      if (!rc) {
        rc = { id: `rc-${randomUUID().slice(0, 8)}`, branchId, date, presentCount: 0, absentCount: 0, reviewStatus: "PENDING", reviewedByUserId: null, reviewedAt: null };
        rollCalls.push(rc);
      }
      attendanceMarks.push({ id: `mark-${randomUUID().slice(0, 8)}`, rollCallId: rc.id, employeeId: String(body.employeeId), status: "PRESENT", arrivalAt: new Date().toISOString(), departureAt: null, notes: null });
    }
    return ok(res, { ok: true });
  }

  // Pases pendientes de confirmar por Master (anti "buddy punching").
  if (path === "/api/payroll/attendance/roll-call/pending" && method === "GET") {
    const branchId = url.searchParams.get("branchId");
    const list = rollCalls
      .filter((r) => r.reviewStatus === "PENDING" && (!branchId || r.branchId === branchId) && attendanceMarks.some((m) => m.rollCallId === r.id))
      .map((r) => ({
        id: r.id,
        date: r.date,
        presentCount: r.presentCount,
        absentCount: r.absentCount,
        branch: branches.find((b) => b.id === r.branchId) ?? { id: r.branchId, code: "?", name: "?" },
        marks: attendanceMarks
          .filter((m) => m.rollCallId === r.id)
          .map((m) => {
            const emp = employees.find((e) => e.id === m.employeeId);
            return { employeeId: m.employeeId, status: m.status, arrivalAt: m.arrivalAt, notes: m.notes, employee: { id: m.employeeId, fullName: emp?.fullName ?? "—", position: emp?.position ?? "—" } };
          }),
      }))
      .sort((a, b) => b.date.localeCompare(a.date));
    return ok(res, list);
  }
  const confirmMatch = path.match(/^\/api\/payroll\/attendance\/roll-call\/([^/]+)\/confirm$/);
  if (confirmMatch && method === "POST") {
    const rc = rollCalls.find((r) => r.id === confirmMatch[1]);
    if (!rc) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Pase no existe" } });
    const body = await readJson(req);
    const corrections = Array.isArray(body.corrections) ? (body.corrections as Array<{ employeeId: string; status: string; notes?: string }>) : [];
    for (const c of corrections) {
      const markIdx = attendanceMarks.findIndex((m) => m.rollCallId === rc.id && m.employeeId === c.employeeId);
      if (markIdx < 0) continue;
      attendanceMarks[markIdx].status = c.status;
      attendanceMarks[markIdx].notes = c.notes ?? null;
      attendanceMarks[markIdx].arrivalAt = attended(c.status) ? new Date().toISOString() : null;
      const absIdx = absences.findIndex((a) => a.employeeId === c.employeeId && a.date === rc.date);
      if (attended(c.status)) {
        if (absIdx >= 0) absences.splice(absIdx, 1);
      } else if (absIdx >= 0) {
        absences[absIdx].kind = c.status;
        absences[absIdx].notes = c.notes ?? null;
      } else {
        absences.push({ id: `abs-${randomUUID().slice(0, 8)}`, employeeId: c.employeeId, date: rc.date, kind: c.status, notes: c.notes ?? null });
      }
    }
    const finalMarks = attendanceMarks.filter((m) => m.rollCallId === rc.id);
    rc.presentCount = finalMarks.filter((m) => attended(m.status)).length;
    rc.absentCount = finalMarks.length - rc.presentCount;
    rc.reviewStatus = "CONFIRMED";
    rc.reviewedByUserId = sessionUser.userId;
    rc.reviewedAt = new Date().toISOString();
    return ok(res, rc);
  }

  // Calendario de asistencia del mes por sucursal.
  if (path === "/api/payroll/attendance/calendar" && method === "GET") {
    const branchId = url.searchParams.get("branchId") ?? "";
    const year = Number(url.searchParams.get("year"));
    const month = Number(url.searchParams.get("month"));
    const prefix = `${year}-${String(month).padStart(2, "0")}`;
    const rollCallIds = new Set(rollCalls.filter((r) => r.branchId === branchId && r.date.startsWith(prefix)).map((r) => r.id));
    const marksList = attendanceMarks
      .filter((m) => rollCallIds.has(m.rollCallId))
      .map((m) => {
        const rc = rollCalls.find((r) => r.id === m.rollCallId)!;
        const emp = employees.find((e) => e.id === m.employeeId);
        return {
          rollCallId: m.rollCallId,
          date: rc.date.slice(0, 10),
          employeeId: m.employeeId,
          employeeName: emp?.fullName ?? "—",
          position: emp?.position ?? "—",
          status: m.status,
          arrivalAt: m.arrivalAt,
          notes: m.notes,
        };
      })
      .sort((a, b) => a.date.localeCompare(b.date));
    return ok(res, { branchId, year, month, marks: marksList });
  }

  // Ledger de vacaciones: historial por empleado + registro de días gozados/pagados.
  if (path === "/api/payroll/vacation-entries" && method === "GET") {
    const employeeId = url.searchParams.get("employeeId") ?? "";
    const entries = vacationEntries.filter((v) => v.employeeId === employeeId).sort((a, b) => b.date.localeCompare(a.date));
    return ok(res, { employeeId, entries });
  }
  if (path === "/api/payroll/vacation-entries" && method === "POST") {
    const body = await readJson(req);
    const entry: MockVacationEntry = {
      id: `vac-${randomUUID().slice(0, 8)}`,
      employeeId: String(body.employeeId ?? ""),
      date: `${String(body.date)}T00:00:00.000Z`,
      days: Number(body.days ?? 0),
      kind: String(body.kind ?? "GOZADAS"),
      notes: body.notes ? String(body.notes) : null,
    };
    vacationEntries.push(entry);
    return send(res, 201, { ok: true, data: entry });
  }
  const vacMatch = path.match(/^\/api\/payroll\/vacation-entries\/([^/]+)$/);
  if (vacMatch && method === "DELETE") {
    const idx = vacationEntries.findIndex((v) => v.id === vacMatch[1]);
    if (idx >= 0) vacationEntries.splice(idx, 1);
    return ok(res, { deleted: true });
  }

  // Liquidación: ROLLOVER (liquidación y recontratación inmediata — sigue
  // activo, resetea antigüedad) o TERMINATION (baja definitiva, requiere causal).
  if (path === "/api/payroll/settlements" && method === "GET") {
    const employeeId = url.searchParams.get("employeeId") ?? "";
    const list = settlements.filter((s) => s.employeeId === employeeId).sort((a, b) => b.date.localeCompare(a.date));
    return ok(res, { employeeId, settlements: list });
  }
  if (path === "/api/payroll/settlements" && method === "POST") {
    const body = await readJson(req);
    const employeeId = String(body.employeeId ?? "");
    const emp = employees.find((e) => e.id === employeeId);
    if (!emp) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Empleado no existe" } });
    if (!emp.isActive) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "El trabajador ya esta inactivo" } });
    const kind = body.kind === "TERMINATION" ? "TERMINATION" : "ROLLOVER";
    const causal = kind === "TERMINATION" ? String(body.causal ?? "DESPIDO_SIN_CAUSA") : null;

    const at = new Date();
    const anchor = emp.lastLiquidationAt ?? emp.startDate;
    const salary = Number(emp.monthlySalary);
    const aguinaldo = aguinaldoAccrued(salary, anchor, at);
    const daysAccrued = vacationDaysAccrued(anchor, at);
    const daysTaken = vacationDaysTaken(emp.id);
    const vacationDaysBalance = Math.max(0, round2(daysAccrued - daysTaken));
    const vacationValue = vacationPayout(vacationDaysBalance, salary);
    const paysIndemnizacion = kind === "ROLLOVER" ? true : (CAUSAL_PAYS_INDEMNIZACION[causal ?? ""] ?? false);
    const indemnizacion = paysIndemnizacion ? indemnizacionPayout(salary, anchor, at) : 0;
    const loanOutstanding = round2(LOAN_OUTSTANDING[emp.id] ?? 0);
    const totalPaid = Math.max(0, round2(aguinaldo + vacationValue + indemnizacion - loanOutstanding));

    if (vacationDaysBalance > 0) {
      vacationEntries.push({
        id: `vac-${randomUUID().slice(0, 8)}`,
        employeeId: emp.id,
        date: at.toISOString(),
        days: vacationDaysBalance,
        kind: "PAGADAS",
        notes: kind === "ROLLOVER" ? "Liquidación y recontratación inmediata" : "Liquidación por baja",
      });
    }
    LOAN_OUTSTANDING[emp.id] = 0;

    const settlement: MockSettlement = {
      id: `settle-${randomUUID().slice(0, 8)}`,
      employeeId: emp.id,
      kind,
      causal,
      date: at.toISOString(),
      aguinaldoPaid: aguinaldo,
      vacationDaysPaid: vacationDaysBalance,
      vacationValuePaid: vacationValue,
      indemnizacionPaid: indemnizacion,
      loanDeduction: loanOutstanding,
      totalPaid,
      notes: typeof body.notes === "string" ? body.notes : null,
    };
    settlements.push(settlement);

    if (kind === "ROLLOVER") {
      emp.lastLiquidationAt = at.toISOString();
    } else {
      emp.isActive = false;
      emp.endDate = at.toISOString();
    }

    return send(res, 201, { ok: true, data: settlement });
  }

  // Asistencia: faltas del mes (las injustificadas descuentan al calcular).
  if (path === "/api/payroll/absences" && method === "GET") {
    const year = Number(url.searchParams.get("year"));
    const month = Number(url.searchParams.get("month"));
    const prefix = `${year}-${String(month).padStart(2, "0")}`;
    const list = absences
      .filter((a) => a.date.startsWith(prefix))
      .map((a) => {
        const emp = employees.find((e) => e.id === a.employeeId);
        const mine = absences.filter((x) => x.employeeId === a.employeeId).map((x) => ({ id: x.id, date: new Date(`${x.date.slice(0, 10)}T00:00:00Z`), kind: x.kind }));
        return {
          ...a,
          deductDays: absenceDeductionDays(mine)[mine.findIndex((x) => x.id === a.id)],
          employee: { id: a.employeeId, fullName: emp?.fullName ?? "—", position: emp?.position ?? "—", branchId: emp?.branchId ?? "", monthlySalary: emp?.monthlySalary ?? "0" },
        };
      })
      .sort((x, y) => y.date.localeCompare(x.date));
    return ok(res, { year, month, absences: list });
  }
  if (path === "/api/payroll/absences" && method === "POST") {
    const body = await readJson(req);
    const employeeId = String(body.employeeId ?? "");
    const date = `${String(body.date)}T00:00:00.000Z`;
    const existing = absences.find((a) => a.employeeId === employeeId && a.date === date);
    // Presente = quitar la marca de ese día (en el mock la tardanza va en la misma lista).
    if (body.kind === "PRESENT") {
      if (existing) absences.splice(absences.indexOf(existing), 1);
      return send(res, 201, { ok: true, data: { employeeId, date, kind: "PRESENT" } });
    }
    if (existing) {
      existing.kind = String(body.kind ?? "UNJUSTIFIED");
      existing.notes = body.notes ? String(body.notes) : null;
      return send(res, 201, { ok: true, data: existing });
    }
    const absence: MockAbsence = { id: `abs-${randomUUID().slice(0, 8)}`, employeeId, date, kind: String(body.kind ?? "UNJUSTIFIED"), notes: body.notes ? String(body.notes) : null };
    absences.push(absence);
    return send(res, 201, { ok: true, data: absence });
  }
  const absMatch = path.match(/^\/api\/payroll\/absences\/([^/]+)$/);
  if (absMatch && method === "DELETE") {
    const idx = absences.findIndex((a) => a.id === absMatch[1]);
    if (idx >= 0) absences.splice(idx, 1);
    return ok(res, { deleted: true });
  }

  // Pago mensual de las facturas del patrón (INSS/INATEC): estado contable.
  if (path === "/api/payroll/contribution-payments" && method === "GET") {
    const year = Number(url.searchParams.get("year"));
    const month = Number(url.searchParams.get("month"));
    return ok(res, { year, month, payments: contributionPayments.filter((p) => p.year === year && p.month === month) });
  }
  if (path === "/api/payroll/contribution-payments" && method === "POST") {
    const body = await readJson(req);
    const year = Number(body.year);
    const month = Number(body.month);
    const kind = String(body.kind);
    const existing = contributionPayments.find((p) => p.year === year && p.month === month && p.kind === kind);
    const paidAt = new Date().toISOString();
    if (existing) {
      existing.amount = String(body.amount);
      existing.paidAt = paidAt;
      return ok(res, existing);
    }
    const payment = { id: `contrib-${randomUUID().slice(0, 8)}`, year, month, kind, amount: String(body.amount), paidAt };
    contributionPayments.push(payment);
    return ok(res, payment);
  }

  if (path === "/api/payroll/rates") {
    if (method === "PATCH") {
      const body = await readJson(req);
      if (body.inssRegime === "INTEGRAL" || body.inssRegime === "IVM_RP") config.inssRegime = body.inssRegime;
      for (const key of ["aguinaldoMode", "vacacionesMode", "indemnizacionMode"] as const) {
        if (body[key] === "ACCRUE_MONTHLY" || body[key] === "ON_PAYMENT") config[key] = body[key];
      }
      if (typeof body.salarioMinimoSectorial === "number" && body.salarioMinimoSectorial >= 0) {
        config.salarioMinimoSectorial = body.salarioMinimoSectorial;
      }
    }
    const rates = currentRates();
    return ok(res, { rates, inss: resolveInssRates(rates.inssRegime, rates.activeEmployeeCount), irTableAnnual: IR_TABLE_ANNUAL });
  }

  // ── Entrada de inventario (lo mínimo para llegar a confirmar) ──
  if (path === "/api/inventory/intake/preview" && method === "POST") {
    const body = (await readJson(req)) as { branchIds: string[]; lines: Array<{ productId: string }> };
    const cells = body.lines.flatMap((line) => body.branchIds.map((branchId) => ({ productId: line.productId, branchId, status: "OK", messages: [], currentEffectiveCost: 100 })));
    return ok(res, { cells, totals: {}, lineMessages: {} });
  }
  if (path === "/api/inventory/multi-branch-intake" && method === "GET") return ok(res, { intakes: [], nextCursor: null });
  if (path === "/api/inventory/multi-branch-intake" && method === "POST") {
    const body = await readJson(req);
    console.log("[mock] entrada con motivo:", body.reason);
    if (!String(body.reason ?? "").trim()) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "Elegí o escribí el motivo de la entrada." } });
    return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "Mock: entrada recibida, no se simula el guardado." } });
  }

  // ── Madera ──
  if (path === "/api/timber/trips" && method === "GET") {
    const search = (url.searchParams.get("search") ?? "").toLowerCase();
    const items = mockTrips.filter((t) => t.status !== "CANCELLED" && (t.tripCode.toLowerCase().includes(search) || (t.body.supplierName ?? "").toLowerCase().includes(search)));
    return ok(res, { items: items.map((t) => mockTripDetail(t)).reverse(), total: items.length, nextTripCode: mockNextTripCode() });
  }
  if (path === "/api/timber/trips" && method === "POST") {
    const body = await readJson(req);
    const trip: MockTrip = { id: `trip-${randomUUID().slice(0, 8)}`, tripCode: `BOR-${randomUUID().slice(0, 8).toUpperCase()}`, status: "DRAFT", destinationBranchId: String(body.destinationBranchId), createdAt: new Date().toISOString(), body: { lines: [] } };
    mockTrips.push(trip);
    return ok(res, { trip: mockTripDetail(trip) });
  }
  // Cuenta con el proveedor (payments.ts): mismo saldo que el real.
  const paymentsMatch = path.match(/^\/api\/timber\/trips\/([^/]+)\/payments(?:\/([^/]+))?$/);
  if (paymentsMatch) {
    const trip = mockTrips.find((t) => t.id === paymentsMatch[1]);
    if (!trip) return send(res, 404, { ok: false, error: { code: "TIMBER_TRIP_NOT_FOUND", message: "No se encontró el viaje." } });
    const list = mockTripPayments.get(trip.id) ?? [];
    mockTripPayments.set(trip.id, list);
    if (method === "POST") {
      const body = await readJson(req);
      if (trip.status === "CANCELLED") return send(res, 409, { ok: false, error: { code: "TRIP_CANCELLED_NO_PAYMENTS", message: "El viaje está cancelado: no se le anotan pagos." } });
      if (!(Number(body.amount) > 0)) return send(res, 400, { ok: false, error: { code: "VALIDATION_ERROR", message: "El monto debe ser mayor que cero." } });
      list.push({ id: `pay-${randomUUID().slice(0, 8)}`, kind: String(body.kind), amount: Number(body.amount), method: body.kind === "RESTA" ? null : (body.method as string | null) ?? null, occurredAt: new Date(String(body.occurredAt ?? Date.now())).toISOString(), notes: (body.notes as string | null) ?? null });
      list.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
    }
    if (method === "DELETE") {
      const index = list.findIndex((p) => p.id === paymentsMatch[2]);
      if (index < 0) return send(res, 404, { ok: false, error: { code: "TIMBER_PAYMENT_NOT_FOUND", message: "Ese movimiento ya no está. Se recargó la cuenta del viaje." } });
      list.splice(index, 1);
    }
    return ok(res, { payments: list, account: timberTripAccount(mockTripDetail(trip).woodTripTotalCost, list) });
  }
  const tripMatch = path.match(/^\/api\/timber\/trips\/([^/]+)(\/injection-preview)?$/);
  const mockTrip = tripMatch ? mockTrips.find((t) => t.id === tripMatch[1]) : undefined;
  if (tripMatch && !mockTrip) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Viaje no encontrado." } });
  if (mockTrip && tripMatch?.[2]) return ok(res, mockTripPreview(mockTrip));
  if (mockTrip && method === "GET") return ok(res, mockTripDetail(mockTrip));
  if (mockTrip && method === "PUT") {
    mockTrip.body = await readJson(req);
    return ok(res, { trip: mockTripDetail(mockTrip) });
  }
  if (mockTrip && method === "PATCH") {
    const body = await readJson(req);
    if (body.action === "cancel") mockTrip.status = "CANCELLED";
    if (body.action === "confirm") {
      // Mismas reglas que confirmTimberTrip, para ver los mensajes en la pantalla.
      const detail = mockTripDetail(mockTrip);
      if (mockTrip.status !== "DRAFT") return send(res, 409, { ok: false, error: { code: "TRIP_ALREADY_CONFIRMED", message: "Este viaje ya se ingresó al inventario." } });
      if (!(detail.woodTripTotalCost > 0)) return send(res, 400, { ok: false, error: { code: "TRIP_REQUIRES_COST", message: "Falta el costo de la madera (precio por pie o total del viaje)." } });
      if (detail.reconciliation.status === "REVIEW" && body.acknowledgeReconciliation !== true) return send(res, 400, { ok: false, error: { code: "RECONCILIATION_REQUIRES_ACK", message: "Los pies no cuadran con la factura del aserradero: marcá que lo revisaste para continuar." } });
      mockTrip.tripCode = mockNextTripCode();
      mockTrip.status = "TRANSFERRED";
      mockTrip.confirmedAt = new Date().toISOString();
    }
    if (body.action === "correct") {
      // Mismas reglas que correctTimberTrip: 24 h y nunca dejar la bodega en negativo.
      const changes = body.changes as MockTripBody;
      if (!mockTripDetail(mockTrip).correctableUntil) return send(res, 409, { ok: false, error: { code: "TRIP_CORRECTION_WINDOW_CLOSED", message: "Ya pasaron las 24 horas desde que se ingresó este viaje: quedó cerrado y no se puede corregir. Si algo quedó mal, hacé un ajuste de inventario." } });
      const piecesOf = (lines: MockTripBody["lines"], wood: (typeof mockWood)[number]) => (lines ?? []).filter((l) => l.thickness === wood.t && l.width === wood.w && l.length === MOCK_FEET_BY_VARAS[wood.varas]).reduce((sum, l) => sum + l.pieces, 0);
      for (const wood of mockWood) {
        const delta = piecesOf(changes?.lines, wood) - piecesOf(mockTrip.body.lines, wood);
        if (wood.stock + delta < 0) return send(res, 409, { ok: false, error: { code: "TRIP_CORRECTION_STOCK_SOLD", message: `No se puede quitar ${-delta} piezas de ${wood.name}: solo quedan ${wood.stock} piezas en bodega (el resto ya se vendió o se movió). Dejá al menos ${-delta - wood.stock} piezas más en esa medida.` } });
      }
      for (const wood of mockWood) wood.stock += piecesOf(changes?.lines, wood) - piecesOf(mockTrip.body.lines, wood);
      mockTrip.body = changes;
    }
    return ok(res, mockTripDetail(mockTrip));
  }
  if (path === "/api/timber" && method === "GET") {
    const tokens = (url.searchParams.get("search") ?? "").toUpperCase().split(/\s+/).filter(Boolean);
    const type = url.searchParams.get("timberType");
    const items = mockWood.filter((w) => (!type || w.subtype === type) && tokens.every((token) => w.name.includes(token) || w.sku.includes(token) || token === `${w.t}X${w.w}X${MOCK_FEET_BY_VARAS[w.varas]}`));
    return ok(res, {
      total: items.length, page: 1, limit: 15, totalPages: 1,
      items: items.map((w) => {
        const length = MOCK_FEET_BY_VARAS[w.varas];
        return { id: `catalog:${w.id}`, catalogProductId: w.id, isCatalogOnly: true, timberType: w.subtype, woodSubtype: w.subtype, thickness: String(w.t), width: String(w.w), length: String(length), varaLength: w.varas, boardFeet: String((w.t * w.w * length) / 12), baseCost: String(w.cost), sellingPrice: String(w.price), stockOnHand: w.stock, effectiveCost: w.cost, effectivePrice: w.price, priceSource: "BRANCH", costSource: "WAC", product: { id: w.id, name: w.name, sku: w.sku, isActive: true, category: { name: "Madera" } } };
      }),
    });
  }
  if (path === "/api/timber/calculate" && method === "POST") {
    const body = (await readJson(req)) as { thickness: number; width: number; length: number };
    const perPiece = calculateTimber({ thickness: body.thickness, width: body.width, length: body.length });
    const family = body.width >= 10 ? "TABLA" : body.thickness === 1 && body.width >= 6 ? "TABLILLA" : body.thickness === 1 ? "REGLA" : "CUARTON";
    return ok(res, { perPiece, catalogName: `${family} ${body.thickness}X${body.width}X${perPiece.varaLength}`, quantity: 1, pricing: DEFAULT_PRICING });
  }
  if (path === "/api/timber/pricing" && method === "GET") {
    const fixed = mockFixedCostPerFoot.get(url.searchParams.get("branchId") ?? "");
    return ok(res, { ...DEFAULT_PRICING, costPerFoot: fixed ?? DEFAULT_PRICING.costPerFoot, classification: DEFAULT_CLASSIFICATION_CONFIG, targetMarginPercent: 0.4, targetMarginRoundingMultiple: 1, reconciliationTolerancePercent: 0.01, warnBelowTargetMargin: true, blockNegativeMargin: true, isBranchOverride: fixed !== undefined });
  }
  if (path === "/api/timber/branch-cost") {
    const body = method === "POST" ? await readJson(req) : {};
    const costPerFoot = method === "POST" ? Number(body.costPerFoot) : Number(url.searchParams.get("costPerFoot")) || null;
    if (method === "POST") {
      mockFixedCostPerFoot.set(String(body.branchId), costPerFoot as number);
      for (const w of mockWood) w.cost = Math.round(((w.t * w.w * MOCK_FEET_BY_VARAS[w.varas]) / 12) * (costPerFoot as number) * 100) / 100;
    }
    const rows = (url.searchParams.get("branchId") || method === "POST" ? mockWood : []).map((w) => {
      const lengthFeet = MOCK_FEET_BY_VARAS[w.varas];
      const boardFeet = (w.t * w.w * lengthFeet) / 12;
      const realPrice = w.price > 2;
      return { productId: w.id, sku: w.sku, name: w.name, thickness: w.t, width: w.w, lengthFeet, boardFeet, stock: w.stock, totalFeet: w.stock * boardFeet, currentCost: w.cost, newCost: costPerFoot ? Math.round(boardFeet * costPerFoot * 100) / 100 : null, price: realPrice ? w.price : null, placeholderPrice: realPrice ? null : w.price };
    });
    const feet = rows.reduce((sum, r) => sum + r.totalFeet, 0);
    const pieces = rows.reduce((sum, r) => sum + r.stock, 0);
    const preview = {
      rows, unreadable: [],
      totals: { pieces, feet, currentValue: rows.reduce((sum, r) => sum + r.stock * (r.currentCost ?? 0), 0), newValue: rows.reduce((sum, r) => sum + r.stock * (r.newCost ?? r.currentCost ?? 0), 0), saleValue: rows.reduce((sum, r) => sum + r.stock * (r.price ?? 0), 0), belowCost: rows.filter((r) => r.price !== null && (r.newCost ?? r.currentCost) !== null && r.price < (r.newCost ?? r.currentCost)!).length, withoutPrice: rows.filter((r) => r.price === null).length },
      byBranch: branches.map((b, i) => ({ branchId: b.id, code: b.code, name: b.name, pieces: i === 0 ? mockWood.reduce((sum, w) => sum + w.stock, 0) : 0, feet: i === 0 ? mockWood.reduce((sum, w) => sum + (w.stock * w.t * w.w * MOCK_FEET_BY_VARAS[w.varas]) / 12, 0) : 0 })),
    };
    return ok(res, method === "POST" ? { applied: rows.length, preview } : preview);
  }

  // ── Centro de decisiones (Brain): sugerencias con la lógica real (suggestions.ts) ──
  if (path.startsWith("/api/master/brain/") || path.startsWith("/api/master/pricing/tray/")) {
    const enrich = (d: MockDecision) => {
      const entry = getDecisionCatalogEntry(d.type, d.category);
      const branch = branches.find((b) => b.id === d.branchId) ?? null;
      const product = mockProducts.find((p) => p.id === d.productId) ?? null;
      const href = entry.href({ branchId: d.branchId, productId: d.productId, evidence: d.evidence, action: d.action });
      return { entry, branch, product, href, suggestion: buildDecisionSuggestion({ proposedActionType: d.type, category: d.category, status: d.status, href, evidence: d.evidence, action: d.action }) };
    };
    const viewStatuses = (s: string | null) => (s === "RESOLVED" ? ["RESOLVED", "EXECUTED"] : s === "SNOOZED" ? ["SNOOZED"] : s === "DISMISSED" ? ["DISMISSED"] : ["OPEN", "APPROVED", "MANUAL_REVIEW", "FAILED"]);
    const visible = mockDecisions.filter((d) => viewStatuses(url.searchParams.get("status")).includes(d.status));
    if (path === "/api/master/brain/health") return ok(res, { lastRun: { status: "OK", finishedAt: new Date(Date.now() - 10 * 60000).toISOString(), detectors: [] }, isRunning: false, nextScheduledAt: new Date(Date.now() + 50 * 60000).toISOString() });
    if (path === "/api/master/brain/summary") {
      const open = mockDecisions.filter((d) => d.status === "OPEN");
      return ok(res, { criticalPending: open.filter((d) => d.severity === "CRITICAL").length, totalPending: open.length, estimatedImpactPending: open.reduce((s, d) => s + d.impact, 0), resolvedLast7Days: { user: mockDecisions.filter((d) => d.status === "RESOLVED").length, auto: 0, execution: mockDecisions.filter((d) => d.status === "EXECUTED").length }, pendingOverSevenDays: 0 });
    }
    if (path === "/api/master/brain/inbox") {
      const types = [...new Set(visible.map((d) => d.type))];
      // Lo aprendido, de muestra: el 1er tipo te sirve, el 2do casi nunca, el resto aprendiendo.
      const mockRecords = [{ acted: 8, notApplicable: 2, measuredGood: 3, measuredBad: 1, ignored: 0 }, { acted: 0, notApplicable: 0, measuredGood: 0, measuredBad: 0, ignored: 9 }];
      const groups = types.map((type, i) => {
        const ds = visible.filter((d) => d.type === type);
        const verdict = verdictFor(mockRecords[i] ?? { acted: 2, notApplicable: 0, measuredGood: 0, measuredBad: 0, ignored: 0 });
        const { entry } = enrich(ds[0]);
        return { type, typeLabel: entry.label, area: entry.area, cta: entry.cta, groupHref: entry.href({ branchId: null, productId: null, evidence: {}, action: {} }), severity: ds[0].severity, count: ds.length, branches: branches.filter((b) => ds.some((d) => d.branchId === b.id)), impactAmount: ds.reduce((s, d) => s + d.impact, 0), oldestDetectedAt: ds[0].createdAt, hasReappeared: false, productIds: ds.map((d) => d.productId).filter(Boolean), help: buildDecisionSuggestion({ proposedActionType: type, category: ds[0].category, status: "CLOSED", href: null, evidence: {}, action: {} }).help, learning: { level: verdict.level, text: verdict.text } };
      });
      const areas = [...new Set(groups.map((g) => g.area))].map((area) => ({ area, count: groups.filter((g) => g.area === area).reduce((s, g) => s + g.count, 0), criticalCount: groups.filter((g) => g.area === area && g.severity === "CRITICAL").reduce((s, g) => s + g.count, 0) }));
      return ok(res, { groups, areas });
    }
    const itemsMatch = path.match(/^\/api\/master\/brain\/inbox\/([^/]+)\/items$/);
    if (itemsMatch) {
      return ok(res, { nextCursor: null, items: visible.filter((d) => d.type === decodeURIComponent(itemsMatch[1])).map((d) => {
        const { entry, branch, product, href, suggestion } = enrich(d);
        return { id: d.id, entityLabel: product ? `${product.sku} · ${product.name}` : d.title, branchLabel: branch ? `${branch.code} · ${branch.name}` : null, description: d.description, metrics: formatEvidence(d.evidence).slice(0, 2).map((e) => ({ label: e.label, value: e.value })), href, detectedAgo: d.createdAt, status: d.status, resolution: entry.resolution, hasReappeared: false, suggestion: suggestion.recommended };
      }) });
    }
    const decisionMatch = path.match(/^\/api\/master\/brain\/decisions\/([^/]+)(?:\/(run|resolve|snooze|dismiss|reopen))?$/);
    const decision = decisionMatch ? mockDecisions.find((d) => d.id === decisionMatch[1]) : undefined;
    if (decisionMatch && !decision) return send(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "Decisión no encontrada." } });
    if (decision && decisionMatch?.[2]) {
      const verb = decisionMatch[2];
      decision.status = verb === "run" ? "EXECUTED" : verb === "resolve" ? "RESOLVED" : verb === "snooze" ? "SNOOZED" : verb === "dismiss" ? "DISMISSED" : "OPEN";
    }
    if (decision) {
      const { entry, branch, product, href, suggestion } = enrich(decision);
      return ok(res, { id: decision.id, title: decision.title, description: decision.description, recommendation: decision.recommendation, severity: decision.severity, status: decision.status, typeLabel: entry.label, area: entry.area, cta: entry.cta, href, resolution: entry.resolution, evidence: formatEvidence(decision.evidence), suggestion, history: [], branch, product: product ? { sku: product.sku, name: product.name } : null, createdAt: decision.createdAt, lastDetectedAt: decision.createdAt });
    }
    if (path === "/api/master/pricing/tray/apply" || path === "/api/master/pricing/tray/keep") {
      const body = await readJson(req) as { items?: Array<{ decisionId: string }>; decisionIds?: string[] };
      const ids = body.items?.map((i) => i.decisionId) ?? body.decisionIds ?? [];
      const failed: Array<{ decisionId: string; reason: string }> = [];
      for (const id of ids) {
        const d = mockDecisions.find((x) => x.id === id);
        if (!d || d.status !== "OPEN") failed.push({ decisionId: id, reason: "ALREADY_PROCESSED" });
        else if (d.evidence.costLooksWrong === true) failed.push({ decisionId: id, reason: "COST_REQUIRES_REVIEW" });
        else d.status = path.endsWith("keep") ? "RESOLVED" : "EXECUTED";
      }
      return ok(res, path.endsWith("keep") ? { kept: ids.filter((id) => !failed.some((f) => f.decisionId === id)), rejected: failed } : { applied: [], failed });
    }
  }

  // Todo lo demás: respuesta vacía inofensiva para que el shell no truene.
  console.log(`[mock] sin handler: ${method} ${path}`);
  return ok(res, null);
});

server.listen(PORT, () => {
  console.log("");
  console.log("  Mock API de Hammer (sin base de datos) escuchando en :" + PORT);
  console.log("  1) En hammer-frontend corré: npm run dev");
  console.log("  2) Abrí en el navegador:  http://localhost:3000/api/dev/login");
  console.log("     (setea la sesión Master de preview y redirige a Finanzas › Planilla)");
  console.log("");
});
