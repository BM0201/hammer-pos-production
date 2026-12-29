"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarX2, Loader2, Pencil, ShieldCheck, Trash2 } from "lucide-react";
import toast from "react-hot-toast";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { useSession } from "@/lib/client/session";
import { isMasterOrAbove } from "@/modules/rbac/role-routing";
import { money, fmtTimeNumeric, localToday } from "@/lib/format";
import { fmtDateShort, round2 } from "./payroll-calc";
import { ATTENDANCE_STATUS, ATTENDANCE_STATUS_ORDER, PAID_LEAVE_REASONS, absenceNotePlaceholder, type AttendanceStatus } from "@/components/payroll/absence-kinds";

/**
 * Asistencia correlacionada con la nómina (Finanzas › Planilla › Asistencia).
 *
 * Regla: salario diario = mensual ÷ 30. Cada FALTA INJUSTIFICADA es un día de
 * pago menos en la nómina del mes (se descuenta sola al calcular la corrida);
 * las JUSTIFICADAS quedan registradas pero no descuentan. Una falta por
 * empleado por día — registrar de nuevo el mismo día corrige el tipo/nota.
 */

type EmployeeOption = {
  id: string;
  fullName: string;
  isActive: boolean;
  monthlySalary: string;
  payrollEstimate?: { dailyRate?: number } | null;
};

type Absence = {
  id: string;
  employeeId: string;
  date: string;
  kind: AttendanceStatus | string;
  /** Días de pago que descuenta (0, ½ o 1) — misma regla que la nómina. */
  deductDays?: number;
  notes: string | null;
  employee: { id: string; fullName: string; position: string; monthlySalary: string };
};

const kindLabel = (kind: string) => ATTENDANCE_STATUS[kind as AttendanceStatus]?.label ?? kind;

type RollCallMarkStatus = AttendanceStatus;
type RollCallMark = {
  employeeId: string;
  status: RollCallMarkStatus;
  arrivalAt: string | null;
  departureAt?: string | null;
  notes: string | null;
  employee: { id: string; fullName: string; position: string };
};
type PendingRollCall = {
  id: string;
  date: string;
  presentCount: number;
  absentCount: number;
  branch: { id: string; code: string; name: string };
  marks: RollCallMark[];
};

/** El cajero solo marca Presente/Ausente — este detalle lo agrega Master al confirmar. */
const MARK_STATUS_OPTIONS = ATTENDANCE_STATUS_ORDER.map((value) => ({ value, label: ATTENDANCE_STATUS[value].short, color: ATTENDANCE_STATUS[value].color }));

/** "hh:mm am/pm" en hora LOCAL del dispositivo, para la hora de llegada. */
function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  return fmtTimeNumeric(iso);
}

/**
 * Pases de asistencia PENDIENTES de confirmar (solo Master): el cajero pasa
 * lista desde el POS, pero para evitar marcas falsas entre compañeros
 * ("buddy punching") Master debe confirmar o corregir cada pase antes de que
 * quede como definitivo.
 */
function PendingAttendanceReview() {
  const [pending, setPending] = useState<PendingRollCall[]>([]);
  const [loading, setLoading] = useState(true);
  const [overrides, setOverrides] = useState<Record<string, Record<string, RollCallMarkStatus>>>({});
  const [notesOverrides, setNotesOverrides] = useState<Record<string, Record<string, string>>>({});
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiFetch("/api/payroll/attendance/roll-call/pending");
      const data = unwrapApiData(await r.json());
      setPending(Array.isArray(data) ? (data as PendingRollCall[]) : []);
    } catch {
      toast.error("Error al cargar pases pendientes de confirmar");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function statusOf(rollCallId: string, mark: RollCallMark): RollCallMarkStatus {
    return overrides[rollCallId]?.[mark.employeeId] ?? mark.status;
  }

  function notesOf(rollCallId: string, mark: RollCallMark): string {
    return notesOverrides[rollCallId]?.[mark.employeeId] ?? mark.notes ?? "";
  }

  function setOverride(rollCallId: string, employeeId: string, status: RollCallMarkStatus) {
    setOverrides((prev) => ({ ...prev, [rollCallId]: { ...prev[rollCallId], [employeeId]: status } }));
  }

  function setNotesOverride(rollCallId: string, employeeId: string, notes: string) {
    setNotesOverrides((prev) => ({ ...prev, [rollCallId]: { ...prev[rollCallId], [employeeId]: notes } }));
  }

  async function confirm(rollCall: PendingRollCall) {
    setConfirmingId(rollCall.id);
    try {
      const rollCallOverrides = overrides[rollCall.id] ?? {};
      const rollCallNotes = notesOverrides[rollCall.id] ?? {};
      const employeeIds = new Set([...Object.keys(rollCallOverrides), ...Object.keys(rollCallNotes)]);
      const corrections = [...employeeIds]
        .map((employeeId) => {
          const mark = rollCall.marks.find((m) => m.employeeId === employeeId);
          const status = rollCallOverrides[employeeId] ?? mark?.status ?? "PRESENT";
          const notes = rollCallNotes[employeeId] ?? mark?.notes ?? "";
          return { employeeId, status, notes, changed: status !== mark?.status || notes !== (mark?.notes ?? "") };
        })
        .filter((c) => c.changed)
        .map(({ employeeId, status, notes }) => ({ employeeId, status, notes: notes.trim() || undefined }));

      const r = await apiFetch(`/api/payroll/attendance/roll-call/${rollCall.id}/confirm`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ corrections }),
      });
      if (!r.ok) {
        const raw = (await r.json()) as { error?: { message?: string } };
        toast.error(raw?.error?.message ?? "No se pudo confirmar el pase");
        return;
      }
      toast.success(corrections.length > 0 ? "Asistencia confirmada con correcciones" : "Asistencia confirmada");
      await load();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setConfirmingId(null);
    }
  }

  return (
    <div
      className={`hm-module-card p-4 space-y-3 ${
        pending.length > 0 ? "border-[var(--color-warning-200)] bg-[var(--color-warning-50)]/40" : ""
      }`}
    >
      <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
        <ShieldCheck className="h-4 w-4 text-[var(--color-warning-700)]" /> Pendientes de confirmar{pending.length > 0 ? ` (${pending.length})` : ""}
      </h3>
      <p className="text-xs text-[var(--color-text-muted)]">
        El cajero pasa esta lista desde el POS antes de abrir caja. Aquí revisas la hora de llegada de cada quien y
        corriges cualquier marca falsa antes de confirmar — solo Master puede confirmar, para evitar que se marquen
        presentes entre compañeros.
      </p>
      {loading ? (
        <p className="text-xs text-[var(--color-text-muted)] animate-pulse">Cargando…</p>
      ) : pending.length === 0 ? (
        <p className="text-xs text-[var(--color-text-soft)]">Sin pases pendientes — todo lo tomado hoy ya está confirmado.</p>
      ) : (
      <div className="space-y-3">
        {pending.map((rc) => (
          <div key={rc.id} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-[var(--color-text)]">
                {rc.branch.code} — {rc.branch.name} <span className="text-[var(--color-text-muted)]">· {fmtDateShort(rc.date)}</span>
              </p>
              <button
                onClick={() => void confirm(rc)}
                disabled={confirmingId === rc.id}
                className="rounded-lg bg-[var(--btn-primary-bg)] px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[var(--btn-primary-hover)] disabled:opacity-50"
              >
                {confirmingId === rc.id ? "Confirmando…" : "Confirmar asistencia"}
              </button>
            </div>
            <div className="divide-y divide-[var(--color-border)]">
              {rc.marks.map((mark) => {
                const status = statusOf(rc.id, mark);
                const notes = notesOf(rc.id, mark);
                return (
                  <div key={mark.employeeId} className="py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-[var(--color-text)]">{mark.employee.fullName}</p>
                        <p className="text-xs text-[var(--color-text-muted)]">
                          {mark.employee.position}
                          {mark.arrivalAt ? ` · llegó ${fmtTime(mark.arrivalAt)}` : ""}
                          {mark.departureAt ? ` · se retiró ${fmtTime(mark.departureAt)}` : ""}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={`Asistencia de ${mark.employee.fullName}`}>
                        {MARK_STATUS_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={status === opt.value}
                            onClick={() => setOverride(rc.id, mark.employeeId, opt.value)}
                            className={`rounded-lg border px-2 py-1 text-[0.7rem] font-semibold transition-colors ${
                              status === opt.value
                                ? "border-transparent text-white"
                                : "border-[var(--color-border)] bg-[var(--color-surface-alt)] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                            }`}
                            style={status === opt.value ? { background: opt.color } : undefined}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    {ATTENDANCE_STATUS[status].pay && (
                      <p className="mt-1 text-xs text-[var(--color-text-muted)]">{ATTENDANCE_STATUS[status].pay}.</p>
                    )}
                    {status === "JUSTIFIED" && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {PAID_LEAVE_REASONS.map((reason) => (
                          <button
                            key={reason}
                            type="button"
                            onClick={() => setNotesOverride(rc.id, mark.employeeId, reason)}
                            className="rounded-full border border-[var(--color-border)] bg-[var(--color-surface-alt)] px-2.5 py-1 text-[0.7rem] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                          >
                            {reason}
                          </button>
                        ))}
                      </div>
                    )}
                    {status !== "PRESENT" && (
                      <input
                        className="hm-input mt-1.5 w-full rounded-lg text-xs font-normal normal-case"
                        placeholder={status === "PRESENT_LATE" ? "Nota (opcional, ej: llegó 20 min tarde)" : absenceNotePlaceholder(status)}
                        maxLength={300}
                        value={notes}
                        onChange={(e) => setNotesOverride(rc.id, mark.employeeId, e.target.value)}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      )}
    </div>
  );
}

export function AttendancePanel() {
  const sessionState = useSession();
  const isMaster = sessionState.status === "authenticated" &&
    isMasterOrAbove(sessionState.session.roleCode as string, sessionState.session.globalRoles as unknown as string[]);
  const now = new Date();
  const [period, setPeriod] = useState(`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [absences, setAbsences] = useState<Absence[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [form, setForm] = useState({
    employeeId: "",
    date: localToday(),
    kind: "UNJUSTIFIED" as AttendanceStatus,
    notes: "",
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [year, month] = period.split("-").map(Number);
      const [empRes, absRes] = await Promise.all([
        apiFetch("/api/employees"),
        apiFetch(`/api/payroll/absences?year=${year}&month=${month}`),
      ]);
      const empData = unwrapApiData(await empRes.json());
      setEmployees(Array.isArray(empData) ? (empData as EmployeeOption[]) : []);
      const absData = unwrapApiData(await absRes.json()) as { absences?: Absence[]; lates?: Absence[] } | null;
      // Las llegadas tarde van en la misma lista: también se pueden cambiar o quitar.
      setAbsences([...(absData?.absences ?? []), ...(absData?.lates ?? [])].sort((a, b) => b.date.localeCompare(a.date)));
    } catch {
      toast.error("Error al cargar la asistencia");
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => { void load(); }, [load]);

  const dailyRateOf = useCallback((emp: { monthlySalary: string; payrollEstimate?: { dailyRate?: number } | null }) => {
    return emp.payrollEstimate?.dailyRate ?? round2(Number(emp.monthlySalary) / 30);
  }, []);

  const selectedEmployee = employees.find((e) => e.id === form.employeeId) ?? null;

  // Resumen del mes: días que descuenta cada quien (regla de la ley, del API) → cuánto le baja la nómina.
  const summary = useMemo(() => {
    const byEmp = new Map<string, { name: string; days: number; deduction: number }>();
    for (const a of absences) {
      const days = a.deductDays ?? 0;
      if (days <= 0) continue;
      const daily = round2(Number(a.employee.monthlySalary) / 30);
      const prev = byEmp.get(a.employeeId) ?? { name: a.employee.fullName, days: 0, deduction: 0 };
      prev.days += days;
      prev.deduction = round2(prev.deduction + daily * days);
      byEmp.set(a.employeeId, prev);
    }
    return [...byEmp.values()].sort((a, b) => b.deduction - a.deduction);
  }, [absences]);

  async function submit() {
    if (!form.employeeId) {
      toast.error("Selecciona el empleado");
      return;
    }
    setSaving(true);
    try {
      const r = await apiFetch("/api/payroll/absences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, notes: form.notes.trim() || undefined }),
      });
      if (!r.ok) {
        const raw = (await r.json()) as { error?: { message?: string } };
        toast.error(raw?.error?.message ?? "No se pudo guardar la asistencia");
        return;
      }
      toast.success([`${kindLabel(form.kind)} guardado`, ATTENDANCE_STATUS[form.kind].pay].filter(Boolean).join(". ") + ".");
      setForm((f) => ({ ...f, notes: "" }));
      await load();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setSaving(false);
    }
  }

  /** Quitar = dejarlo Presente ese día (sirve igual para una falta y para una llegada tarde). */
  async function remove(a: Absence) {
    setDeletingId(a.id);
    try {
      const r = await apiFetch("/api/payroll/absences", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId: a.employeeId, date: a.date.slice(0, 10), kind: "PRESENT" }),
      });
      if (!r.ok) {
        toast.error("No se pudo quitar");
        return;
      }
      toast.success("Quedó como presente ese día");
      await load();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="space-y-4">
      {/* ── Pendientes de confirmar (solo Master) ── */}
      {isMaster && <PendingAttendanceReview />}

      {/* ── Registro ── */}
      <div className="hm-module-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
            <CalendarX2 className="h-4 w-4 text-[var(--color-danger-600)]" /> Marcar tarde o falta
          </h3>
          <label className="flex items-center gap-2 text-xs text-[var(--color-text-muted)]">
            Mes
            <input type="month" value={period} onChange={(e) => setPeriod(e.target.value)} className="hm-input rounded-lg text-sm" />
          </label>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="grid gap-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            Empleado *
            <select value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })} className="hm-input rounded-lg text-sm font-normal normal-case">
              <option value="">Seleccionar...</option>
              {employees.filter((e) => e.isActive).map((e) => <option key={e.id} value={e.id}>{e.fullName}</option>)}
            </select>
          </label>
          <label className="grid gap-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            Fecha *
            <input type="date" value={form.date} max={localToday()} onChange={(e) => setForm({ ...form, date: e.target.value })} className="hm-input rounded-lg text-sm font-normal normal-case" />
          </label>
          <label className="grid gap-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            Tipo *
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as AttendanceStatus })} className="hm-input rounded-lg text-sm font-normal normal-case">
              {ATTENDANCE_STATUS_ORDER.map((k) => (
                <option key={k} value={k}>{[ATTENDANCE_STATUS[k].label, ATTENDANCE_STATUS[k].pay].filter(Boolean).join(" — ")}</option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            Nota (opcional)
            <input value={form.notes} maxLength={300} onChange={(e) => setForm({ ...form, notes: e.target.value })} className="hm-input rounded-lg text-sm font-normal normal-case" placeholder={absenceNotePlaceholder(form.kind)} />
          </label>
        </div>
        {form.kind === "JUSTIFIED" && (
          <div className="flex flex-wrap gap-1">
            {PAID_LEAVE_REASONS.map((reason) => (
              <button
                key={reason}
                type="button"
                onClick={() => setForm({ ...form, notes: reason })}
                className="rounded-full border border-[var(--color-border)] bg-[var(--color-surface-alt)] px-2.5 py-1 text-[0.7rem] text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
              >
                {reason}
              </button>
            ))}
          </div>
        )}
        {/* La cuenta a la vista: cuánto vale el día de ESTE empleado. */}
        {selectedEmployee && (
          <p className="text-xs text-[var(--color-text-muted)]">
            {selectedEmployee.fullName} gana <strong className="text-[var(--color-text)]">{money(dailyRateOf(selectedEmployee))} por día</strong> (salario ÷ 30).{" "}
            {form.kind === "UNJUSTIFIED" && <>Esta falta le descuenta <strong className="text-[var(--color-danger-600)]">−{money(dailyRateOf(selectedEmployee))}</strong> de la nómina del mes.</>}
            {form.kind === "JUSTIFIED_HALF" && <>Se le descuenta la mitad: <strong className="text-[var(--color-danger-600)]">−{money(round2(dailyRateOf(selectedEmployee) / 2))}</strong>.</>}
            {form.kind === "SICK_LEAVE" && <>Los 3 primeros días del reposo no descuentan; desde el 4.º se descuenta <strong className="text-[var(--color-danger-600)]">−{money(dailyRateOf(selectedEmployee))}</strong> por día, porque los paga el INSS. Registra cada día del reposo.</>}
            {form.kind === "JUSTIFIED" && "Permiso pagado: queda registrado, no descuenta."}
            {form.kind === "PRESENT_LATE" && "Llegó tarde: queda anotado, no descuenta."}
            {form.kind === "PRESENT" && "Presente: quita la falta o la tardanza de ese día."}
          </p>
        )}
        <p className="text-xs text-[var(--color-text-soft)]">Puedes cambiar cualquier día, aunque ya esté confirmado: si ese día ya tiene marca, se reemplaza.</p>
        <button
          onClick={() => void submit()}
          disabled={saving}
          className="flex items-center gap-2 rounded-lg bg-[var(--btn-primary-bg)] px-5 py-2 text-sm font-medium text-white transition-colors hover:bg-[var(--btn-primary-hover)] disabled:opacity-50"
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CalendarX2 className="h-4 w-4" />}
          Guardar
        </button>
      </div>

      {/* ── Resumen del mes (lo que baja la nómina) ── */}
      {summary.length > 0 && (
        <div className="hm-module-card p-4">
          <h4 className="mb-2 text-[0.8125rem] font-bold text-[var(--color-text)]">Impacto en la nómina de este mes</h4>
          <div className="flex flex-wrap gap-2">
            {summary.map((s) => (
              <span key={s.name} className="inline-flex items-center gap-1.5 rounded-full border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] px-3 py-1 text-xs font-semibold text-[var(--color-danger-700)]">
                {s.name}: {s.days} día{s.days !== 1 ? "s" : ""} sin pagar → −{money(s.deduction)}
              </span>
            ))}
          </div>
          <p className="mt-2 text-[0.6875rem] text-[var(--color-text-soft)]">
            El descuento se aplica solo al <strong>Calcular Nómina</strong> del mes (columna Faltas) y cae en la 2ª quincena, como el resto de deducciones.
          </p>
        </div>
      )}

      {/* ── Faltas del mes ── */}
      <div className="hm-module-card">
        <div className="border-b border-[var(--color-border)] px-4 py-3">
          <h4 className="text-[0.8125rem] font-bold text-[var(--color-text)]">Tardes y faltas · {period}</h4>
        </div>
        {loading ? (
          <p className="px-4 py-4 text-xs text-[var(--color-text-muted)] animate-pulse">Cargando…</p>
        ) : absences.length === 0 ? (
          <p className="px-4 py-6 text-center text-xs text-[var(--color-text-muted)]">Sin tardes ni faltas este mes — asistencia perfecta.</p>
        ) : (
          <div className="divide-y divide-[var(--color-border)]">
            {absences.map((a) => (
              <div key={a.id} className="flex items-center gap-3 px-4 py-2.5">
                <span
                  className={`shrink-0 rounded border px-1.5 py-0.5 text-[0.65rem] font-semibold ${
                    a.kind === "UNJUSTIFIED"
                      ? "border-[var(--color-danger-200)] bg-[var(--color-danger-50)] text-[var(--color-danger-700)]"
                      : "border-[var(--color-border)] bg-[var(--color-surface-alt)] text-[var(--color-text-muted)]"
                  }`}
                >
                  {kindLabel(a.kind)}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-[var(--color-text)]">
                    {a.employee.fullName} <span className="text-[var(--color-text-muted)]">· {fmtDateShort(a.date)}</span>
                  </p>
                  {a.notes && <p className="truncate text-xs text-[var(--color-text-muted)]">{a.notes}</p>}
                </div>
                {(a.deductDays ?? 0) > 0 && (
                  <span className="shrink-0 font-mono text-sm font-semibold text-[var(--color-danger-600)]">
                    −{money(round2((Number(a.employee.monthlySalary) / 30) * (a.deductDays ?? 0)))}
                  </span>
                )}
                <button
                  onClick={() => { setForm({ employeeId: a.employeeId, date: a.date.slice(0, 10), kind: a.kind as AttendanceStatus, notes: a.notes ?? "" }); window.scrollTo({ top: 0, behavior: "smooth" }); }}
                  className="hm-icon-btn"
                  title="Cambiar"
                  aria-label={`Cambiar la marca de ${a.employee.fullName}`}
                >
                  <Pencil className="h-4 w-4" />
                </button>
                <button
                  onClick={() => void remove(a)}
                  disabled={deletingId === a.id}
                  className="hm-icon-btn text-[var(--color-danger-600)] disabled:opacity-50"
                  title="Quitar (dejarlo presente)"
                  aria-label={`Quitar la marca de ${a.employee.fullName}`}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
