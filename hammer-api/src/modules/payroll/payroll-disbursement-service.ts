import { Prisma, PayrollDisbursementPeriod, PayrollDisbursementStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { tryApplyPayrollCashOutNow } from "@/modules/payroll/payroll-cash-sync";
import { splitNetPayBiweekly } from "@/modules/payroll/biweekly-split";
import { paydayFor } from "@/modules/payroll/payday-calendar";

function decimal(v: number): Prisma.Decimal {
  return new Prisma.Decimal(v);
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Genera (o regenera) los dos disbursements de cada PayrollLine de una corrida
 * con la regla del mes: 1ª quincena = medio salario completo; las deducciones
 * mensuales (INSS/IR/préstamos, que se cobran UNA vez al mes) van en la 2ª
 * (ver biweekly-split.ts). Seguro de repetir: borra solo los PENDING
 * existentes; lanza error si alguno ya está PAID.
 *
 * scheduledDate sale de paydayFor(run.year, run.month, half) — depende
 * ÚNICAMENTE de (year, month) de la corrida, nunca de "hoy" ni de cuándo se
 * marca el desembolso como pagado: si la nómina de julio se paga tarde (el
 * 30, en vez del 15), su scheduledDate sigue siendo el 15 de julio.
 */
export async function generateDisbursementsForRun(
  payrollRunId: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const db = tx ?? prisma;

  const run = await db.payrollRun.findUniqueOrThrow({
    where: { id: payrollRunId },
    include: {
      lines: {
        include: { employee: { select: { id: true, branchId: true } } },
      },
    },
  });

  for (const line of run.lines) {
    // Guard: no pisar disbursements ya pagados
    const paidCount = await db.payrollDisbursement.count({
      where: { payrollLineId: line.id, status: PayrollDisbursementStatus.PAID },
    });
    if (paidCount > 0) {
      throw new Error(
        `PAYROLL_LINE_HAS_PAID_DISBURSEMENT: La línea ${line.id} ya tiene un pago registrado. No se puede recalcular.`,
      );
    }

    await db.payrollDisbursement.deleteMany({
      where: { payrollLineId: line.id, status: PayrollDisbursementStatus.PENDING },
    });

    const { firstHalf, secondHalf } = splitNetPayBiweekly(Number(line.grossSalary), Number(line.netPay), Number(line.firstHalfDeductions) + Number(line.firstHalfAbsence));
    const branchId = line.employee.branchId;

    await db.payrollDisbursement.createMany({
      data: [
        {
          payrollRunId,
          payrollLineId: line.id,
          employeeId: line.employeeId,
          branchId,
          period: PayrollDisbursementPeriod.FIRST_HALF,
          amount: decimal(firstHalf),
          status: PayrollDisbursementStatus.PENDING,
          scheduledDate: paydayFor(run.year, run.month, 1).date,
        },
        {
          payrollRunId,
          payrollLineId: line.id,
          employeeId: line.employeeId,
          branchId,
          period: PayrollDisbursementPeriod.SECOND_HALF,
          amount: decimal(secondHalf),
          status: PayrollDisbursementStatus.PENDING,
          scheduledDate: paydayFor(run.year, run.month, 2).date,
        },
      ],
    });
  }
}

/**
 * Desembolsos (solo período + estado) de la corrida de un mes — para que el
 * frontend calcule pendingHalf() sin adivinar contra el calendario
 * (prompt-planilla-calendario-quincenas.md §1). Sin corrida para ese mes,
 * arreglo vacío: pendingHalf([]) da null y la pantalla no ofrece pagar nada
 * todavía, correctamente.
 */
export async function getDisbursementPeriodsForMonth(
  year: number,
  month: number,
  branchId?: string | null,
): Promise<{ period: PayrollDisbursementPeriod; status: PayrollDisbursementStatus }[]> {
  const run = await prisma.payrollRun.findFirst({
    where: { year, month, ...(branchId ? { branchId } : {}) },
    select: { id: true },
  });
  if (!run) return [];

  return prisma.payrollDisbursement.findMany({
    where: { payrollRunId: run.id },
    select: { period: true, status: true },
  });
}

/**
 * Marca como PAID todos los disbursements de una corrida y período.
 *
 * OJO — sin gasto operativo aquí: el ÚNICO OperatingExpense de planilla es el
 * costo laboral mensual por empleado (employerCost) que crea postPayrollRun.
 * El desembolso de la quincena es el flujo de caja de ese mismo costo, no un
 * gasto adicional: registrarlo también aquí (al neto) duplicaba la planilla en
 * el libro de gastos. La utilidad real ya lo toma del desembolso PAID
 * (finance/service.ts) y la salida física la registra payroll-cash-sync.
 */
/**
 * prompt-seguridad-basica.md Fase 1 — antes, el loop hacía un `update`
 * incondicional por fila: repetir "Pagar todo" (doble clic o reintento de
 * red) pagaba dos veces el mismo desembolso. Cada fila usa su PROPIA
 * `updateMany` CAS (where status=PENDING); si otra ejecución ya la pagó,
 * `count===0` y se salta en silencio (sin error) — así repetir la acción
 * completa sigue siendo seguro: las filas ya pagadas no se tocan, las que
 * faltan se pagan. No hace falta un lock explícito aparte: el propio
 * `updateMany` sobre un id puntual ya bloquea esa fila a nivel de Postgres.
 */
export async function payDisbursementsForPeriodTx(
  tx: Prisma.TransactionClient,
  payrollRunId: string,
  period: "FIRST_HALF" | "SECOND_HALF",
  actorUserId: string,
  /** Solo esta sucursal: una planilla de todas las sucursales no se paga entera desde el filtro de una. */
  branchId?: string,
): Promise<{ paidIds: string[]; affectedBranchIds: string[] }> {
  const run = await tx.payrollRun.findUnique({ where: { id: payrollRunId } });
  if (!run) throw new Error("PAYROLL_RUN_NOT_FOUND");
  if (run.status !== "POSTED") {
    throw new Error(
      "INVALID_INPUT: La nomina debe estar posteada antes de pagar una quincena",
    );
  }

  const periodEnum =
    period === "FIRST_HALF" ? PayrollDisbursementPeriod.FIRST_HALF : PayrollDisbursementPeriod.SECOND_HALF;

  const disbursements = await tx.payrollDisbursement.findMany({
    where: { payrollRunId, period: periodEnum, status: PayrollDisbursementStatus.PENDING, ...(branchId ? { branchId } : {}) },
  });

  const now = new Date();
  const paidIds: string[] = [];
  const affectedBranchIds = new Set<string>();

  for (const d of disbursements) {
    const updateResult = await tx.payrollDisbursement.updateMany({
      where: { id: d.id, status: PayrollDisbursementStatus.PENDING },
      data: {
        status: PayrollDisbursementStatus.PAID,
        paidAt: now,
        paidByUserId: actorUserId,
      },
    });
    if (updateResult.count === 0) continue;

    await tx.auditLog.create({
      data: {
        actorUserId,
        branchId: d.branchId,
        module: "payroll",
        action: "payroll_disbursement.paid",
        entityType: "PayrollDisbursement",
        entityId: d.id,
        metadataJson: {
          payrollRunId,
          period,
          amount: Number(d.amount),
          employeeId: d.employeeId,
          scheduledDate: d.scheduledDate,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    paidIds.push(d.id);
    affectedBranchIds.add(d.branchId);
  }

  return { paidIds, affectedBranchIds: [...affectedBranchIds] };
}

export async function payDisbursementsForPeriod(
  payrollRunId: string,
  period: "FIRST_HALF" | "SECOND_HALF",
  actorUserId: string,
  branchId?: string,
): Promise<{ paid: number; cashSync: Array<{ branchId: string; applied: boolean; appliedGroups?: number; reason?: string }> }> {
  const { paidIds, affectedBranchIds } = await prisma.$transaction((tx) =>
    payDisbursementsForPeriodTx(tx, payrollRunId, period, actorUserId, branchId),
  );

  if (paidIds.length === 0) {
    return { paid: 0, cashSync: [] };
  }

  // Intentar aplicar a caja inmediatamente en cada sucursal afectada
  const cashSyncResults = await Promise.all(
    affectedBranchIds.map((branchId) => tryApplyPayrollCashOutNow(branchId, actorUserId)),
  );

  return {
    paid: paidIds.length,
    cashSync: affectedBranchIds.map((branchId, i) => ({ branchId, ...cashSyncResults[i] })),
  };
}

/**
 * Procesa (paga) TODOS los desembolsos PENDIENTES del negocio para un período dado,
 * agrupando por corrida (payrollRunId). Pensado para el "corte por quincena"
 * consolidado: pagar de una sola vez todas las quincenas pendientes de todas las
 * sucursales/corridas. Devuelve el total pagado y el detalle por corrida.
 */
export async function payAllPendingDisbursements(
  period: "FIRST_HALF" | "SECOND_HALF",
  actorUserId: string,
  branchId?: string,
  /** Solo las planillas de ese mes: el corte de diciembre no arrastra una quincena vieja de otro mes. */
  month?: { year: number; month: number },
): Promise<{
  paid: number;
  runsProcessed: number;
  perRun: Array<{ payrollRunId: string; paid: number }>;
  cashSync: Array<{ branchId: string; applied: boolean; appliedGroups?: number; reason?: string }>;
}> {
  const periodEnum =
    period === "FIRST_HALF" ? PayrollDisbursementPeriod.FIRST_HALF : PayrollDisbursementPeriod.SECOND_HALF;

  // Corridas POSTED con al menos un desembolso pendiente en este período.
  const pending = await prisma.payrollDisbursement.findMany({
    where: {
      period: periodEnum,
      status: PayrollDisbursementStatus.PENDING,
      ...(branchId ? { branchId } : {}),
      payrollRun: { status: "POSTED", ...(month ?? {}) },
    },
    select: { payrollRunId: true },
  });

  const runIds = [...new Set(pending.map((d) => d.payrollRunId))];
  if (runIds.length === 0) {
    return { paid: 0, runsProcessed: 0, perRun: [], cashSync: [] };
  }

  let totalPaid = 0;
  const perRun: Array<{ payrollRunId: string; paid: number }> = [];
  const cashByBranch = new Map<string, { applied: boolean; appliedGroups?: number; reason?: string }>();

  for (const runId of runIds) {
    const result = await payDisbursementsForPeriod(runId, period, actorUserId, branchId);
    totalPaid += result.paid;
    perRun.push({ payrollRunId: runId, paid: result.paid });
    for (const c of result.cashSync) {
      // Conserva el estado "applied=true" si alguna corrida lo aplicó en esa sucursal.
      const prev = cashByBranch.get(c.branchId);
      if (!prev || (!prev.applied && c.applied)) {
        cashByBranch.set(c.branchId, { applied: c.applied, appliedGroups: c.appliedGroups, reason: c.reason });
      }
    }
  }

  return {
    paid: totalPaid,
    runsProcessed: runIds.length,
    perRun,
    cashSync: [...cashByBranch.entries()].map(([bId, v]) => ({ branchId: bId, ...v })),
  };
}

/** Quincenas pendientes de planillas POSTEADAS (un borrador no se debe todavía), con la línea para mostrar qué se descontó. */
export async function listPendingDisbursements(
  branchId?: string,
  period?: "FIRST_HALF" | "SECOND_HALF",
) {
  const periodEnum = period
    ? period === "FIRST_HALF"
      ? PayrollDisbursementPeriod.FIRST_HALF
      : PayrollDisbursementPeriod.SECOND_HALF
    : undefined;

  return prisma.payrollDisbursement.findMany({
    where: {
      ...(branchId ? { branchId } : {}),
      ...(periodEnum ? { period: periodEnum } : {}),
      status: PayrollDisbursementStatus.PENDING,
      payrollRun: { status: "POSTED" },
    },
    include: {
      employee: { select: { id: true, fullName: true, position: true } },
      payrollRun: { select: { id: true, year: true, month: true, status: true } },
      payrollLine: {
        select: { grossSalary: true, inssLaboral: true, ir: true, loanDeductions: true, firstHalfDeductions: true, firstHalfAbsence: true, absenceDeduction: true, otherDeductions: true },
      },
    },
    orderBy: [{ scheduledDate: "asc" }, { branchId: "asc" }],
  });
}

/** Lista todos los disbursements de una corrida específica. */
export async function listDisbursementsByRun(payrollRunId: string) {
  return prisma.payrollDisbursement.findMany({
    where: { payrollRunId },
    include: {
      employee: { select: { id: true, fullName: true, position: true } },
    },
    orderBy: [{ period: "asc" }, { employeeId: "asc" }],
  });
}

/**
 * Estado de aplicación a caja de los disbursements PAID de una corrida, agrupado por sucursal.
 * Útil para que el frontend muestre qué sucursales ya descontaron la nómina de su caja física
 * y cuáles quedan pendientes (se aplicarán automáticamente al abrir la próxima caja).
 */
export async function getCashStatusByRun(payrollRunId: string) {
  const disbursements = await prisma.payrollDisbursement.findMany({
    where: { payrollRunId, status: PayrollDisbursementStatus.PAID },
    include: { branch: { select: { id: true, code: true, name: true } } },
  });

  const byBranch = new Map<
    string,
    { branchId: string; branchCode: string; branchName: string; appliedCount: number; appliedAmount: number; pendingCount: number; pendingAmount: number }
  >();

  for (const d of disbursements) {
    if (!byBranch.has(d.branchId)) {
      byBranch.set(d.branchId, {
        branchId: d.branchId,
        branchCode: d.branch.code,
        branchName: d.branch.name,
        appliedCount: 0,
        appliedAmount: 0,
        pendingCount: 0,
        pendingAmount: 0,
      });
    }
    const entry = byBranch.get(d.branchId)!;
    if (d.treasuryEntryId) continue; // pagada por transferencia: no toca caja
    if (d.cashMovementId) {
      entry.appliedCount++;
      entry.appliedAmount = round2(entry.appliedAmount + Number(d.amount));
    } else {
      entry.pendingCount++;
      entry.pendingAmount = round2(entry.pendingAmount + Number(d.amount));
    }
  }

  return [...byBranch.values()].sort((a, b) => a.branchCode.localeCompare(b.branchCode));
}
