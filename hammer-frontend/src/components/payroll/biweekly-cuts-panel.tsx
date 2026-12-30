"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CalendarClock,
  Loader2,
  RefreshCw,
  Wallet,
  Building2,
  CheckCircle2,
} from "lucide-react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money } from "@/lib/format";
import toast from "react-hot-toast";

/**
 * Cortes por quincena — lo que falta pagar de cada quincena (planillas POSTED de
 * todas las sucursales), un corte por mes, con lo que se le descontó a cada
 * trabajador. Lee GET /api/payroll/disbursements y paga un corte con
 * POST /api/payroll/disbursements/pay-pending.
 */

type Period = "FIRST_HALF" | "SECOND_HALF";
type Num = number | string | null;

type PendingDisbursement = {
  id: string;
  branchId: string;
  period: Period;
  amount: string;
  status: "PENDING" | "PAID";
  scheduledDate: string;
  employee: { id: string; fullName: string; position: string };
  payrollRun: { id: string; year: number; month: number; status: string };
  payrollLine?: {
    grossSalary: Num; inssLaboral: Num; ir: Num; loanDeductions: Num;
    firstHalfDeductions: Num; firstHalfAbsence: Num; absenceDeduction: Num; otherDeductions: Num;
  } | null;
};

type Branch = { id: string; code: string; name: string };

const PERIOD_LABEL: Record<Period, string> = {
  FIRST_HALF: "1ª quincena",
  SECOND_HALF: "2ª quincena",
};

const MONTHS_ES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Fecha real programada (respeta el último día real del mes, no un fijo "día 30"). */
function fmtScheduled(iso: string) {
  const d = new Date(iso);
  return d.toLocaleDateString("es-NI", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/**
 * Qué se le quitó al medio salario en esta quincena. Misma regla que
 * biweekly-split.ts del API: adelantos y faltas del 1 al 15 salen de la 1ª;
 * INSS, IR y lo demás salen de la 2ª. "A pagar" siempre es el monto guardado;
 * lo que no explican esas columnas (mes incompleto con la 1ª ya pagada entera) va en `other`.
 */
function cutBreakdown(d: Pick<PendingDisbursement, "period" | "payrollLine" | "amount">) {
  const l = d.payrollLine;
  if (!l) return null;
  const n = (v: Num) => Number(v ?? 0);
  const first = d.period === "FIRST_HALF";
  const half = Math.round(n(l.grossSalary) * 50) / 100;
  const inss = first ? 0 : n(l.inssLaboral) + n(l.ir);
  const loans = first ? n(l.firstHalfDeductions) : n(l.loanDeductions) - n(l.firstHalfDeductions) + n(l.otherDeductions);
  const absences = first ? n(l.firstHalfAbsence) : n(l.absenceDeduction) - n(l.firstHalfAbsence);
  return { half, inss, loans, absences, other: Math.round((half - inss - loans - absences - n(d.amount)) * 100) / 100 };
}

const minus = (v: number) => (v > 0.004 ? `− ${money(v)}` : "—");

export function BiweeklyCutsPanel() {
  const [branches, setBranches] = useState<Branch[]>([]);
  const [selectedBranch, setSelectedBranch] = useState("");
  const [items, setItems] = useState<PendingDisbursement[]>([]);
  const [loading, setLoading] = useState(false);
  const [payingKey, setPayingKey] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/branches")
      .then((r) => r.json())
      .then((j) => {
        const data = unwrapApiData(j);
        setBranches(Array.isArray(data) ? data : []);
      })
      .catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (selectedBranch) params.set("branchId", selectedBranch);
      const q = params.toString();
      const r = await apiFetch(`/api/payroll/disbursements${q ? `?${q}` : ""}`);
      const data = unwrapApiData(await r.json());
      setItems(Array.isArray(data) ? (data as PendingDisbursement[]) : []);
    } catch {
      toast.error("Error al cargar las quincenas pendientes");
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [selectedBranch]);

  useEffect(() => { load(); }, [load]);

  const branchLabel = useCallback(
    (id: string) => branches.find((b) => b.id === id)?.code ?? id,
    [branches],
  );

  /** Un corte por mes y quincena: una quincena vieja no se suma a la que toca hoy. */
  const cuts = useMemo(() => {
    const map = new Map<string, { key: string; year: number; month: number; period: Period; scheduledDate: string; total: number; count: number; byBranch: Map<string, { total: number; count: number }> }>();
    for (const d of items) {
      const key = `${d.payrollRun.year}-${d.payrollRun.month}-${d.period}`;
      const g = map.get(key) ?? { key, year: d.payrollRun.year, month: d.payrollRun.month, period: d.period, scheduledDate: d.scheduledDate, total: 0, count: 0, byBranch: new Map() };
      const amt = Number(d.amount);
      g.total += amt;
      g.count += 1;
      const b = g.byBranch.get(d.branchId) ?? { total: 0, count: 0 };
      b.total += amt;
      b.count += 1;
      g.byBranch.set(d.branchId, b);
      map.set(key, g);
    }
    // El más reciente primero: es el que toca pagar.
    return [...map.values()].sort((a, b) => b.scheduledDate.localeCompare(a.scheduledDate));
  }, [items]);

  const grandTotal = useMemo(() => items.reduce((s, d) => s + Number(d.amount), 0), [items]);

  const handlePay = async (cut: { key: string; year: number; month: number; period: Period }) => {
    setPayingKey(cut.key);
    const label = `${PERIOD_LABEL[cut.period]} de ${MONTHS_ES[(cut.month - 1) % 12]}`;
    try {
      const r = await apiFetch("/api/payroll/disbursements/pay-pending", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ period: cut.period, year: cut.year, month: cut.month, branchId: selectedBranch || undefined }),
      });
      const raw = await r.json();
      if (!r.ok) {
        toast.error((raw?.error?.message ?? raw?.error ?? "Error al procesar el corte") as string);
        return;
      }
      const data = unwrapApiData(raw) as {
        paid: number;
        cashSync: Array<{ branchId: string; applied: boolean; reason?: string }>;
      };
      if (data.paid === 0) {
        toast("No había quincenas pendientes para procesar.", { icon: "ℹ️" });
      } else {
        const applied = (data.cashSync ?? []).filter((c) => c.applied).map((c) => branchLabel(c.branchId));
        const pending = (data.cashSync ?? []).filter((c) => !c.applied).map((c) => branchLabel(c.branchId));
        let detail = "";
        if (applied.length) detail += ` Descontado de caja en: ${applied.join(", ")}.`;
        if (pending.length) detail += ` Pendiente de aplicar al abrir caja en: ${pending.join(", ")}.`;
        toast.success(`${label}: ${data.paid} pago(s).${detail}`);
      }
      await load();
    } catch {
      toast.error("Error de conexión al procesar el corte");
    } finally {
      setPayingKey(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Encabezado + filtro */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-lg font-semibold" style={{ color: "var(--color-text)" }}>
            <CalendarClock className="h-5 w-5" /> Cortes quincenales
          </h3>
          <p className="text-sm" style={{ color: "var(--color-text-muted)" }}>
            Lo que falta pagar de cada quincena, con lo que se le descontó a cada trabajador.
          </p>
        </div>
        <div className="flex items-end gap-2">
          <label className="flex flex-col gap-1 text-xs" style={{ color: "var(--color-text-muted)" }}>
            Sucursal
            <select
              value={selectedBranch}
              onChange={(e) => setSelectedBranch(e.target.value)}
              className="rounded-md px-3 py-2 text-sm"
              style={{ background: "var(--color-surface)", border: "0.5px solid var(--color-border)", color: "var(--color-text)" }}
            >
              <option value="">Todas</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
              ))}
            </select>
          </label>
          <button
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md px-3 py-2 text-sm font-medium"
            style={{ background: "var(--color-surface-alt)", border: "0.5px solid var(--color-border)", color: "var(--color-text)" }}
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Actualizar
          </button>
        </div>
      </div>

      {/* Total global */}
      <div className="rounded-xl p-4" style={{ background: "var(--color-surface-raised)", border: "0.5px solid var(--color-border)" }}>
        <div className="flex items-center gap-2 text-xs uppercase tracking-wider" style={{ color: "var(--color-text-muted)" }}>
          <Wallet className="h-4 w-4" /> Total pendiente de pagar
        </div>
        <div className="mt-1 text-2xl font-bold" style={{ color: grandTotal > 0 ? "var(--color-warning-600, #d97706)" : "var(--color-text)" }}>
          {money(grandTotal)}
        </div>
        <div className="text-xs" style={{ color: "var(--color-text-muted)" }}>
          {items.length} pago(s) pendiente(s){cuts.length > 1 ? ` en ${cuts.length} cortes` : ""}
        </div>
      </div>

      {/* Un corte por mes y quincena */}
      <div className="grid gap-4 lg:grid-cols-2">
        {cuts.map((cut) => {
          const isPaying = payingKey === cut.key;
          const overdue = Date.now() - new Date(cut.scheduledDate).getTime() > WEEK_MS;
          return (
            <div key={cut.key} className="rounded-xl p-4 space-y-3" style={{ background: "var(--color-surface)", border: "0.5px solid var(--color-border)" }}>
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-semibold" style={{ color: "var(--color-text)" }}>
                    {PERIOD_LABEL[cut.period]} · {MONTHS_ES[(cut.month - 1) % 12]} {cut.year}
                  </div>
                  <div className="text-xs" style={{ color: overdue ? "var(--color-danger-600)" : "var(--color-text-muted)" }}>
                    {overdue ? "Atrasada · tocaba el " : "Toca el "}{fmtScheduled(cut.scheduledDate)}
                  </div>
                </div>
                <div className="text-lg font-bold" style={{ color: "var(--color-text)" }}>{money(cut.total)}</div>
              </div>

              <div className="space-y-1.5">
                {[...cut.byBranch.entries()].map(([bId, v]) => (
                  <div key={bId} className="flex items-center justify-between rounded-md px-2.5 py-1.5 text-sm"
                    style={{ background: "var(--color-surface-alt)" }}>
                    <span className="flex items-center gap-1.5" style={{ color: "var(--color-text-secondary)" }}>
                      <Building2 className="h-3.5 w-3.5" /> {branchLabel(bId)}
                      <span style={{ color: "var(--color-text-muted)" }}>· {v.count} empleado(s)</span>
                    </span>
                    <span className="tabular-nums" style={{ color: "var(--color-text)" }}>{money(v.total)}</span>
                  </div>
                ))}
              </div>

              <button
                onClick={() => handlePay(cut)}
                disabled={payingKey !== null || loading}
                className="w-full inline-flex items-center justify-center gap-2 rounded-md px-4 py-2.5 text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ background: "var(--color-master-600, #2563eb)", color: "#fff" }}
              >
                {isPaying ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wallet className="h-4 w-4" />}
                {isPaying ? "Procesando…" : `Procesar corte · ${money(cut.total)}`}
              </button>
            </div>
          );
        })}
      </div>

      {/* Detalle: medio salario menos lo descontado = a pagar */}
      {items.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-[var(--color-border)]">
          <table className="hm-sheet-table w-full">
            <thead>
              <tr>
                <th className="text-left">Empleado</th>
                <th className="text-left">Sucursal</th>
                <th className="text-left">Quincena</th>
                <th className="text-right">Medio salario</th>
                <th className="text-right" title="INSS e IR se cobran una vez al mes, completos en la 2ª quincena">INSS</th>
                <th className="text-right" title="Adelantos de pago y cuotas de préstamos de esta quincena">Adelantos y préstamos</th>
                <th className="text-right" title="Faltas que descuentan día de pago">Faltas</th>
                <th className="text-right">A pagar</th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => {
                const b = cutBreakdown(d);
                return (
                  <tr key={d.id}>
                    <td className="font-medium text-[var(--color-text)]">{d.employee.fullName}</td>
                    <td>{branchLabel(d.branchId)}</td>
                    <td className="whitespace-nowrap">{d.period === "FIRST_HALF" ? "1ª" : "2ª"} · {MONTHS_ES[(d.payrollRun.month - 1) % 12]} {d.payrollRun.year}</td>
                    <td className="hm-num">{b ? money(b.half) : "—"}</td>
                    <td className="hm-num text-[var(--color-danger-600)]">{b ? minus(b.inss) : "—"}</td>
                    <td className="hm-num text-[var(--color-danger-600)]">{b ? minus(b.loans) : "—"}</td>
                    <td className="hm-num text-[var(--color-danger-600)]">{b ? minus(b.absences) : "—"}</td>
                    <td className="hm-num font-semibold text-[var(--color-text)]">
                      {money(d.amount)}
                      {b && Math.abs(b.other) > 0.01 && (
                        <div className="text-[11px] font-normal text-[var(--color-text-muted)]" title="El mes quedó incompleto o la 1ª quincena ya se pagó entera">
                          otro ajuste {b.other > 0 ? "−" : "+"} {money(Math.abs(b.other))}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loading && items.length === 0 && (
        <div className="flex items-center gap-2 rounded-lg px-4 py-3 text-sm"
          style={{ background: "var(--color-surface-alt)", color: "var(--color-text-muted)" }}>
          <CheckCircle2 className="h-4 w-4" /> No hay quincenas pendientes de pago
          {selectedBranch ? " para la sucursal seleccionada" : " en el negocio"}.
        </div>
      )}
    </div>
  );
}
