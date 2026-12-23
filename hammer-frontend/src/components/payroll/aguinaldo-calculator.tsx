"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import toast from "react-hot-toast";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money, localToday } from "@/lib/format";
import { aguinaldoBreakdown, diffYearsMonthsDays, fmtDateShort } from "@/components/finance/payroll-calc";

/**
 * Calculadora de aguinaldo (décimo tercer mes) — mismos campos y fórmula que
 * delepesoasuspesos.com/calcular-aguinaldo-nicaragua, más la lista de los
 * empleados registrados con su aguinaldo a la fecha de corte.
 */

type Employee = {
  id: string;
  fullName: string;
  monthlySalary: string;
  startDate: string;
  isActive: boolean;
  lastLiquidationAt?: string | null;
  branch: { code: string };
  payrollEstimate?: { vacationDaysBalance?: number } | null;
};

type Payment = { id: string; employeeId: string; kind: "ADELANTO" | "PAGO"; amount: string; date: string; notes: string | null };
type Loan = { id: string; employeeId: string; outstandingBalance: string; installmentAmount: string | null; issuedAt: string; notes: string | null };
type Form = { employeeId: string; mode: "aguinaldo" | "vacaciones"; kind: "ADELANTO" | "PAGO"; amount: string; days: string; date: string; notes: string };

function errorText(payload: unknown, fallback: string) {
  const p = payload as { error?: { message?: string } | string; message?: string } | null;
  return (typeof p?.error === "string" ? p.error : p?.error?.message) ?? p?.message ?? fallback;
}

const VARIABLE_MONTHS = ["Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre"];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const ymdText = (y: number, m: number, d: number) =>
  `${plural(y, "año", "años")}, ${plural(m, "mes", "meses")}, ${plural(d, "día", "días")}`;
const periodText = (m: number, d: number) => (m === 12 ? "Año completo" : `${plural(m, "mes", "meses")}, ${plural(d, "día", "días")}`);
const nextDay = (d: Date) => new Date(d.getTime() + 86_400_000);
// Desde la última liquidación (si se recontrató) — igual que el backend.
const anchorOf = (e: Employee) => e.lastLiquidationAt ?? e.startDate;

export function AguinaldoCalculator({ employees }: { employees: Employee[] }) {
  const [cutoff, setCutoff] = useState(`${new Date().getFullYear()}-11-30`);
  const [employeeId, setEmployeeId] = useState("");
  const [salaryType, setSalaryType] = useState<"fijo" | "variable">("fijo");
  const [salary, setSalary] = useState("");
  const [variable, setVariable] = useState<string[]>(["", "", "", "", "", ""]);
  const [startDate, setStartDate] = useState("");

  // Copia propia para refrescar el saldo de vacaciones después de pagarlas.
  const [freshEmployees, setFreshEmployees] = useState<Employee[] | null>(null);
  const list = freshEmployees ?? employees;
  const active = useMemo(() => list.filter((e) => e.isActive), [list]);

  // Período = año del corte (30-nov); un corte en diciembre ya es del período siguiente.
  const periodYear = Number(cutoff.slice(0, 4)) + (cutoff.slice(5, 7) === "12" ? 1 : 0);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  // Lo que debe cada trabajador (préstamos y adelantos de pago activos). Solo se muestra: se cobra en planilla.
  const [loans, setLoans] = useState<Loan[]>([]);
  useEffect(() => {
    apiFetch("/api/payroll/loans?status=ACTIVE")
      .then(async (r) => (r.ok ? unwrapApiData(await r.json()) : null))
      .then((d) => setLoans(Array.isArray(d) ? (d as Loan[]) : []))
      .catch(() => {});
  }, []);
  const [saving, setSaving] = useState(false);

  const loadPayments = useCallback(async () => {
    if (!Number.isInteger(periodYear)) return;
    const r = await apiFetch(`/api/payroll/aguinaldo-payments?periodYear=${periodYear}`).catch(() => null);
    const data = r?.ok ? (unwrapApiData(await r.json()) as { payments?: Payment[] } | null) : null;
    setPayments(data?.payments ?? []);
  }, [periodYear]);
  useEffect(() => {
    void loadPayments();
  }, [loadPayments]);

  async function save() {
    if (!form) return;
    const isVac = form.mode === "vacaciones";
    const value = Number(isVac ? form.days : form.amount);
    if (!Number.isFinite(value) || value <= 0) {
      toast.error(isVac ? "Pon los días a pagar" : "Pon el monto");
      return;
    }
    setSaving(true);
    try {
      const r = await apiFetch(isVac ? "/api/payroll/vacation-entries" : "/api/payroll/aguinaldo-payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          isVac
            ? { employeeId: form.employeeId, date: form.date, days: value, kind: "PAGADAS", notes: form.notes || undefined }
            : { employeeId: form.employeeId, periodYear, kind: form.kind, amount: value, date: form.date, notes: form.notes || undefined },
        ),
      });
      if (!r.ok) {
        toast.error(errorText(await r.json().catch(() => null), "No se pudo guardar"));
        return;
      }
      toast.success(isVac ? "Vacaciones pagadas registradas" : form.kind === "ADELANTO" ? "Adelanto registrado" : "Pago registrado");
      setForm(null);
      if (isVac) {
        const er = await apiFetch("/api/employees").catch(() => null);
        const ed = er?.ok ? unwrapApiData(await er.json()) : null;
        if (Array.isArray(ed)) setFreshEmployees(ed as Employee[]);
      } else {
        await loadPayments();
      }
    } catch {
      toast.error("Error de conexión");
    } finally {
      setSaving(false);
    }
  }

  async function removePayment(p: Payment) {
    if (!window.confirm(`¿Quitar ${p.kind === "ADELANTO" ? "el adelanto" : "el pago"} de ${money(p.amount)}?`)) return;
    const r = await apiFetch(`/api/payroll/aguinaldo-payments/${p.id}`, { method: "DELETE" }).catch(() => null);
    if (!r?.ok) {
      toast.error("No se pudo quitar");
      return;
    }
    toast.success("Quitado");
    await loadPayments();
  }
  const cutDate = new Date(cutoff);
  const cutOk = !isNaN(cutDate.getTime());

  const usedSalary = salaryType === "fijo" ? Number(salary) || 0 : Math.max(0, ...variable.map((v) => Number(v) || 0));
  const manual = cutOk && startDate ? aguinaldoBreakdown(usedSalary, startDate, cutDate) : null;
  const seniority = manual ? diffYearsMonthsDays(startDate, nextDay(cutDate)) : null;

  const rows = useMemo(() => {
    const at = new Date(cutoff);
    if (isNaN(at.getTime())) return [];
    return active.map((e) => {
      const b = aguinaldoBreakdown(Number(e.monthlySalary) || 0, anchorOf(e), at);
      // Igual que la liquidación: lo pagado de este período desde la última liquidación.
      const mine = payments.filter((p) => p.employeeId === e.id && new Date(p.date) >= new Date(anchorOf(e)));
      const paid = mine.reduce((s, p) => s + Number(p.amount), 0);
      const debts = loans.filter((l) => l.employeeId === e.id && Number(l.outstandingBalance) > 0);
      const owed = debts.reduce((s, l) => s + Number(l.outstandingBalance), 0);
      // Art. 93 CT: la parte proporcional es para quien lleva más de un mes.
      const worked = diffYearsMonthsDays(anchorOf(e), nextDay(at));
      const underMonth = b.amount > 0 && worked.years === 0 && worked.months === 0;
      return { e, b, mine, paid, pending: Math.max(0, Math.round((b.amount - paid) * 100) / 100), debts, owed, underMonth };
    });
  }, [active, cutoff, payments, loans]);
  // Art. 95 CT: pasado el 10-dic, cada día de atraso suma un día de salario.
  const lateDays = Math.max(0, Math.floor((Date.parse(localToday()) - Date.UTC(periodYear, 11, 10)) / 86_400_000));
  const totalOwed = rows.reduce((s, r) => s + r.owed, 0);
  const total = rows.reduce((s, r) => s + r.b.amount, 0);
  const totalPaid = rows.reduce((s, r) => s + r.paid, 0);
  const totalPending = rows.reduce((s, r) => s + r.pending, 0);
  const open = (employeeId: string, mode: Form["mode"], kind: Form["kind"], amount = "", days = "") =>
    setForm({ employeeId, mode, kind, amount, days, date: localToday(), notes: "" });

  function pickEmployee(id: string) {
    setEmployeeId(id);
    const e = list.find((x) => x.id === id);
    if (!e) return;
    setSalaryType("fijo");
    setSalary(String(Number(e.monthlySalary) || 0));
    setStartDate(anchorOf(e).slice(0, 10));
  }

  return (
    <div className="space-y-4">
      <div className="hm-module-card overflow-x-auto">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border)] px-4 py-3">
          <h3 className="text-sm font-bold text-[var(--color-text)]">Pagar aguinaldo {periodYear} y vacaciones</h3>
          <label className="flex items-center gap-2 whitespace-nowrap text-xs text-[var(--color-text-secondary)]">
            Fecha de corte
            <input type="date" className="hm-input rounded-lg text-sm" value={cutoff} onChange={(e) => setCutoff(e.target.value)} />
          </label>
          <p className="w-full text-[0.75rem] text-[var(--color-text-soft)]">
            Solo anota lo que pagaste; no saca dinero de caja ni del banco. Si después se liquida, se descuenta lo ya pagado. «Debe» son sus
            adelantos de pago y préstamos sin terminar de pagar: se cobran en la planilla, aquí solo se muestran.
          </p>
        </div>
        <table className="hm-table w-full">
          <thead>
            <tr>
              <th className="text-left">Empleado</th>
              <th className="text-left">Tiempo que cuenta</th>
              <th className="text-right">Aguinaldo</th>
              <th className="text-right">Ya pagado</th>
              <th className="text-right">Falta</th>
              <th className="text-right">Debe</th>
              <th className="text-right">Vacaciones</th>
              <th className="text-right">Acciones</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ e, b, mine, paid, pending, debts, owed, underMonth }) => {
              const vacDays = Math.max(0, e.payrollEstimate?.vacationDaysBalance ?? 0);
              const daySalary = (Number(e.monthlySalary) || 0) / 30;
              const editing = form?.employeeId === e.id ? form : null;
              return (
                <Fragment key={e.id}>
                  <tr>
                    <td>
                      <div className="font-medium">{e.fullName}</div>
                      <div className="text-[0.75rem] text-[var(--color-text-soft)]">
                        {e.branch.code} · {money(e.monthlySalary)} · desde {fmtDateShort(b.from.toISOString())}
                      </div>
                    </td>
                    <td>
                      {periodText(b.months, b.days)}
                      {underMonth && <div className="text-[0.75rem] text-[var(--color-text-soft)]">Menos de 1 mes: la ley no obliga a pagarlo</div>}
                    </td>
                    <td className="text-right font-mono">{money(b.amount)}</td>
                    <td className="text-right font-mono">{paid > 0 ? money(paid) : "—"}</td>
                    <td className="text-right font-mono font-semibold">
                      {pending > 0 ? money(pending) : b.amount > 0 ? <span className="text-[var(--color-success-700)]">Pagado ✓</span> : "—"}
                      {pending > 0 && lateDays > 0 && !underMonth && (
                        <div className="whitespace-nowrap text-[0.75rem] font-normal text-[var(--color-danger-600)]">
                          + {money(lateDays * daySalary)} por {plural(lateDays, "día", "días")} de atraso
                        </div>
                      )}
                    </td>
                    <td className="text-right font-mono">
                      {owed > 0 ? <span className="text-[var(--color-danger-600)]">{money(owed)}</span> : "—"}
                    </td>
                    <td className="text-right">
                      <div className="font-mono">{vacDays.toLocaleString("es-NI", { maximumFractionDigits: 1 })} días</div>
                      <div className="font-mono text-[0.75rem] text-[var(--color-text-soft)]">{money(vacDays * daySalary)}</div>
                    </td>
                    <td className="text-right">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <button type="button" className="hm-btn hm-btn-secondary hm-btn-sm" onClick={() => open(e.id, "aguinaldo", "ADELANTO")}>
                          Adelanto
                        </button>
                        <button
                          type="button"
                          className="hm-btn hm-btn-primary hm-btn-sm disabled:opacity-40"
                          disabled={pending <= 0}
                          onClick={() => open(e.id, "aguinaldo", "PAGO", pending.toFixed(2))}
                        >
                          Pagar
                        </button>
                        <button
                          type="button"
                          className="hm-btn hm-btn-secondary hm-btn-sm disabled:opacity-40"
                          disabled={vacDays <= 0}
                          onClick={() => open(e.id, "vacaciones", "PAGO", "", String(Math.round(vacDays * 100) / 100))}
                        >
                          Vacaciones
                        </button>
                      </div>
                    </td>
                  </tr>
                  {(editing || mine.length > 0 || debts.length > 0) && (
                    <tr>
                      <td colSpan={8} className="bg-[var(--color-surface-alt)]">
                        {(mine.length > 0 || debts.length > 0) && (
                          <ul className="flex flex-wrap gap-2 text-xs">
                            {/* Sin cuota = adelanto de pago (la planilla lo descuenta completo en el próximo pago); con cuota = préstamo. */}
                            {debts.map((l) => (
                              <li key={l.id} className="flex items-center gap-1.5 rounded-full border border-[var(--color-danger-600)] px-2.5 py-1">
                                <b>{l.installmentAmount ? "Préstamo" : "Adelanto de pago"}</b> {fmtDateShort(l.issuedAt)} · debe{" "}
                                <b className="font-mono">{money(l.outstandingBalance)}</b>
                                {l.installmentAmount && <span className="text-[var(--color-text-soft)]">· cuota {money(l.installmentAmount)}</span>}
                                {l.notes && <span className="text-[var(--color-text-soft)]">· {l.notes.replace(/^Solicitud aprobada: /, "")}</span>}
                              </li>
                            ))}
                            {mine.map((p) => (
                              <li key={p.id} className="flex items-center gap-1.5 rounded-full border border-[var(--color-border)] px-2.5 py-1">
                                {p.kind === "ADELANTO" ? "Adelanto de aguinaldo" : "Pago de aguinaldo"} {fmtDateShort(p.date)} · <b className="font-mono">{money(p.amount)}</b>
                                {p.notes && <span className="text-[var(--color-text-soft)]">· {p.notes}</span>}
                                <button
                                  type="button"
                                  className="ml-1 text-[var(--color-text-soft)] hover:text-[var(--color-danger-600)]"
                                  aria-label="Quitar este pago"
                                  onClick={() => void removePayment(p)}
                                >
                                  ✕
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                        {editing && (
                          <div className={`flex flex-wrap items-end gap-3 ${mine.length > 0 || debts.length > 0 ? "mt-3" : ""}`}>
                            <div className="text-sm font-semibold">
                              {editing.mode === "vacaciones" ? "Pagar vacaciones" : editing.kind === "ADELANTO" ? "Adelanto de aguinaldo" : "Pagar aguinaldo"}
                            </div>
                            {editing.mode === "vacaciones" ? (
                              <label className="text-xs text-[var(--color-text-secondary)]">
                                Días a pagar (tiene {vacDays.toLocaleString("es-NI", { maximumFractionDigits: 1 })})
                                <input
                                  className="hm-input mt-1 block w-28 rounded-lg text-sm"
                                  inputMode="decimal"
                                  value={editing.days}
                                  onChange={(ev) => setForm({ ...editing, days: ev.target.value })}
                                />
                              </label>
                            ) : (
                              <label className="text-xs text-[var(--color-text-secondary)]">
                                Monto (C$)
                                <input
                                  className="hm-input mt-1 block w-32 rounded-lg text-sm"
                                  inputMode="decimal"
                                  value={editing.amount}
                                  onChange={(ev) => setForm({ ...editing, amount: ev.target.value })}
                                  placeholder="0.00"
                                  autoFocus
                                />
                              </label>
                            )}
                            <label className="text-xs text-[var(--color-text-secondary)]">
                              Fecha
                              <input
                                type="date"
                                className="hm-input mt-1 block rounded-lg text-sm"
                                value={editing.date}
                                max={localToday()}
                                onChange={(ev) => setForm({ ...editing, date: ev.target.value })}
                              />
                            </label>
                            <label className="min-w-40 flex-1 text-xs text-[var(--color-text-secondary)]">
                              Nota (opcional)
                              <input
                                className="hm-input mt-1 block w-full rounded-lg text-sm"
                                value={editing.notes}
                                maxLength={300}
                                onChange={(ev) => setForm({ ...editing, notes: ev.target.value })}
                              />
                            </label>
                            <div className="flex gap-2">
                              <button type="button" className="hm-btn hm-btn-secondary hm-btn-sm" onClick={() => setForm(null)}>
                                Cancelar
                              </button>
                              <button type="button" className="hm-btn hm-btn-primary hm-btn-sm" disabled={saving} onClick={() => void save()}>
                                {saving ? "Guardando…" : "Guardar"}
                              </button>
                            </div>
                            {editing.mode === "vacaciones" && (
                              <p className="w-full text-[0.75rem] text-[var(--color-text-soft)]">
                                Son {money((Number(editing.days) || 0) * daySalary)} (salario ÷ 30 por día). Se pagan como salario: llevan INSS e IR. Bajan el saldo de días.
                              </p>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="text-center text-[var(--color-text-soft)]">Sin empleados activos.</td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={2} className="text-right font-bold">Total ({rows.length} empleados)</td>
              <td className="text-right font-mono font-bold">{money(total)}</td>
              <td className="text-right font-mono font-bold">{money(totalPaid)}</td>
              <td className="text-right font-mono font-bold text-[var(--color-success-700)]">{money(totalPending)}</td>
              <td className="text-right font-mono font-bold text-[var(--color-danger-600)]">{totalOwed > 0 ? money(totalOwed) : "—"}</td>
              <td colSpan={2} />
            </tr>
          </tfoot>
        </table>
      </div>

      <details className="hm-module-card p-4">
        <summary className="mb-3 cursor-pointer text-sm font-bold text-[var(--color-text)]">Calculadora: probar con otro salario o fecha de inicio</summary>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-sm text-[var(--color-text-secondary)]">
            Empleado registrado (opcional)
            <select className="hm-input mt-1 w-full rounded-lg text-sm" value={employeeId} onChange={(e) => pickEmployee(e.target.value)}>
              <option value="">— Escribir a mano —</option>
              {active.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.fullName} ({e.branch.code})
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm text-[var(--color-text-secondary)]">
            Tipo de salario
            <select
              className="hm-input mt-1 w-full rounded-lg text-sm"
              value={salaryType}
              onChange={(e) => setSalaryType(e.target.value as "fijo" | "variable")}
            >
              <option value="fijo">Fijo</option>
              <option value="variable">Variable</option>
            </select>
          </label>
          {salaryType === "fijo" ? (
            <label className="text-sm text-[var(--color-text-secondary)]">
              Salario mensual (C$)
              <input
                className="hm-input mt-1 w-full rounded-lg text-sm"
                inputMode="decimal"
                value={salary}
                onChange={(e) => setSalary(e.target.value)}
                placeholder="0.00"
              />
            </label>
          ) : (
            <div className="grid grid-cols-3 gap-2 sm:col-span-2 lg:col-span-3">
              {VARIABLE_MONTHS.map((m, i) => (
                <label key={m} className="text-sm text-[var(--color-text-secondary)]">
                  {m}
                  <input
                    className="hm-input mt-1 w-full rounded-lg text-sm"
                    inputMode="decimal"
                    value={variable[i]}
                    onChange={(e) => setVariable((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
                    placeholder="0.00"
                  />
                </label>
              ))}
            </div>
          )}
          <label className="text-sm text-[var(--color-text-secondary)]">
            Fecha de inicio de labores
            <input type="date" className="hm-input mt-1 w-full rounded-lg text-sm" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </label>
        </div>

        {manual && seniority && (
          <div className="mt-4 grid gap-2 rounded-lg bg-[var(--color-surface-alt)] p-3 text-sm sm:grid-cols-2">
            <div>Antigüedad: <b>{ymdText(seniority.years, seniority.months, seniority.days)}</b></div>
            <div>
              Tiempo que cuenta: <b>{periodText(manual.months, manual.days)}</b>{" "}
              <span className="text-[var(--color-text-soft)]">(desde {fmtDateShort(manual.from.toISOString())})</span>
            </div>
            <div>
              Salario usado: <b>{money(usedSalary)}</b>
              {salaryType === "variable" && <span className="text-[var(--color-text-soft)]"> (el más alto de junio a noviembre, sin horas extras)</span>}
            </div>
            <div className="text-base">
              Aguinaldo: <b className="font-mono text-[var(--color-success-700)]">{money(manual.amount)}</b>
            </div>
          </div>
        )}

        <ul className="mt-3 list-disc space-y-0.5 pl-5 text-[0.75rem] text-[var(--color-text-soft)]">
          <li>Se calcula del 1 de diciembre del año anterior al 30 de noviembre. Año completo = un salario; si no, salario ÷ 12 por mes y ÷ 360 por día.</li>
          <li>Tiene derecho todo trabajador con más de 1 mes laborado al 30 de noviembre, aunque no tenga contrato (Art. 93).</li>
          <li>Se paga con el último salario mensual. Si gana por comisión, obra o destajo: el mes más alto de los últimos seis. Comisiones e incentivos cuentan; las horas extras no (Arts. 84 y 94).</li>
          <li>No se rebaja por vacaciones, permisos, faltas justificadas, feriados ni reposos del INSS: todo eso cuenta como tiempo trabajado (Art. 96).</li>
          <li>Trabajadores del hogar con dormida adentro: 50% adicional (aguinaldo y medio).</li>
          <li>No lleva deducción de INSS ni IR; solo se puede deducir la pensión de alimentos (Art. 97).</li>
          <li>Se paga a más tardar el 10 de diciembre, o a los 10 días de terminar el contrato. Cada día de atraso suma un día de salario (Art. 95).</li>
        </ul>
      </details>
    </div>
  );
}
