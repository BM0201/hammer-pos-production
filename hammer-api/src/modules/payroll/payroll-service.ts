/**
 * Payroll Service — CRUD for employees + payroll synchronization with expenses
 *
 * BUG FIX: Added input validation for createEmployee (empty strings, invalid dates).
 * BUG FIX: Added salary validation (NaN, negative, zero).
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { calculateMonthlyPayroll, generateSalaryHistory, type ProratedSalaryResult } from "./payroll-calculator";
import { generateDisbursementsForRun } from "./payroll-disbursement-service";
import { firstHalfAbsenceAmount, splitLoanDeductions, splitNetPayBiweekly } from "./biweekly-split";
import { managuaCalendarDate, paydayFor } from "./payday-calendar";
import { computePayrollLineBreakdown, round2, type PayrollRates } from "./payroll-nicaragua";
import { getPayrollRates } from "./payroll-rate-config";
import {
  aguinaldoAccrued,
  aguinaldoPaymentDeadline,
  currentVacationPeriod,
  indemnizacionAccrualRate,
  indemnizacionAccruedTotal,
  monthsOfService,
  vacationDaysAccrued,
  vacationPayout,
} from "./prestaciones-sociales";
import { deductibleAbsenceDaysByEmployee } from "./employee-absences-service";
import { vacationDaysTakenByEmployee } from "./employee-vacation-service";

// ── Employee CRUD ──

export type CreateEmployeeInput = {
  fullName: string;
  position: string;
  branchId: string;
  monthlySalary: number;
  startDate: string; // ISO date
  /** Retener IR salarial a este trabajador (varía por persona; default false). */
  applyIrRetention?: boolean;
  /** Salario cotizable reportado al INSS (null = usar monthlySalary). */
  inssSalary?: number | null;
  /** INSS laboral a mano, C$ por mes: null = % de ley, 0 = no asegurado, >0 = fijo. */
  inssFixedLaboral?: number | null;
  /** Número de cédula de identidad. */
  nationalId?: string | null;
};

export type UpdateEmployeeInput = {
  fullName?: string;
  position?: string;
  branchId?: string;
  monthlySalary?: number;
  startDate?: string;
  endDate?: string | null;
  isActive?: boolean;
  applyIrRetention?: boolean;
  inssSalary?: number | null;
  inssFixedLaboral?: number | null;
  nationalId?: string | null;
};

function inssSalaryDecimal(value: number | null | undefined): Prisma.Decimal | null {
  if (value == null) return null;
  if (!Number.isFinite(value) || value <= 0) throw new Error("INVALID_INPUT: inssSalary debe ser mayor a 0 (o vacío)");
  return new Prisma.Decimal(value);
}

/** INSS fijo: vacío = % de ley; 0 o más = ese monto por mes (0 = no asegurado). */
function inssFixedDecimal(raw: unknown): Prisma.Decimal | null {
  if (raw == null || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error("INVALID_INPUT: el INSS fijo debe ser 0 o más (o vacío)");
  return new Prisma.Decimal(value);
}

type PayrollRunForResponse = Prisma.PayrollRunGetPayload<{
  include: {
    branch: { select: { id: true; code: true; name: true } };
    lines: {
      include: { employee: { select: { id: true; fullName: true; position: true; branchId: true; monthlySalary: true } } };
    };
  };
}>;

type PayrollLineWithEmployee = PayrollRunForResponse["lines"][number];

function firstDayOfMonth(year: number, month: number) {
  return new Date(year, month - 1, 1);
}

function lastMomentOfMonth(year: number, month: number) {
  return new Date(year, month, 0, 23, 59, 59, 999);
}

function assertValidPayrollPeriod(year: number, month: number) {
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
    throw new Error("INVALID_INPUT: Periodo de nomina invalido");
  }
}

function decimal(value: number | string | Prisma.Decimal) {
  return new Prisma.Decimal(value);
}

export async function createEmployee(input: CreateEmployeeInput, actorUserId?: string) {
  // BUG FIX: Validate salary more strictly
  if (!Number.isFinite(input.monthlySalary) || input.monthlySalary <= 0) throw new Error("INVALID_SALARY");

  // BUG FIX: Validate required string fields are not empty after trimming
  if (!input.fullName?.trim()) throw new Error("INVALID_INPUT: fullName is required");
  if (!input.position?.trim()) throw new Error("INVALID_INPUT: position is required");
  if (!input.branchId?.trim()) throw new Error("INVALID_INPUT: branchId is required");
  if (!input.startDate?.trim()) throw new Error("INVALID_INPUT: startDate is required");

  // BUG FIX: Validate startDate is a valid date
  const startDate = new Date(input.startDate);
  if (isNaN(startDate.getTime())) throw new Error("INVALID_INPUT: startDate is not a valid date");

  const employee = await prisma.employee.create({
    data: {
      fullName: input.fullName.trim(),
      position: input.position.trim(),
      branchId: input.branchId,
      monthlySalary: new Prisma.Decimal(input.monthlySalary),
      startDate,
      applyIrRetention: Boolean(input.applyIrRetention),
      inssSalary: inssSalaryDecimal(input.inssSalary),
      inssFixedLaboral: inssFixedDecimal(input.inssFixedLaboral),
      nationalId: input.nationalId?.trim() || null,
    },
    include: { branch: true },
  });

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: input.branchId,
    module: "payroll",
    action: "employee.created",
    entityType: "Employee",
    entityId: employee.id,
    metadataJson: { fullName: input.fullName, position: input.position, salary: input.monthlySalary },
  });

  return employee;
}

export async function updateEmployee(id: string, input: UpdateEmployeeInput, actorUserId?: string) {
  if (input.monthlySalary !== undefined && (!Number.isFinite(input.monthlySalary) || input.monthlySalary <= 0)) {
    throw new Error("INVALID_SALARY");
  }

  const data: Record<string, unknown> = {};
  if (input.fullName !== undefined) data.fullName = input.fullName.trim();
  if (input.position !== undefined) data.position = input.position.trim();
  if (input.branchId !== undefined) data.branchId = input.branchId;
  if (input.monthlySalary !== undefined) data.monthlySalary = new Prisma.Decimal(input.monthlySalary);
  if (input.startDate !== undefined) {
    const d = new Date(input.startDate);
    // BUG FIX: Validate date
    if (isNaN(d.getTime())) throw new Error("INVALID_INPUT: startDate is not a valid date");
    data.startDate = d;
  }
  if (input.endDate !== undefined) {
    if (input.endDate) {
      const d = new Date(input.endDate);
      // BUG FIX: Validate endDate
      if (isNaN(d.getTime())) throw new Error("INVALID_INPUT: endDate is not a valid date");
      data.endDate = d;
    } else {
      data.endDate = null;
    }
  }
  if (input.isActive !== undefined) data.isActive = input.isActive;
  if (input.applyIrRetention !== undefined) data.applyIrRetention = Boolean(input.applyIrRetention);
  if (input.inssSalary !== undefined) {
    // El form manda string ("6519.58" o "" para limpiar): coerción defensiva.
    const raw = input.inssSalary as unknown;
    data.inssSalary = inssSalaryDecimal(raw === null || raw === "" ? null : Number(raw));
  }
  if (input.inssFixedLaboral !== undefined) data.inssFixedLaboral = inssFixedDecimal(input.inssFixedLaboral);
  if (input.nationalId !== undefined) data.nationalId = input.nationalId?.trim() || null;

  const employee = await prisma.employee.update({ where: { id }, data, include: { branch: true } });

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: employee.branchId,
    module: "payroll",
    action: "employee.updated",
    entityType: "Employee",
    entityId: employee.id,
    metadataJson: input,
  });

  if (input.endDate) await readjustAfterTermination(employee.id, actorUserId);
  return employee;
}

export async function deactivateEmployee(id: string, actorUserId?: string) {
  const employee = await prisma.employee.update({
    where: { id },
    data: { isActive: false, endDate: new Date() },
    include: { branch: true },
  });

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: employee.branchId,
    module: "payroll",
    action: "employee.deactivated",
    entityType: "Employee",
    entityId: employee.id,
    metadataJson: { endDate: employee.endDate },
  });

  await readjustAfterTermination(employee.id, actorUserId);
  return employee;
}

export async function listEmployees(filters?: { branchId?: string; isActive?: boolean; position?: string }) {
  const where: Record<string, unknown> = {};
  if (filters?.branchId) where.branchId = filters.branchId;
  if (filters?.isActive !== undefined) where.isActive = filters.isActive;
  if (filters?.position) where.position = filters.position;

  const now = new Date();
  const monthStart = new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
  const yearStart = new Date(Date.UTC(now.getFullYear(), 0, 1));

  const employeesRaw = await prisma.employee.findMany({
    where,
    include: { branch: { select: { id: true, code: true, name: true } } },
    orderBy: [{ isActive: "desc" }, { fullName: "asc" }],
  });
  const employeeIds = employeesRaw.map((e) => e.id);

  const [rates, monthAbsences, yearAbsences, activeLoans, vacationTakenMap] = await Promise.all([
    getPayrollRates(),
    // Faltas del MES por empleado (injustificadas y justificadas por separado).
    prisma.employeeAbsence.groupBy({
      by: ["employeeId", "kind"],
      where: { date: { gte: monthStart } },
      _count: { _all: true },
    }),
    // Faltas injustificadas del AÑO (historial disciplinario).
    prisma.employeeAbsence.groupBy({
      by: ["employeeId"],
      where: { kind: "UNJUSTIFIED", date: { gte: yearStart } },
      _count: { _all: true },
    }),
    // Saldo de préstamos ACTIVOS: en una liquidación se descuenta del total.
    prisma.employeeLoan.groupBy({
      by: ["employeeId"],
      where: { status: "ACTIVE", outstandingBalance: { gt: 0 } },
      _sum: { outstandingBalance: true },
    }),
    // Días de vacación ya consumidos (ledger — reemplaza el contador suelto).
    vacationDaysTakenByEmployee(employeeIds),
  ]);
  const employees = employeesRaw;

  const monthAbsenceMap = new Map<string, { unjustified: number; justified: number }>();
  for (const g of monthAbsences) {
    const entry = monthAbsenceMap.get(g.employeeId) ?? { unjustified: 0, justified: 0 };
    if (g.kind === "UNJUSTIFIED") entry.unjustified += g._count._all;
    else entry.justified += g._count._all;
    monthAbsenceMap.set(g.employeeId, entry);
  }
  const yearAbsenceMap = new Map(yearAbsences.map((g) => [g.employeeId, g._count._all]));
  const loanOutstandingMap = new Map(activeLoans.map((g) => [g.employeeId, Number(g._sum.outstandingBalance ?? 0)]));

  // Estimación de mes completo por empleado ACTIVO (sin préstamos ni prorrateo):
  // permite que la tabla de Finanzas muestre neto y costo empresa sin correr
  // una nómina. `provisions` viene separado para poder mostrar el costo con o
  // sin provisiones en el cliente.
  const at = new Date();
  return employees.map((emp) => {
    if (!emp.isActive) return { ...emp, payrollEstimate: null, payrollRates: rates };
    const salary = Number(emp.monthlySalary);
    // Ancla de antigüedad: si ya se liquidó-y-recontrató, el reloj de
    // indemnización/vacaciones/aguinaldo se resetea desde ahí (evita la "bola
    // de nieve") — startDate real solo se usa mientras nunca se ha liquidado.
    const anchor = emp.lastLiquidationAt ?? emp.startDate;
    const months = monthsOfService(anchor, at);
    const indemnizacionRate = indemnizacionAccrualRate(months);
    // Modos forzados a ACCRUE_MONTHLY: `provisions` viaja siempre calculado y
    // el control del cliente decide si sumarlo (los modos de la config marcan
    // el default del panel).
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
    // Prestaciones ACUMULADAS a la fecha (pasivo por empleado, para drawer/CSV).
    // Acumulado por PERÍODO DE ANIVERSARIO LABORAL (no un histórico sin
    // cortes): el total es el mismo, pero auditable año por año.
    const daysAccrued = vacationDaysAccrued(anchor, at);
    const daysTaken = vacationTakenMap.get(emp.id) ?? 0;
    const vacationDaysBalance = round2(daysAccrued - daysTaken);
    const period = currentVacationPeriod(anchor, at);
    return {
      ...emp,
      payrollEstimate: {
        inssLaboral: b.inssLaboral,
        ir: b.ir,
        netPay: b.netPay,
        inssPatronal: b.inssPatronal,
        inatec: b.inatec,
        provisions: b.provisions,
        aguinaldoAccrual: b.aguinaldoAccrual,
        vacacionesAccrual: b.vacacionesAccrual,
        indemnizacionAccrual: b.indemnizacionAccrual,
        employerCost: b.employerCost,
        // Salario por día (÷30): referencia de faltas — "una falta injustificada = −C$X".
        dailyRate: b.dailyRate,
        monthsOfService: round2(months),
        aguinaldoAccrued: aguinaldoAccrued(salary, anchor, at),
        aguinaldoDeadline: aguinaldoPaymentDeadline(at).toISOString().slice(0, 10),
        vacationDaysAccrued: daysAccrued,
        vacationDaysTaken: daysTaken,
        vacationDaysBalance,
        vacationBalanceValue: vacationPayout(Math.max(0, vacationDaysBalance), salary),
        // Período de aniversario laboral EN CURSO (auditable año por año).
        vacationPeriodIndex: period?.index ?? null,
        vacationPeriodAccrued: period?.accruedDays ?? 0,
        vacationPeriodStart: period?.start.toISOString().slice(0, 10) ?? null,
        vacationPeriodEnd: period?.end.toISOString().slice(0, 10) ?? null,
        indemnizacionAccrued: indemnizacionAccruedTotal(salary, anchor, at),
        indemnizacionRateActual: indemnizacionRate,
        // Warning (no bloqueo): salario por debajo del mínimo sectorial configurado.
        belowMinimumWage: rates.salarioMinimoSectorial > 0 && salary < rates.salarioMinimoSectorial,
        // Perfil del trabajador: faltas y préstamos (para la liquidación).
        absencesMonthUnjustified: monthAbsenceMap.get(emp.id)?.unjustified ?? 0,
        absencesMonthJustified: monthAbsenceMap.get(emp.id)?.justified ?? 0,
        absencesYearUnjustified: yearAbsenceMap.get(emp.id) ?? 0,
        loanOutstanding: round2(loanOutstandingMap.get(emp.id) ?? 0),
      },
      payrollRates: rates,
    };
  });
}

export async function getEmployee(id: string) {
  return prisma.employee.findUnique({
    where: { id },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      salaryHistory: { orderBy: { month: "desc" }, take: 12 },
    },
  });
}

// ── Salary History ──

export async function getSalaryHistory(filters?: {
  employeeId?: string;
  startMonth?: string;
  endMonth?: string;
}) {
  const where: Record<string, unknown> = {};
  if (filters?.employeeId) where.employeeId = filters.employeeId;
  if (filters?.startMonth || filters?.endMonth) {
    const monthFilter: Record<string, Date> = {};
    if (filters?.startMonth) {
      const d = new Date(filters.startMonth);
      if (!isNaN(d.getTime())) monthFilter.gte = d;
    }
    if (filters?.endMonth) {
      const d = new Date(filters.endMonth);
      if (!isNaN(d.getTime())) monthFilter.lte = d;
    }
    if (Object.keys(monthFilter).length > 0) where.month = monthFilter;
  }

  return prisma.employeeSalaryHistory.findMany({
    where,
    include: { employee: { select: { fullName: true, position: true, branchId: true } } },
    orderBy: { month: "desc" },
  });
}

export async function listPayrollRuns(filters?: {
  year?: number;
  month?: number;
  branchId?: string;
  status?: string;
}) {
  return prisma.payrollRun.findMany({
    where: {
      ...(filters?.year ? { year: filters.year } : {}),
      ...(filters?.month ? { month: filters.month } : {}),
      ...(filters?.branchId ? { branchId: filters.branchId } : {}),
      ...(filters?.status ? { status: filters.status } : {}),
    },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      lines: {
        include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: [{ year: "desc" }, { month: "desc" }, { createdAt: "desc" }],
    take: 200,
  });
}

/**
 * Elimina una corrida de nómina en estado DRAFT (borrador).
 * - Solo se permite si NO ha sido posteada (POSTED): una nómina posteada ya afectó
 *   gastos, deducciones de préstamos y caja, por lo que no puede borrarse aquí.
 * - Guard extra: si alguna línea ya tiene un desembolso PAGADO, se bloquea.
 * - Borra en cascada las líneas y los desembolsos PENDIENTES antes de eliminar la corrida.
 * Esto evita que un borrador subido por error quede registrado y se pague por duplicado.
 */
export async function deletePayrollRun(id: string, actorUserId?: string) {
  const existing = await prisma.payrollRun.findUnique({
    where: { id },
    include: { branch: { select: { id: true, code: true, name: true } } },
  });
  if (!existing) throw new Error("PAYROLL_RUN_NOT_FOUND");
  if (existing.status === "POSTED") {
    throw new Error("INVALID_INPUT: No se puede eliminar una nómina ya posteada. Solo se pueden eliminar borradores.");
  }
  if (existing.status !== "DRAFT") {
    throw new Error("INVALID_INPUT: Solo se puede eliminar una nómina en borrador.");
  }

  // Guard defensivo: ningún desembolso de esta corrida debe estar PAGADO.
  const paidCount = await prisma.payrollDisbursement.count({
    where: { payrollRunId: id, status: "PAID" },
  });
  if (paidCount > 0) {
    throw new Error("INVALID_INPUT: Esta nómina tiene pagos registrados y no puede eliminarse.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.payrollDisbursement.deleteMany({ where: { payrollRunId: id } });
    await tx.payrollLine.deleteMany({ where: { payrollRunId: id } });
    await tx.payrollRun.delete({ where: { id } });
  });

  return { deleted: true, id, year: existing.year, month: existing.month, branchId: existing.branchId };
}

async function findPayrollRunForPeriod(year: number, month: number, branchId?: string | null) {
  if (branchId) {
    return prisma.payrollRun.findUnique({
      where: { branchId_year_month: { branchId, year, month } },
      include: {
        branch: { select: { id: true, code: true, name: true } },
        lines: {
          include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });
  }

  return prisma.payrollRun.findFirst({
    where: { branchId: null, year, month },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      lines: {
        include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
}

/**
 * Préstamos del mes y cuánto de eso va en la 1ª quincena (adelantos completos en
 * el siguiente pago; préstamo quincenal, una cuota cada quincena). Ver biweekly-split.ts.
 */
async function calculateLoanDeduction(employeeId: string, grossSalary: number, year: number, month: number) {
  const loans = await prisma.employeeLoan.findMany({
    where: { employeeId, status: "ACTIVE", outstandingBalance: { gt: 0 } },
    orderBy: { issuedAt: "asc" },
  });
  return splitLoanDeductions(
    loans.map((l) => ({
      outstandingBalance: Number(l.outstandingBalance),
      installmentAmount: l.installmentAmount != null ? Number(l.installmentAmount) : null,
      installmentFrequency: l.installmentFrequency,
      issuedAt: l.issuedAt,
    })),
    grossSalary,
    paydayFor(year, month, 1).date,
  );
}

function serializePayrollLine(line: PayrollLineWithEmployee, prorated?: ProratedSalaryResult) {
  return {
    employeeId: line.employeeId,
    fullName: line.employee.fullName,
    position: line.employee.position,
    branchId: line.employee.branchId,
    monthlySalary: prorated?.monthlySalary ?? Number(line.employee.monthlySalary),
    daysWorked: prorated?.daysWorked ?? 0,
    totalDays: prorated?.totalDays ?? 0,
    proratedSalary: Number(line.grossSalary),
    isFullMonth: prorated?.isFullMonth ?? false,
    grossSalary: Number(line.grossSalary),
    // Desglose Nicaragua persistido por línea (0 en corridas históricas
    // anteriores a la migración payroll_nicaragua_rates).
    inssLaboral: Number(line.inssLaboral),
    ir: Number(line.ir),
    inssPatronal: Number(line.inssPatronal),
    inatec: Number(line.inatec),
    provisions: Number(line.provisions),
    aguinaldoAccrual: Number(line.aguinaldoAccrual),
    vacacionesAccrual: Number(line.vacacionesAccrual),
    indemnizacionAccrual: Number(line.indemnizacionAccrual),
    absenceDays: Number(line.absenceDays),
    absenceDeduction: Number(line.absenceDeduction),
    loanDeductions: Number(line.loanDeductions),
    firstHalfDeductions: Number(line.firstHalfDeductions),
    firstHalfAbsence: Number(line.firstHalfAbsence),
    otherDeductions: Number(line.otherDeductions),
    netPay: Number(line.netPay),
    employerCost: Number(line.employerCost),
  };
}

export function serializePayrollRunResult(
  payrollRun: PayrollRunForResponse,
  proratedEmployees: ProratedSalaryResult[] = [],
  ratesUsed?: PayrollRates,
) {
  const proratedByEmployee = new Map(proratedEmployees.map((emp) => [emp.employeeId, emp]));
  return {
    payrollRunId: payrollRun.id,
    payrollRunStatus: payrollRun.status,
    year: payrollRun.year,
    month: payrollRun.month,
    totalPayroll: Number(payrollRun.totalGross),
    totalGross: Number(payrollRun.totalGross),
    totalDeductions: Number(payrollRun.totalDeductions),
    totalNet: Number(payrollRun.totalNet),
    totalEmployerCost: Number(payrollRun.totalEmployerCost),
    employeeCount: payrollRun.lines.length,
    ...(ratesUsed ? { rates: ratesUsed } : {}),
    employees: payrollRun.lines.map((line) => serializePayrollLine(line, proratedByEmployee.get(line.employeeId))),
  };
}

export type CalculatePayrollOptions = {
  /**
   * Selección "esto sí, esto no": si viene, SOLO estos empleados entran a la
   * corrida (los demás activos quedan fuera de este período).
   */
  includeEmployeeIds?: string[];
  /** Empleados a los que NO se les aplica deducción de préstamo en esta corrida. */
  skipLoanEmployeeIds?: string[];
  /** Interno: deducción de préstamo ya aplicada (línea posteada que se reajusta); no se vuelve a calcular. */
  fixedLoanDeductions?: Map<string, { total: number; firstHalf: number }>;
};

/**
 * Empleados que YA están en una corrida POSTED de ese mes (otra que no sea
 * `exceptRunId`). Una planilla posteada ya pagó o va a pagar a esa gente: una
 * corrida de "todas las sucursales" encima de una por sucursal los pagaba
 * dos veces (noviembre 2026: 1ª quincena de 3 empleados repetida).
 */
async function employeesInPostedRunsFor(year: number, month: number, exceptRunId?: string) {
  const lines = await prisma.payrollLine.findMany({
    where: { payrollRun: { year, month, status: "POSTED", ...(exceptRunId ? { id: { not: exceptRunId } } : {}) } },
    select: { employeeId: true, employee: { select: { fullName: true } } },
  });
  return new Map(lines.map((l) => [l.employeeId, l.employee.fullName]));
}

/** Nombres de los empleados de `employeeIds` que ya están en una planilla posteada (pura, para el guard de postear). */
export function doublePostedEmployeeNames(employeeIds: string[], postedById: Map<string, string>): string[] {
  return [...new Set(employeeIds)].filter((id) => postedById.has(id)).map((id) => postedById.get(id)!);
}

export type ComputedPayrollLine = ReturnType<typeof computePayrollLineBreakdown> & {
  employeeId: string;
  /** Préstamos/adelantos que se descuentan en la 1ª quincena (parte de loanDeductions). */
  firstHalfDeductions: number;
  /** Faltas de los días 1–15 (parte de absenceDeduction): salen del pago del 15. */
  firstHalfAbsence: number;
  firstHalf: number;
  secondHalf: number;
};

/** Montos de una línea calculada, listos para guardar en PayrollLine. */
function payrollLineAmounts(line: ComputedPayrollLine) {
  return {
    grossSalary: decimal(line.grossSalary),
    inssLaboral: decimal(line.inssLaboral),
    ir: decimal(line.ir),
    inssPatronal: decimal(line.inssPatronal),
    inatec: decimal(line.inatec),
    provisions: decimal(line.provisions),
    aguinaldoAccrual: decimal(line.aguinaldoAccrual),
    vacacionesAccrual: decimal(line.vacacionesAccrual),
    indemnizacionAccrual: decimal(line.indemnizacionAccrual),
    absenceDays: decimal(line.absenceDays),
    absenceDeduction: decimal(line.absenceDeduction),
    loanDeductions: decimal(line.loanDeductions),
    firstHalfDeductions: decimal(line.firstHalfDeductions),
    firstHalfAbsence: decimal(line.firstHalfAbsence),
    otherDeductions: decimal(line.otherDeductions),
    netPay: decimal(line.netPay),
    employerCost: decimal(line.employerCost),
  };
}

/**
 * Cuánto va en cada quincena PENDIENTE cuando se reajusta una línea ya
 * posteada: si no se ha pagado nada, el reparto normal (1ª medio salario, 2ª el
 * resto); si ya se pagó la 1ª, la 2ª es neto − lo pagado (nunca negativa) y lo
 * pagado de más queda en `overpaid`. Pura.
 */
export function pendingHalvesAfterAdjust(
  next: { netPay: number; firstHalf: number; secondHalf: number },
  paidAmount: number,
  pendingPeriods: ("FIRST_HALF" | "SECOND_HALF")[],
) {
  const amounts = new Map<"FIRST_HALF" | "SECOND_HALF", number>();
  if (pendingPeriods.length === 2) {
    amounts.set("FIRST_HALF", next.firstHalf);
    amounts.set("SECOND_HALF", next.secondHalf);
  } else if (pendingPeriods.length === 1) {
    amounts.set(pendingPeriods[0], round2(Math.max(0, next.netPay - paidAmount)));
  }
  return { amounts, overpaid: round2(Math.max(0, paidAmount - next.netPay)) };
}

/**
 * Calcula las líneas de la planilla SIN escribir nada (solo lecturas). La usan
 * el cálculo que guarda (calculatePayrollRun) y la planilla sugerida del
 * Centro de operaciones, así ambos dan exactamente los mismos números.
 */
async function computePayrollLines(
  year: number,
  month: number,
  branchId: string | undefined,
  options: CalculatePayrollOptions | undefined,
  exceptRunId?: string,
) {
  const [result, rates, postedById] = await Promise.all([
    calculateMonthlyPayroll(year, month, branchId),
    // Se pasa el período de ESTA corrida (no el mes actual): una planilla de
    // marzo recalculada en mayo usa las tasas legales vigentes en marzo.
    getPayrollRates({ year, month }),
    employeesInPostedRunsFor(year, month, exceptRunId),
  ]);

  // Antigüedad por empleado: define la tasa de provisión de indemnización
  // (tramos del Art. 45 CT) al corte del período que se calcula.
  const employeeFlagsById = new Map(
    (
      await prisma.employee.findMany({
        where: { id: { in: result.employees.map((emp) => emp.employeeId) } },
        select: { id: true, startDate: true, lastLiquidationAt: true, applyIrRetention: true, inssSalary: true, inssFixedLaboral: true },
      })
    ).map((emp) => [emp.id, emp]),
  );
  const periodEnd = lastMomentOfMonth(year, month);
  const includeIds = options?.includeEmployeeIds?.length ? new Set(options.includeEmployeeIds) : null;
  const skipLoanIds = new Set(options?.skipLoanEmployeeIds ?? []);
  // Asistencia: días de pago que descuentan las faltas del mes (absence-pay.ts).
  const absenceDaysById = await deductibleAbsenceDaysByEmployee(
    result.employees.map((emp) => emp.employeeId),
    year,
    month,
  );
  // Las faltas del 1 al 15 salen del pago del 15; las demás, del de fin de mes.
  const firstHalfAbsenceDaysById = await deductibleAbsenceDaysByEmployee(
    result.employees.map((emp) => emp.employeeId),
    year,
    month,
    15,
  );

  const lines: ComputedPayrollLine[] = [];
  const skippedAlreadyPosted: { employeeId: string; fullName: string }[] = [];
  for (const emp of result.employees) {
    if (emp.daysWorked === 0) continue;
    // Selección unitaria del cálculo: empleados fuera de la lista no entran.
    if (includeIds && !includeIds.has(emp.employeeId)) continue;
    // Ya cobra en otra planilla posteada de este mes: no se le vuelve a calcular.
    if (postedById.has(emp.employeeId)) {
      skippedAlreadyPosted.push({ employeeId: emp.employeeId, fullName: postedById.get(emp.employeeId)! });
      continue;
    }
    const grossSalary = Math.max(0, emp.proratedSalary);
    const fixedLoan = options?.fixedLoanDeductions?.get(emp.employeeId);
    const loan =
      fixedLoan ??
      (skipLoanIds.has(emp.employeeId) ? { total: 0, firstHalf: 0 } : await calculateLoanDeduction(emp.employeeId, grossSalary, year, month));
    const loanDeductions = loan.total;
    const empFlags = employeeFlagsById.get(emp.employeeId);
    // Cálculo Nicaragua (payroll-nicaragua.ts): INSS laboral + IR solo si al
    // trabajador se le retiene (applyIrRetention), cargas patronales y provisiones.
    const line = computePayrollLineBreakdown({
      monthlySalary: emp.monthlySalary,
      grossSalary,
      daysWorked: emp.daysWorked,
      totalDays: emp.totalDays,
      loanDeductions,
      otherDeductions: 0,
      rates,
      indemnizacionRate: empFlags
        ? indemnizacionAccrualRate(monthsOfService(empFlags.lastLiquidationAt ?? empFlags.startDate, periodEnd))
        : undefined,
      applyIrRetention: empFlags?.applyIrRetention ?? false,
      inssMonthlySalary: empFlags?.inssSalary != null ? Number(empFlags.inssSalary) : undefined,
      inssFixedLaboral: empFlags?.inssFixedLaboral != null ? Number(empFlags.inssFixedLaboral) : null,
      absenceDays: absenceDaysById.get(emp.employeeId) ?? 0,
    });
    const firstHalfAbsence = firstHalfAbsenceAmount(line.absenceDeduction, line.absenceDays, firstHalfAbsenceDaysById.get(emp.employeeId) ?? 0);
    lines.push({
      ...line,
      employeeId: emp.employeeId,
      firstHalfDeductions: loan.firstHalf,
      firstHalfAbsence,
      ...splitNetPayBiweekly(line.grossSalary, line.netPay, loan.firstHalf + firstHalfAbsence),
    });
  }

  return { lines, employees: result.employees, rates, skippedAlreadyPosted };
}

export async function calculatePayrollRun(
  year: number,
  month: number,
  branchId?: string,
  actorUserId?: string,
  options?: CalculatePayrollOptions,
) {
  assertValidPayrollPeriod(year, month);

  const existing = await findPayrollRunForPeriod(year, month, branchId ?? null);
  if (existing?.status === "POSTED") {
    // Ya posteada (y quizá con quincenas pagadas): no se recalcula, se devuelve tal cual quedó.
    return {
      payrollRun: existing,
      employees: [] as ProratedSalaryResult[],
      rates: undefined,
      alreadyPosted: true,
      skippedAlreadyPosted: [] as { employeeId: string; fullName: string }[],
    };
  }

  const { lines, employees, rates, skippedAlreadyPosted } = await computePayrollLines(year, month, branchId, options, existing?.id);
  const run = existing
    ? await prisma.payrollRun.update({
        where: { id: existing.id },
        data: {
          status: "DRAFT",
          totalGross: decimal(0),
          totalDeductions: decimal(0),
          totalNet: decimal(0),
          totalEmployerCost: decimal(0),
        },
      })
    : await prisma.payrollRun.create({
        data: {
          branchId: branchId || null,
          year,
          month,
          status: "DRAFT",
          totalGross: decimal(0),
          totalDeductions: decimal(0),
          totalNet: decimal(0),
          totalEmployerCost: decimal(0),
        },
      });

  await prisma.payrollLine.deleteMany({ where: { payrollRunId: run.id } });

  let totalGross = 0;
  let totalDeductions = 0;
  let totalNet = 0;
  let totalEmployerCost = 0;

  for (const line of lines) {
    await prisma.payrollLine.create({
      data: { payrollRunId: run.id, employeeId: line.employeeId, ...payrollLineAmounts(line) },
    });

    totalGross += line.grossSalary;
    // totalDeductions ahora incluye INSS laboral + IR además de préstamos/otras.
    totalDeductions += line.totalDeductions;
    totalNet += line.netPay;
    totalEmployerCost += line.employerCost;
  }

  await prisma.payrollRun.update({
    where: { id: run.id },
    data: {
      totalGross: decimal(totalGross),
      totalDeductions: decimal(totalDeductions),
      totalNet: decimal(totalNet),
      totalEmployerCost: decimal(totalEmployerCost),
    },
  });

  await generateSalaryHistory(year, month, branchId);
  await generateDisbursementsForRun(run.id);

  const payrollRun = await prisma.payrollRun.findUniqueOrThrow({
    where: { id: run.id },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      lines: {
        include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  await logAuditEvent({
    actorUserId,
    branchId,
    module: "payroll",
    action: "payroll_run.calculated",
    entityType: "PayrollRun",
    entityId: payrollRun.id,
    metadataJson: {
      year,
      month,
      totalGross,
      totalDeductions,
      totalNet,
      totalEmployerCost,
      ...(options?.includeEmployeeIds?.length ? { includeEmployeeIds: options.includeEmployeeIds } : {}),
      ...(options?.skipLoanEmployeeIds?.length ? { skipLoanEmployeeIds: options.skipLoanEmployeeIds } : {}),
    },
  });

  return { payrollRun, employees, rates, alreadyPosted: false, skippedAlreadyPosted };
}

/**
 * Un abono MANUAL a un préstamo debe reflejarse en lo que RESTA del mes:
 * recalcula la deducción de préstamos de las líneas del empleado en corridas
 * DRAFT (con el saldo ya reducido por el abono) y regenera sus desembolsos
 * PENDING con el nuevo neto. Las corridas POSTED no se tocan (ya afectaron
 * deducciones reales). Devuelve cuántas líneas se actualizaron.
 */
export async function refreshDraftLoanDeductionsForEmployee(employeeId: string): Promise<number> {
  const lines = await prisma.payrollLine.findMany({
    where: { employeeId, payrollRun: { status: "DRAFT" } },
    include: { payrollRun: { select: { id: true, year: true, month: true } } },
  });

  let updated = 0;
  for (const line of lines) {
    const grossSalary = Number(line.grossSalary);
    const next = await calculateLoanDeduction(employeeId, grossSalary, line.payrollRun.year, line.payrollRun.month);
    const newLoan = next.total;
    const oldLoan = Number(line.loanDeductions);
    if (Math.abs(newLoan - oldLoan) < 0.005 && Math.abs(next.firstHalf - Number(line.firstHalfDeductions)) < 0.005) continue;

    const fixedDeductions = Number(line.inssLaboral) + Number(line.ir) + Number(line.otherDeductions);
    const oldNet = Number(line.netPay);
    const newNet = Math.round(Math.max(0, grossSalary - fixedDeductions - newLoan) * 100) / 100;

    await prisma.$transaction(async (tx) => {
      await tx.payrollLine.update({
        where: { id: line.id },
        data: { loanDeductions: decimal(newLoan), firstHalfDeductions: decimal(next.firstHalf), netPay: decimal(newNet) },
      });
      await tx.payrollRun.update({
        where: { id: line.payrollRun.id },
        data: {
          totalDeductions: { increment: decimal(newLoan - oldLoan) },
          totalNet: { increment: decimal(newNet - oldNet) },
        },
      });
      // Regenera las mitades PENDING con el nuevo neto (en DRAFT no hay pagados).
      await generateDisbursementsForRun(line.payrollRun.id, tx);
    });
    updated++;
  }
  return updated;
}

/**
 * Préstamo o adelanto recién dado: los borradores del mes lo toman al recalcular
 * su deducción. Si el ADELANTO llega cuando la planilla del mes ya está
 * posteada, se descuenta completo de la quincena que aún no se paga (la 1ª si
 * se dio antes del 15, si no la 2ª) — si no, se escapaba hasta el mes siguiente.
 * Lo que no quepa en esa quincena sigue como saldo para el próximo pago.
 */
export async function applyNewLoanToPayroll(loanId: string, actorUserId?: string) {
  const loan = await prisma.employeeLoan.findUnique({ where: { id: loanId } });
  if (!loan) return { refreshedDraftLines: 0, deductedFromPosted: 0 };
  const refreshedDraftLines = await refreshDraftLoanDeductionsForEmployee(loan.employeeId);
  if (loan.installmentFrequency !== "ADVANCE" || loan.status !== "ACTIVE") return { refreshedDraftLines, deductedFromPosted: 0 };

  const { year, month } = managuaCalendarDate(loan.issuedAt);
  const line = await prisma.payrollLine.findFirst({
    where: { employeeId: loan.employeeId, payrollRun: { year, month, status: "POSTED" } },
    include: { disbursements: true },
  });
  if (!line) return { refreshedDraftLines, deductedFromPosted: 0 };
  const pending = line.disbursements.filter((d) => d.status === "PENDING");
  const beforeFirstPay = loan.issuedAt.getTime() < paydayFor(year, month, 1).date.getTime();
  const target =
    (beforeFirstPay ? pending.find((d) => d.period === "FIRST_HALF") : undefined) ?? pending.find((d) => d.period === "SECOND_HALF");
  const amount = target ? round2(Math.min(Number(loan.outstandingBalance), Number(target.amount))) : 0;
  if (!target || amount <= 0) return { refreshedDraftLines, deductedFromPosted: 0 };

  await prisma.$transaction(async (tx) => {
    const moved = await tx.payrollDisbursement.updateMany({
      where: { id: target.id, status: "PENDING" },
      data: { amount: { decrement: decimal(amount) } },
    });
    if (moved.count === 0) throw new Error("CONFLICT: esa quincena se acaba de pagar; el adelanto queda para el próximo pago.");
    await tx.payrollLine.update({
      where: { id: line.id },
      data: {
        loanDeductions: { increment: decimal(amount) },
        netPay: { decrement: decimal(amount) },
        ...(target.period === "FIRST_HALF" ? { firstHalfDeductions: { increment: decimal(amount) } } : {}),
      },
    });
    await tx.payrollRun.update({
      where: { id: line.payrollRunId },
      data: { totalDeductions: { increment: decimal(amount) }, totalNet: { decrement: decimal(amount) } },
    });
    await tx.employeeLoanInstallment.create({
      data: {
        loanId: loan.id,
        payrollRunId: line.payrollRunId,
        payrollLineId: line.id,
        dueYear: year,
        dueMonth: month,
        amount: decimal(amount),
        status: "DEDUCTED",
        deductedAt: new Date(),
      },
    });
    const nextBalance = round2(Number(loan.outstandingBalance) - amount);
    await tx.employeeLoan.update({
      where: { id: loan.id },
      data: { outstandingBalance: decimal(nextBalance), status: nextBalance <= 0 ? "PAID" : "ACTIVE" },
    });
  });

  await logAuditEvent({
    actorUserId,
    module: "payroll",
    action: "employee_loan.advance_deducted_from_posted",
    entityType: "EmployeeLoan",
    entityId: loan.id,
    metadataJson: { payrollLineId: line.id, period: target.period, amount },
  });
  return { refreshedDraftLines, deductedFromPosted: amount };
}

/**
 * ÚNICO gasto operativo de planilla: el COSTO LABORAL mensual por empleado
 * (employerCost = salario + INSS patronal + INATEC + prestaciones) — "lo que
 * cuesta tener al empleado", visible aparte en Gastos operativos. El pago de
 * cada quincena NO crea otro gasto (es el flujo de caja de este mismo costo;
 * duplicaba la planilla en el libro).
 */
async function syncPostedPayrollLineExpense(
  tx: Prisma.TransactionClient,
  line: PayrollLineWithEmployee,
  year: number,
  month: number,
) {
  const monthDate = firstDayOfMonth(year, month);
  const monthEnd = lastMomentOfMonth(year, month);
  const amount = Number(line.employerCost);
  if (amount <= 0) return false;

  const existing = await tx.operatingExpense.findFirst({
    where: {
      branchId: line.employee.branchId,
      employeeId: line.employeeId,
      isAutoCalculated: true,
      category: "PAYROLL",
      effectiveFrom: monthDate,
    },
  });

  const description = `Costo laboral: ${line.employee.fullName} (${line.employee.position})`;
  if (existing) {
    await tx.operatingExpense.update({
      where: { id: existing.id },
      data: {
        amount: line.employerCost,
        description,
        isActive: true,
        effectiveFrom: monthDate,
        effectiveTo: monthEnd,
        // prompt-gastos-semana-quincena.md Fase 1 — defensivo: esta fila
        // SIEMPRE es PAYROLL_SYNC (es la única escritora de isAutoCalculated+
        // PAYROLL), pero se reafirma por si alguna vez quedó mal clasificada.
        kind: "PAYROLL_SYNC",
        paidAt: monthDate,
      },
    });
    return true;
  }

  await tx.operatingExpense.create({
    data: {
      branchId: line.employee.branchId,
      category: "PAYROLL",
      description,
      amount: line.employerCost,
      isActive: true,
      isAutoCalculated: true,
      employeeId: line.employeeId,
      effectiveFrom: monthDate,
      effectiveTo: monthEnd,
      kind: "PAYROLL_SYNC",
      paidAt: monthDate,
    },
  });
  return true;
}

export async function postPayrollRun(id: string, actorUserId?: string) {
  const existing = await prisma.payrollRun.findUnique({
    where: { id },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      lines: {
        include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!existing) throw new Error("PAYROLL_RUN_NOT_FOUND");
  if (existing.status === "POSTED") {
    return { payrollRun: existing, alreadyPosted: true, syncedExpenses: 0, deductedInstallments: 0 };
  }
  if (existing.status !== "DRAFT") {
    throw new Error("INVALID_INPUT: Solo se puede postear una nomina en borrador");
  }

  // Nadie se paga dos veces en el mismo mes: si otra planilla posteada ya lo tiene, no se postea este borrador.
  const alreadyPaid = doublePostedEmployeeNames(
    existing.lines.map((l) => l.employeeId),
    await employeesInPostedRunsFor(existing.year, existing.month, existing.id),
  );
  if (alreadyPaid.length > 0) {
    throw new Error(
      `INVALID_INPUT: ${alreadyPaid.join(", ")} ya está en otra planilla posteada de este mes. Vuelve a calcular este borrador (los quita solo) y luego postea.`,
    );
  }

  const result = await prisma.$transaction(async (tx) => {
    const transition = await tx.payrollRun.updateMany({
      where: { id, status: "DRAFT" },
      data: { status: "POSTED", postedAt: new Date(), postedByUserId: actorUserId ?? null },
    });
    if (transition.count === 0) {
      const current = await tx.payrollRun.findUniqueOrThrow({
        where: { id },
        include: {
          branch: { select: { id: true, code: true, name: true } },
          lines: {
            include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
            orderBy: { createdAt: "asc" },
          },
        },
      });
      return { payrollRun: current, alreadyPosted: true, syncedExpenses: 0, deductedInstallments: 0 };
    }

    let syncedExpenses = 0;
    let deductedInstallments = 0;

    for (const line of existing.lines) {
      let remainingDeduction = Number(line.loanDeductions);
      const loans = await tx.employeeLoan.findMany({
        where: { employeeId: line.employeeId, status: "ACTIVE", outstandingBalance: { gt: 0 } },
        orderBy: { issuedAt: "asc" },
      });

      for (const loan of loans) {
        if (remainingDeduction <= 0) break;
        const balance = Number(loan.outstandingBalance);
        const amount = Math.min(balance, remainingDeduction);
        if (amount <= 0) continue;
        const nextBalance = Math.max(0, balance - amount);

        await tx.employeeLoanInstallment.create({
          data: {
            loanId: loan.id,
            payrollRunId: existing.id,
            payrollLineId: line.id,
            dueYear: existing.year,
            dueMonth: existing.month,
            amount: decimal(amount),
            status: "DEDUCTED",
            deductedAt: new Date(),
          },
        });

        await tx.employeeLoan.update({
          where: { id: loan.id },
          data: {
            outstandingBalance: decimal(nextBalance),
            status: nextBalance <= 0 ? "PAID" : "ACTIVE",
          },
        });

        deductedInstallments++;
        remainingDeduction -= amount;
      }

      const synced = await syncPostedPayrollLineExpense(tx, line, existing.year, existing.month);
      if (synced) syncedExpenses++;
    }

    const payrollRun = await tx.payrollRun.findUniqueOrThrow({
      where: { id },
      include: {
        branch: { select: { id: true, code: true, name: true } },
        lines: {
          include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    return { payrollRun, alreadyPosted: false, syncedExpenses, deductedInstallments };
  });

  await logAuditEvent({
    actorUserId,
    branchId: result.payrollRun.branchId ?? undefined,
    module: "payroll",
    action: result.alreadyPosted ? "payroll_run.post_retry" : "payroll_run.posted",
    entityType: "PayrollRun",
    entityId: result.payrollRun.id,
    metadataJson: {
      alreadyPosted: result.alreadyPosted,
      syncedExpenses: result.syncedExpenses,
      deductedInstallments: result.deductedInstallments,
    },
  });

  return result;
}

// La antigua syncPayrollToExpenses (sync manual nómina→OperatingExpense) se
// eliminó: quedó huérfana desde que payDisbursementPeriod (payroll-disbursement-
// service) sincroniza el gasto REAL al pagar cada quincena. Reconectarla habría
// duplicado los gastos de nómina.

/**
 * Planilla sugerida para el Centro de operaciones: el cálculo de "todas las
 * sucursales" del mes SIN guardar nada (mismos números que Calcular), más lo
 * que ya quedó posteado ese mes con el estado de cada quincena. Quien ya está
 * en una planilla posteada no vuelve a aparecer como pendiente.
 */
export async function getSuggestedPayroll(year: number, month: number) {
  assertValidPayrollPeriod(year, month);
  const [{ lines }, postedRuns, draft] = await Promise.all([
    computePayrollLines(year, month, undefined, undefined),
    prisma.payrollRun.findMany({
      where: { year, month, status: "POSTED" },
      select: {
        lines: { select: { employeeId: true, netPay: true, employee: { select: { fullName: true, branch: { select: { name: true } } } } } },
        disbursements: { select: { employeeId: true, period: true, amount: true, status: true } },
      },
    }),
    prisma.payrollRun.findFirst({ where: { year, month, branchId: null, status: "DRAFT" }, select: { id: true } }),
  ]);

  const employees = await prisma.employee.findMany({
    where: { id: { in: lines.map((l) => l.employeeId) } },
    select: { id: true, fullName: true, branch: { select: { name: true } } },
  });
  const employeeById = new Map(employees.map((e) => [e.id, e]));
  const pending = lines.map((l) => ({
    employeeId: l.employeeId,
    fullName: employeeById.get(l.employeeId)?.fullName ?? "—",
    branchName: employeeById.get(l.employeeId)?.branch?.name ?? null,
    grossSalary: l.grossSalary,
    totalDeductions: l.totalDeductions,
    netPay: l.netPay,
    firstHalf: l.firstHalf,
    secondHalf: l.secondHalf,
  }));

  const posted = postedRuns.flatMap((run) =>
    run.lines.map((line) => {
      const half = (period: "FIRST_HALF" | "SECOND_HALF") => {
        const d = run.disbursements.find((x) => x.employeeId === line.employeeId && x.period === period);
        return d ? { amount: Number(d.amount), paid: d.status === "PAID" } : null;
      };
      return {
        employeeId: line.employeeId,
        fullName: line.employee.fullName,
        branchName: line.employee.branch?.name ?? null,
        netPay: Number(line.netPay),
        firstHalf: half("FIRST_HALF"),
        secondHalf: half("SECOND_HALF"),
      };
    }),
  );

  const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));
  return {
    year,
    month,
    draftRunId: draft?.id ?? null,
    pending,
    pendingTotals: {
      netPay: sum(pending.map((p) => p.netPay)),
      firstHalf: sum(pending.map((p) => p.firstHalf)),
      secondHalf: sum(pending.map((p) => p.secondHalf)),
    },
    posted,
  };
}

/** La baja ya quedó guardada: si el reajuste de la planilla falla, se avisa en el log y se puede repetir. */
export async function readjustAfterTermination(employeeId: string, actorUserId?: string) {
  try {
    return await readjustPostedLineForTermination(employeeId, actorUserId);
  } catch (error) {
    console.error("[payroll] no se pudo reajustar la planilla posteada tras la baja", employeeId, error);
    return null;
  }
}

/**
 * Baja con la planilla del mes YA posteada: la línea quedó con el mes completo.
 * Se reajusta a lo que corresponde (salario hasta el día de la baja, faltas al
 * día) y las quincenas PENDIENTES se rehacen (si ya se pagó la 1ª, la 2ª es
 * neto − lo pagado). El préstamo ya descontado al postear se mantiene: ese
 * saldo ya bajó. El gasto de costo laboral del mes se corrige igual. Si ya se
 * pagaron las dos quincenas no se toca nada y se informa lo pagado de más.
 * Un borrador no lo necesita: Calcular ya prorratea hasta la baja.
 */
async function readjustPostedLineForTermination(employeeId: string, actorUserId?: string) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { endDate: true } });
  if (!employee?.endDate) return { status: "NO_END_DATE" as const };
  // Mismo calendario que calculateMonthlyPayroll (fecha del proceso; UTC en Vercel).
  return readjustPostedLine(employeeId, employee.endDate.getFullYear(), employee.endDate.getMonth() + 1, "payroll_line.readjusted_for_termination", actorUserId);
}

/**
 * Falta marcada o quitada (pase de lista, Asistencia) con la planilla del mes YA
 * posteada: la quincena que aún no se paga se rehace con las faltas al día — si
 * no, la falta del 14 en una planilla posteada el 13 nunca se descontaba.
 */
export async function readjustAfterAttendance(employeeIds: string[], date: Date, actorUserId?: string) {
  if (employeeIds.length === 0) return;
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  try {
    const posted = await prisma.payrollLine.findMany({
      where: { employeeId: { in: employeeIds }, payrollRun: { year, month, status: "POSTED" } },
      select: { employeeId: true },
    });
    for (const { employeeId } of posted) {
      await readjustPostedLine(employeeId, year, month, "payroll_line.readjusted_for_absence", actorUserId);
    }
  } catch (error) {
    // La falta ya quedó guardada: si el reajuste falla se avisa y se repite al volver a marcar.
    console.error("[payroll] no se pudo reajustar la planilla posteada tras la asistencia", employeeIds, error);
  }
}

async function readjustPostedLine(employeeId: string, year: number, month: number, auditAction: string, actorUserId?: string) {
  const line = await prisma.payrollLine.findFirst({
    where: { employeeId, payrollRun: { year, month, status: "POSTED" } },
    include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
  });
  if (!line) return { status: "NO_POSTED_LINE" as const };

  const { lines } = await computePayrollLines(
    year,
    month,
    undefined,
    { includeEmployeeIds: [employeeId], fixedLoanDeductions: new Map([[employeeId, { total: Number(line.loanDeductions), firstHalf: Number(line.firstHalfDeductions) }]]) },
    line.payrollRunId,
  );
  const next = lines[0];
  if (!next) return { status: "NOT_IN_MONTH" as const };

  const disbursements = await prisma.payrollDisbursement.findMany({ where: { payrollLineId: line.id } });
  const paid = round2(disbursements.filter((d) => d.status === "PAID").reduce((s, d) => s + Number(d.amount), 0));
  const pending = disbursements.filter((d) => d.status === "PENDING");
  const { amounts, overpaid } = pendingHalvesAfterAdjust(next, paid, pending.map((d) => d.period));
  if (pending.length === 0) return { status: "ALREADY_PAID" as const, paid, netPay: next.netPay, overpaid };
  const unchanged =
    Math.abs(next.netPay - Number(line.netPay)) < 0.005 &&
    pending.every((d) => Math.abs((amounts.get(d.period) ?? 0) - Number(d.amount)) < 0.005);
  if (unchanged) return { status: "NO_CHANGE" as const };

  const before = { grossSalary: Number(line.grossSalary), netPay: Number(line.netPay) };
  const oldDeductions = Number(line.inssLaboral) + Number(line.ir) + Number(line.loanDeductions) + Number(line.otherDeductions);
  await prisma.$transaction(async (tx) => {
    const updated = await tx.payrollLine.update({
      where: { id: line.id },
      data: payrollLineAmounts(next),
      include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
    });
    await tx.payrollRun.update({
      where: { id: line.payrollRunId },
      data: {
        totalGross: { increment: decimal(round2(next.grossSalary - before.grossSalary)) },
        totalDeductions: { increment: decimal(round2(next.totalDeductions - oldDeductions)) },
        totalNet: { increment: decimal(round2(next.netPay - before.netPay)) },
        totalEmployerCost: { increment: decimal(round2(next.employerCost - Number(line.employerCost))) },
      },
    });
    for (const d of pending) {
      const moved = await tx.payrollDisbursement.updateMany({
        where: { id: d.id, status: "PENDING" },
        data: { amount: decimal(amounts.get(d.period) ?? 0) },
      });
      if (moved.count === 0) throw new Error("CONFLICT: una quincena de este empleado se acaba de pagar; vuelve a intentar.");
    }
    await syncPostedPayrollLineExpense(tx, updated, year, month);
  });

  await logAuditEvent({
    actorUserId,
    module: "payroll",
    action: auditAction,
    entityType: "PayrollLine",
    entityId: line.id,
    metadataJson: { employeeId, year, month, before, after: { grossSalary: next.grossSalary, netPay: next.netPay }, paid, overpaid },
  });

  return { status: "ADJUSTED" as const, before, after: { grossSalary: next.grossSalary, netPay: next.netPay }, paid, overpaid, pendingAmounts: Object.fromEntries(amounts) };
}
