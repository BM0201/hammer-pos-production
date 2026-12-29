/**
 * Asistencia correlacionada con la nómina.
 *
 * Cuánto descuenta cada clase de falta (salario diario = mensual ÷ 30) lo
 * decide absence-pay.ts según la Ley 185: injustificada el día entero,
 * permiso pagado nada, familiar enfermo la mitad, reposo INSS desde el 4.º
 * día. Una falta por
 * empleado por día (única por fecha); registrar dos veces el mismo día
 * actualiza el tipo/nota en lugar de duplicar.
 */
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { ABSENCE_KINDS, absenceDeductionDays, type AbsenceKind } from "./absence-pay";

export type { AbsenceKind };

/** "YYYY-MM-DD" → fecha pura a medianoche UTC (criterio de fechas puras del repo). */
function absenceDate(iso: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) throw new Error("INVALID_INPUT: date debe ser YYYY-MM-DD");
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (isNaN(date.getTime())) throw new Error("INVALID_INPUT: fecha inválida");
  return date;
}

/**
 * Si ese día se pasó lista en la sucursal, la marca del trabajador sigue al cambio:
 * sin esto el Calendario mostraba "Presente" a quien Master le puso falta a mano (y al revés).
 */
async function syncMarkWithStatus(employeeId: string, branchId: string, date: Date, status: RollCallStatus, notes: string | null) {
  const rollCall = await prisma.attendanceRollCall.findUnique({ where: { branchId_date: { branchId, date } }, select: { id: true } });
  if (!rollCall) return false;
  const attended = attendedStatus(status);
  await prisma.attendanceMark.upsert({
    where: { rollCallId_employeeId: { rollCallId: rollCall.id, employeeId } },
    create: { rollCallId: rollCall.id, employeeId, status, notes },
    // La hora real de llegada se conserva; una falta no tiene hora.
    update: { status, notes, ...(attended ? {} : { arrivalAt: null }) },
  });
  const marks = await prisma.attendanceMark.findMany({ where: { rollCallId: rollCall.id }, select: { status: true } });
  const presentCount = marks.filter((m) => attendedStatus(m.status as RollCallStatus)).length;
  await prisma.attendanceRollCall.update({ where: { id: rollCall.id }, data: { presentCount, absentCount: marks.length - presentCount } });
  return true;
}

/**
 * Master marca a mano la asistencia de un trabajador en un día, cuando quiera: falta, permiso,
 * llegó tarde o presente (esto último quita la falta). El mismo día se puede cambiar las veces que haga falta.
 */
export async function registerAbsence(
  input: { employeeId: string; date: string; kind: RollCallStatus; notes?: string | null },
  actorUserId?: string,
) {
  if (!ROLL_CALL_STATUSES.includes(input.kind)) {
    throw new Error(`INVALID_INPUT: kind debe ser ${ROLL_CALL_STATUSES.join(", ")}`);
  }
  const employee = await prisma.employee.findUnique({ where: { id: input.employeeId }, select: { id: true, branchId: true, fullName: true } });
  if (!employee) throw new Error("EMPLOYEE_NOT_FOUND");
  const date = absenceDate(input.date);
  if (date > new Date()) throw new Error("INVALID_INPUT: no se registran faltas de fechas futuras");
  const notes = input.notes ?? null;

  const hasMark = await syncMarkWithStatus(input.employeeId, employee.branchId, date, input.kind, notes);
  if (attendedStatus(input.kind)) {
    // "Llegó tarde" vive en la marca del pase: sin pase ese día no hay dónde anotarlo.
    if (input.kind === "PRESENT_LATE" && !hasMark) {
      throw new Error("INVALID_INPUT: ese día no se pasó lista en la sucursal; no hay llegada que marcar tarde");
    }
    await prisma.employeeAbsence.deleteMany({ where: { employeeId: input.employeeId, date } });
  } else {
    await prisma.employeeAbsence.upsert({
      where: { employeeId_date: { employeeId: input.employeeId, date } },
      create: { employeeId: input.employeeId, date, kind: input.kind, notes, createdByUserId: actorUserId ?? null },
      update: { kind: input.kind, notes },
    });
  }

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: employee.branchId,
    module: "payroll",
    action: "employee_absence.registered",
    entityType: "Employee",
    entityId: input.employeeId,
    metadataJson: { employeeId: input.employeeId, date: input.date, kind: input.kind },
  });

  return { employeeId: input.employeeId, date, kind: input.kind };
}

export async function deleteAbsence(id: string, actorUserId?: string) {
  const absence = await prisma.employeeAbsence.findUnique({
    where: { id },
    include: { employee: { select: { branchId: true } } },
  });
  if (!absence) throw new Error("ABSENCE_NOT_FOUND");
  await prisma.employeeAbsence.delete({ where: { id } });
  await syncMarkWithStatus(absence.employeeId, absence.employee.branchId, absence.date, "PRESENT", null);

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: absence.employee.branchId,
    module: "payroll",
    action: "employee_absence.deleted",
    entityType: "EmployeeAbsence",
    entityId: id,
    metadataJson: { employeeId: absence.employeeId, date: absence.date.toISOString().slice(0, 10), kind: absence.kind },
  });

  return { deleted: true, employeeId: absence.employeeId, date: absence.date };
}

/** Llegadas tarde del mes: viven en la marca del pase, no en las faltas. Misma forma que una falta para la lista. */
export async function listLateMarks(filters: { year: number; month: number }) {
  const start = new Date(Date.UTC(filters.year, filters.month - 1, 1));
  const end = new Date(Date.UTC(filters.year, filters.month, 1));
  const marks = await prisma.attendanceMark.findMany({
    where: { status: "PRESENT_LATE", rollCall: { date: { gte: start, lt: end } } },
    include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } }, rollCall: { select: { date: true } } },
    orderBy: { rollCall: { date: "desc" } },
  });
  return marks.map((m) => ({ id: m.id, employeeId: m.employeeId, date: m.rollCall.date, kind: "PRESENT_LATE" as const, notes: m.notes, deductDays: 0, employee: m.employee }));
}

/** Faltas del mes (todas las clases) con datos del empleado, para el tab Asistencia. */
export async function listAbsences(filters: { year: number; month: number; employeeId?: string; branchId?: string }) {
  const start = new Date(Date.UTC(filters.year, filters.month - 1, 1));
  const end = new Date(Date.UTC(filters.year, filters.month, 1));
  const absences = await prisma.employeeAbsence.findMany({
    where: {
      date: { gte: start, lt: end },
      ...(filters.employeeId ? { employeeId: filters.employeeId } : {}),
      ...(filters.branchId ? { employee: { branchId: filters.branchId } } : {}),
    },
    include: { employee: { select: { id: true, fullName: true, position: true, branchId: true, monthlySalary: true } } },
    orderBy: [{ date: "desc" }],
  });
  // Cuántos días de pago descuenta cada una (la misma regla que la nómina).
  const deduct = await deductionByAbsenceId([...new Set(absences.map((a) => a.employeeId))], start, end);
  return absences.map((a) => ({ ...a, deductDays: deduct.get(a.id)?.days ?? 0 }));
}

/** Días de reposo previos que se miran para saber en qué día del reposo va alguien. */
const SICK_LEAVE_LOOKBACK_DAYS = 31;

/** id de falta → días de pago que descuenta (0, 0.5 o 1), para faltas en [start, end). */
async function deductionByAbsenceId(employeeIds: string[], start: Date, end: Date): Promise<Map<string, { employeeId: string; days: number }>> {
  if (employeeIds.length === 0) return new Map();
  const records = await prisma.employeeAbsence.findMany({
    where: { employeeId: { in: employeeIds }, date: { gte: new Date(start.getTime() - SICK_LEAVE_LOOKBACK_DAYS * 86_400_000), lt: end } },
    select: { id: true, employeeId: true, date: true, kind: true },
  });
  const byEmployee = new Map<string, typeof records>();
  for (const r of records) byEmployee.set(r.employeeId, [...(byEmployee.get(r.employeeId) ?? []), r]);
  const out = new Map<string, { employeeId: string; days: number }>();
  for (const list of byEmployee.values()) {
    const days = absenceDeductionDays(list);
    list.forEach((r, i) => { if (r.date >= start) out.set(r.id, { employeeId: r.employeeId, days: days[i] }); });
  }
  return out;
}

/* ── Pase de asistencia diario (desde el POS, antes del primer cobro) ──────── */

/**
 * El cajero solo manda PRESENT/UNJUSTIFIED (Presente/Ausente, simple). Master
 * agrega matiz al confirmar: PRESENT_LATE (llegó tarde — informativo, no
 * descuenta) y JUSTIFIED (falta con justificación) solo se usan ahí.
 */
export type RollCallStatus = "PRESENT" | "PRESENT_LATE" | AbsenceKind;
export const ROLL_CALL_STATUSES = ["PRESENT", "PRESENT_LATE", ...ABSENCE_KINDS] as const satisfies readonly RollCallStatus[];

/** true si el estado cuenta como "vino" (no genera EmployeeAbsence). */
function attendedStatus(status: RollCallStatus): boolean {
  return status === "PRESENT" || status === "PRESENT_LATE";
}

/* ── Turno de noche (CPF) ─────────────────────────────────────────────────── */

// shortcut: el turno sale del puesto ("CPF…"); si hay más puestos de noche, pasar a un campo en Employee.
const NIGHT_SHIFT = { position: { startsWith: "CPF", mode: "insensitive" as const } };
/** El pase de la mañana es solo para el personal de día: el CPF entra de noche. */
const DAY_SHIFT = { NOT: NIGHT_SHIFT };
const DAY_MS = 24 * 60 * 60 * 1000;

type NightMark = { arrivalAt: Date | null; departureAt: Date | null; date: Date };

/** Turno abierto (llegó y no se ha retirado) y el último turno completo. Puro. */
export function nightShiftState(marks: NightMark[]) {
  const sorted = [...marks].sort((a, b) => b.date.getTime() - a.date.getTime());
  const open = sorted.find((m) => m.arrivalAt && !m.departureAt) ?? null;
  const last = sorted.find((m) => m.arrivalAt && m.departureAt) ?? null;
  return {
    openSince: open?.arrivalAt?.toISOString() ?? null,
    last: last ? { arrivalAt: last.arrivalAt!.toISOString(), departureAt: last.departureAt!.toISOString() } : null,
  };
}

/** Personal de noche de la sucursal con su turno de anoche/hoy. */
export async function getNightShift(branchId: string, dateIso: string) {
  const date = absenceDate(dateIso);
  const staff = await prisma.employee.findMany({
    where: { branchId, isActive: true, ...NIGHT_SHIFT },
    select: { id: true, fullName: true, position: true },
    orderBy: { fullName: "asc" },
  });
  const marks = await prisma.attendanceMark.findMany({
    where: { employeeId: { in: staff.map((e) => e.id) }, rollCall: { branchId, date: { gte: new Date(date.getTime() - DAY_MS), lte: date } } },
    select: { employeeId: true, arrivalAt: true, departureAt: true, rollCall: { select: { date: true } } },
  });
  return staff.map((e) => ({
    ...e,
    ...nightShiftState(marks.filter((m) => m.employeeId === e.id).map((m) => ({ ...m, date: m.rollCall.date }))),
  }));
}

/**
 * Marca la llegada (tarde, cuenta para el día de hoy) o el retiro (mañana
 * siguiente, cierra el turno abierto de anoche). La llegada queda como marca
 * PRESENT del pase de ese día: sale en el calendario y Master la ve.
 */
export async function markNightShift(
  input: { branchId: string; date: string; employeeId: string; action: "ARRIVE" | "LEAVE" },
  actorUserId?: string,
) {
  const date = absenceDate(input.date);
  if (date > new Date()) throw new Error("INVALID_INPUT: no se marca turno en fechas futuras");
  const employee = await prisma.employee.findFirst({
    where: { id: input.employeeId, branchId: input.branchId, isActive: true, ...NIGHT_SHIFT },
    select: { id: true },
  });
  if (!employee) throw new Error("INVALID_INPUT: el trabajador no es del turno de noche de esta sucursal");

  const open = await prisma.attendanceMark.findFirst({
    where: {
      employeeId: input.employeeId,
      arrivalAt: { not: null },
      departureAt: null,
      rollCall: { branchId: input.branchId, date: { gte: new Date(date.getTime() - DAY_MS), lte: date } },
    },
    select: { id: true },
  });
  const now = new Date();

  let markId: string;
  if (input.action === "LEAVE") {
    if (!open) throw new Error("INVALID_INPUT: no tiene un turno abierto (no marcó llegada)");
    await prisma.attendanceMark.update({ where: { id: open.id }, data: { departureAt: now } });
    markId = open.id;
  } else {
    if (open) throw new Error("INVALID_INPUT: ya está en turno; marque primero el retiro");
    // El pase de la mañana normalmente ya existe; si no, se crea vacío (sus conteos son del personal de día).
    const rollCall = await prisma.attendanceRollCall.upsert({
      where: { branchId_date: { branchId: input.branchId, date } },
      create: { branchId: input.branchId, date, takenByUserId: actorUserId ?? null, reviewStatus: "PENDING" },
      update: {},
    });
    const mark = await prisma.attendanceMark.upsert({
      where: { rollCallId_employeeId: { rollCallId: rollCall.id, employeeId: input.employeeId } },
      create: { rollCallId: rollCall.id, employeeId: input.employeeId, status: "PRESENT", arrivalAt: now },
      update: { status: "PRESENT", arrivalAt: now, departureAt: null },
    });
    await prisma.employeeAbsence.deleteMany({ where: { employeeId: input.employeeId, date } });
    markId = mark.id;
  }

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: input.branchId,
    module: "payroll",
    action: input.action === "ARRIVE" ? "attendance_night.arrived" : "attendance_night.left",
    entityType: "AttendanceMark",
    entityId: markId,
    metadataJson: { date: input.date, employeeId: input.employeeId },
  });
  return { ok: true };
}

/**
 * Estado del pase de hoy para una sucursal: si ya se tomó, el personal ACTIVO
 * de la sucursal (con su puesto) y las marcas del día (para corregir).
 */
export async function getRollCall(branchId: string, dateIso: string) {
  const date = absenceDate(dateIso);
  const nextDay = new Date(date.getTime() + 24 * 60 * 60 * 1000);
  const [rollCall, roster] = await Promise.all([
    prisma.attendanceRollCall.findUnique({ where: { branchId_date: { branchId, date } } }),
    prisma.employee.findMany({
      where: { branchId, isActive: true, ...DAY_SHIFT },
      select: { id: true, fullName: true, position: true },
      orderBy: { fullName: "asc" },
    }),
  ]);
  const marks = await prisma.employeeAbsence.findMany({
    where: { employeeId: { in: roster.map((e) => e.id) }, date: { gte: date, lt: nextDay } },
    select: { employeeId: true, kind: true, notes: true },
  });
  return {
    taken: Boolean(rollCall),
    takenAt: rollCall?.createdAt.toISOString() ?? null,
    reviewStatus: rollCall?.reviewStatus ?? null,
    presentCount: rollCall?.presentCount ?? null,
    absentCount: rollCall?.absentCount ?? null,
    roster,
    marks: marks.map((m) => ({ employeeId: m.employeeId, kind: m.kind, notes: m.notes })),
  };
}

/**
 * Toma (o corrige) el pase del día: PRESENT borra cualquier falta previa de
 * esa fecha; UNJUSTIFIED/JUSTIFIED registran la falta (upsert). Deja el
 * registro AttendanceRollCall — el modal del POS solo aparece una vez al día.
 */
export async function takeRollCall(
  input: {
    branchId: string;
    date: string;
    entries: Array<{ employeeId: string; status: RollCallStatus; notes?: string | null }>;
  },
  actorUserId?: string,
) {
  const date = absenceDate(input.date);
  if (date > new Date()) throw new Error("INVALID_INPUT: no se pasa asistencia de fechas futuras");
  for (const entry of input.entries) {
    if (!ROLL_CALL_STATUSES.includes(entry.status)) {
      throw new Error(`INVALID_INPUT: status debe ser ${ROLL_CALL_STATUSES.join(", ")}`);
    }
  }
  // Solo personal ACTIVO de ESTA sucursal (nadie marca faltas de otra).
  const roster = await prisma.employee.findMany({
    where: { branchId: input.branchId, isActive: true, ...DAY_SHIFT },
    select: { id: true },
  });
  const rosterIds = new Set(roster.map((e) => e.id));
  const entries = input.entries.filter((e) => rosterIds.has(e.employeeId));

  // Marca esta toma para todos los que confirmen PRESENT (para "hora de
  // llegada" real de cada quien — antes esto no se guardaba en ningún lado).
  const takenAt = new Date();
  let present = 0;
  let absent = 0;
  for (const entry of entries) {
    if (attendedStatus(entry.status)) {
      present++;
      await prisma.employeeAbsence.deleteMany({ where: { employeeId: entry.employeeId, date } });
    } else {
      absent++;
      await prisma.employeeAbsence.upsert({
        where: { employeeId_date: { employeeId: entry.employeeId, date } },
        create: { employeeId: entry.employeeId, date, kind: entry.status, notes: entry.notes ?? null, createdByUserId: actorUserId ?? null },
        update: { kind: entry.status, notes: entry.notes ?? null },
      });
    }
  }

  const rollCall = await prisma.attendanceRollCall.upsert({
    where: { branchId_date: { branchId: input.branchId, date } },
    // Re-tomar el pase (corrección) vuelve a dejarlo PENDIENTE: Master debe
    // revisar de nuevo — evita que una corrección del cajero quede sin ojo.
    create: { branchId: input.branchId, date, takenByUserId: actorUserId ?? null, presentCount: present, absentCount: absent, reviewStatus: "PENDING" },
    update: { takenByUserId: actorUserId ?? null, presentCount: present, absentCount: absent, reviewStatus: "PENDING", reviewedByUserId: null, reviewedAt: null },
  });

  for (const entry of entries) {
    await prisma.attendanceMark.upsert({
      where: { rollCallId_employeeId: { rollCallId: rollCall.id, employeeId: entry.employeeId } },
      create: {
        rollCallId: rollCall.id,
        employeeId: entry.employeeId,
        status: entry.status,
        arrivalAt: attendedStatus(entry.status) ? takenAt : null,
        notes: entry.notes ?? null,
      },
      update: {
        status: entry.status,
        arrivalAt: attendedStatus(entry.status) ? takenAt : null,
        notes: entry.notes ?? null,
      },
    });
  }

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: input.branchId,
    module: "payroll",
    action: "attendance_roll_call.taken",
    entityType: "AttendanceRollCall",
    entityId: rollCall.id,
    metadataJson: { date: input.date, presentCount: present, absentCount: absent },
  });

  return { rollCall, presentCount: present, absentCount: absent };
}

/* ── Confirmación por Master (anti "buddy punching") ───────────────────────── */

/**
 * Pases de asistencia PENDIENTES de confirmar por Master, con la marca de
 * cada trabajador (estado + hora de llegada) para que Master vea y corrija
 * antes de confirmar que la asistencia es real.
 */
export async function listPendingRollCalls(branchId?: string) {
  const rollCalls = await prisma.attendanceRollCall.findMany({
    // Solo pases con marcas por trabajador (los tomados antes de que existiera
    // esta función quedaron PENDING por el default de la migración pero no
    // tienen nada que revisar — sin esto, aparecían vacíos en la cola).
    where: { reviewStatus: "PENDING", marks: { some: {} }, ...(branchId ? { branchId } : {}) },
    include: {
      branch: { select: { id: true, code: true, name: true } },
      marks: {
        include: { employee: { select: { id: true, fullName: true, position: true } } },
        orderBy: { employee: { fullName: "asc" } },
      },
    },
    orderBy: [{ date: "desc" }],
  });
  return rollCalls;
}

/**
 * Master confirma (o corrige y confirma) un pase: `corrections` permite
 * cambiar el estado de trabajadores marcados falsamente antes de confirmar —
 * la corrección también ajusta EmployeeAbsence para que la nómina refleje lo
 * REAL, no lo que el cajero marcó.
 */
export async function confirmRollCall(
  rollCallId: string,
  corrections: Array<{ employeeId: string; status: RollCallStatus; notes?: string | null }> = [],
  actorUserId?: string,
) {
  const rollCall = await prisma.attendanceRollCall.findUnique({ where: { id: rollCallId }, include: { marks: true } });
  if (!rollCall) throw new Error("ROLL_CALL_NOT_FOUND");

  const markByEmployee = new Map(rollCall.marks.map((m) => [m.employeeId, m]));
  for (const c of corrections) {
    if (!ROLL_CALL_STATUSES.includes(c.status)) {
      throw new Error(`INVALID_INPUT: status debe ser ${ROLL_CALL_STATUSES.join(", ")}`);
    }
    if (!markByEmployee.has(c.employeeId)) {
      throw new Error("INVALID_INPUT: el empleado no pertenece a este pase");
    }
  }

  for (const c of corrections) {
    await prisma.attendanceMark.update({
      where: { rollCallId_employeeId: { rollCallId, employeeId: c.employeeId } },
      // Editar un pase ya confirmado no debe pisar la hora real de llegada con "ahora".
      data: { status: c.status, notes: c.notes ?? null, arrivalAt: attendedStatus(c.status) ? (markByEmployee.get(c.employeeId)!.arrivalAt ?? new Date()) : null },
    });
    if (attendedStatus(c.status)) {
      await prisma.employeeAbsence.deleteMany({ where: { employeeId: c.employeeId, date: rollCall.date } });
    } else {
      await prisma.employeeAbsence.upsert({
        where: { employeeId_date: { employeeId: c.employeeId, date: rollCall.date } },
        create: { employeeId: c.employeeId, date: rollCall.date, kind: c.status, notes: c.notes ?? null, createdByUserId: actorUserId ?? null },
        update: { kind: c.status, notes: c.notes ?? null },
      });
    }
  }

  const finalMarks = await prisma.attendanceMark.findMany({ where: { rollCallId } });
  const presentCount = finalMarks.filter((m) => attendedStatus(m.status as RollCallStatus)).length;
  const absentCount = finalMarks.length - presentCount;

  const updated = await prisma.attendanceRollCall.update({
    where: { id: rollCallId },
    data: {
      reviewStatus: "CONFIRMED",
      reviewedByUserId: actorUserId ?? null,
      reviewedAt: new Date(),
      presentCount,
      absentCount,
    },
    include: { marks: { include: { employee: { select: { id: true, fullName: true, position: true } } } } },
  });

  await logAuditEvent({
    actorUserId: actorUserId ?? undefined,
    branchId: rollCall.branchId,
    module: "payroll",
    action: "attendance_roll_call.confirmed",
    entityType: "AttendanceRollCall",
    entityId: rollCallId,
    metadataJson: { date: rollCall.date.toISOString().slice(0, 10), corrections: corrections.length, presentCount, absentCount },
  });

  return updated;
}

/**
 * Días de pago que se descuentan por empleado en el mes — alimenta la corrida.
 * Injustificada = 1, familiar enfermo = ½, reposo INSS = 1 desde el 4.º día
 * (absence-pay.ts); los permisos pagados no descuentan.
 */
export async function deductibleAbsenceDaysByEmployee(
  employeeIds: string[],
  year: number,
  month: number,
  /** Solo hasta este día del mes (incluido); sin él, todo el mes. */
  lastDay?: number,
): Promise<Map<string, number>> {
  if (employeeIds.length === 0) return new Map();
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = lastDay ? new Date(Date.UTC(year, month - 1, lastDay + 1)) : new Date(Date.UTC(year, month, 1));
  const out = new Map<string, number>();
  for (const { employeeId, days } of (await deductionByAbsenceId(employeeIds, start, end)).values()) {
    if (days > 0) out.set(employeeId, (out.get(employeeId) ?? 0) + days);
  }
  return out;
}

/**
 * Calendario de asistencia de una sucursal en un mes: una marca por
 * trabajador por día (PRESENT/PRESENT_LATE/JUSTIFIED/UNJUSTIFIED), para
 * pintar el mes con un color por estado — la vista "quién vino cada día"
 * que antes no existía (solo se veía el pase del día en curso).
 */
export async function listAttendanceCalendar(branchId: string, year: number, month: number) {
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 1));
  const marks = await prisma.attendanceMark.findMany({
    where: { rollCall: { branchId, date: { gte: start, lt: end } } },
    include: {
      employee: { select: { id: true, fullName: true, position: true } },
      rollCall: { select: { date: true } },
    },
    orderBy: [{ rollCall: { date: "asc" } }, { employee: { fullName: "asc" } }],
  });
  return marks.map((m) => ({
    rollCallId: m.rollCallId,
    date: m.rollCall.date.toISOString().slice(0, 10),
    employeeId: m.employeeId,
    employeeName: m.employee.fullName,
    position: m.employee.position,
    status: m.status,
    arrivalAt: m.arrivalAt?.toISOString() ?? null,
    departureAt: m.departureAt?.toISOString() ?? null,
    notes: m.notes,
  }));
}
