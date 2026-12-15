"use client";

import Link from "next/link";
import type { Route } from "next";
import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Wallet, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money } from "@/lib/format";
import { buildPaydayInfo, type NextPaydayApiResult } from "@/components/finance/payroll-calc";

type Half = { amount: number; paid: boolean } | null;
type Suggested = {
  year: number;
  month: number;
  pending: { employeeId: string; fullName: string; branchName: string | null; grossSalary: number; netPay: number; firstHalf: number; secondHalf: number }[];
  pendingTotals: { netPay: number; firstHalf: number; secondHalf: number };
  posted: { employeeId: string; fullName: string; branchName: string | null; netPay: number; firstHalf: Half; secondHalf: Half }[];
  nextPayday: NextPaydayApiResult;
};

const PLANILLA_HREF = "/app/master/finance?tab=payroll" as Route;

function errorMessage(raw: unknown, fallback: string) {
  const r = raw as { error?: { message?: string }; message?: string } | null;
  return r?.error?.message ?? r?.message ?? fallback;
}

function HalfChip({ label, half }: { label: string; half: Half }) {
  if (!half) return null;
  const color = half.paid ? "var(--color-success-700)" : "var(--color-text-muted)";
  return (
    <span className="whitespace-nowrap text-[11px]" style={{ color }}>
      {label} {money(half.amount)} {half.paid ? "· pagada" : "· pendiente"}
    </span>
  );
}

/**
 * Planilla sugerida del Centro de operaciones: el cálculo del mes ya hecho
 * (GET /api/payroll/suggested, no guarda nada) para revisar de un vistazo y
 * aprobarla con un clic. Correcciones grandes (quitar a alguien, préstamos,
 * faltas, pagar quincenas) se hacen en Planilla. Quien ya está en una planilla
 * posteada no se vuelve a calcular: solo se muestra el estado de sus quincenas.
 */
export function PayrollSuggestedCard() {
  const [data, setData] = useState<Suggested | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  // Filtro por sucursal: "" = todas. Solo cambia lo que se ve; aprobar postea el mes completo.
  const [branch, setBranch] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await apiFetch("/api/payroll/suggested");
      if (!r.ok) return; // sin acceso a finanzas: la tarjeta no se muestra
      setData(unwrapApiData(await r.json()) as Suggested);
    } catch {
      /* el resto del Centro sigue funcionando */
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data || (data.pending.length === 0 && data.posted.length === 0)) return null;

  const payday = buildPaydayInfo(data.nextPayday);
  // Sale el día antes de pagar (14 y 29, o el que toque si el pago se adelanta) y el día del pago.
  if (payday.daysUntil > 1) return null;
  const monthKey = `${data.year}-${String(data.month).padStart(2, "0")}`;
  const monthName = new Date(Date.UTC(data.year, data.month - 1, 15)).toLocaleDateString("es-NI", { month: "long", timeZone: "UTC" });
  const whenLabel = payday.daysUntil <= 0 ? "HOY" : payday.daysUntil === 1 ? "MAÑANA" : `en ${payday.daysUntil} días`;
  const accent = payday.daysUntil <= 1 ? "var(--color-warning-700)" : "var(--color-info-700)";
  // Solo la quincena que toca: medio salario, lo que se le resta en ESE pago y lo que recibe.
  const round2 = (v: number) => Math.round(v * 100) / 100;
  const branches = [...new Set([...data.pending, ...data.posted].map((p) => p.branchName ?? "—"))].sort();
  const inBranch = (p: { branchName: string | null }) => !branch || (p.branchName ?? "—") === branch;
  const rows = data.pending.filter(inBranch).map((p) => {
    const half = round2(p.grossSalary / 2);
    const pay = payday.half === 1 ? p.firstHalf : p.secondHalf;
    return { ...p, half, deduction: round2(half - pay), pay };
  });
  const totals = rows.reduce((acc, r) => ({ half: round2(acc.half + r.half), deduction: round2(acc.deduction + r.deduction), pay: round2(acc.pay + r.pay) }), { half: 0, deduction: 0, pay: 0 });
  const deductionLabel = payday.half === 1 ? "Adelanto" : "Descuentos";

  const approve = async () => {
    setBusy(true);
    try {
      const calc = await apiFetch("/api/payroll/calculate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ month: monthKey }),
      });
      const calcRaw = await calc.json();
      if (!calc.ok) {
        toast.error(errorMessage(calcRaw, "No se pudo calcular la planilla"));
        return;
      }
      const run = unwrapApiData(calcRaw) as { payrollRunId: string; payrollRunStatus: string };
      if (run.payrollRunStatus !== "POSTED") {
        const post = await apiFetch(`/api/payroll/runs/${run.payrollRunId}/post`, { method: "POST" });
        const postRaw = await post.json();
        if (!post.ok) {
          toast.error(errorMessage(postRaw, "No se pudo postear la planilla"));
          return;
        }
      }
      toast.success("Planilla aprobada y posteada. Las quincenas se pagan desde Planilla.");
      setConfirming(false);
      await load();
    } catch {
      toast.error("Error de conexión al aprobar la planilla");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="rounded-lg border px-3.5 py-3"
      style={{ background: `color-mix(in srgb, ${accent} 5%, transparent)`, borderColor: `color-mix(in srgb, ${accent} 25%, transparent)` }}
    >
      <div className="flex flex-wrap items-center gap-3">
        <Wallet className="h-4 w-4 flex-shrink-0" style={{ color: accent }} />
        <div className="min-w-0 flex-1">
          <p className="text-[12px] font-semibold" style={{ color: "var(--color-text)" }}>
            Planilla de {monthName} · próximo pago: {payday.label}
            <span
              className="ml-2 rounded-full border px-2 py-0.5 align-middle text-[11px] font-bold uppercase tracking-wide"
              style={{ color: accent, borderColor: `color-mix(in srgb, ${accent} 40%, transparent)` }}
            >
              {whenLabel}
            </span>
          </p>
          {payday.adjustedNote && (
            <p className="text-[11px]" style={{ color: "var(--color-text-muted)" }}>⚠ {payday.adjustedNote}</p>
          )}
        </div>
        {branches.length > 1 && (
          <select value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Sucursal" className="hm-input rounded-md py-1.5 text-[12px]">
            <option value="">Todas las sucursales</option>
            {branches.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
        )}
        <Link
          href={PLANILLA_HREF}
          className="flex-shrink-0 rounded-md border px-3 py-1.5 text-[12px] font-semibold"
          style={{ color: accent, borderColor: `color-mix(in srgb, ${accent} 40%, transparent)`, background: "var(--color-surface)" }}
        >
          Corregir en Planilla →
        </Link>
      </div>

      {rows.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 text-[11.5px] font-semibold" style={{ color: "var(--color-text)" }}>
            {payday.half}ª quincena por aprobar · {rows.length} empleado(s) · a pagar {money(totals.pay)}
          </p>
          <Table>
            <THead>
              <TR>
                <TH>Empleado</TH>
                <TH>Sucursal</TH>
                <TH className="text-right">Quincena</TH>
                <TH className="text-right">{deductionLabel}</TH>
                <TH className="text-right">Pago correspondiente</TH>
              </TR>
            </THead>
            <TBody>
              {rows.map((r) => (
                <TR key={r.employeeId}>
                  <TD>{r.fullName}</TD>
                  <TD>{r.branchName ?? "—"}</TD>
                  <TD className="text-right font-mono">{money(r.half)}</TD>
                  <TD className="text-right font-mono">{r.deduction > 0 ? `− ${money(r.deduction)}` : "—"}</TD>
                  <TD className="text-right font-mono font-semibold">{money(r.pay)}</TD>
                </TR>
              ))}
              <TR>
                <TD className="font-semibold">Total</TD>
                <TD>{""}</TD>
                <TD className="text-right font-mono font-semibold">{money(totals.half)}</TD>
                <TD className="text-right font-mono font-semibold">{totals.deduction > 0 ? `− ${money(totals.deduction)}` : "—"}</TD>
                <TD className="text-right font-mono font-semibold">{money(totals.pay)}</TD>
              </TR>
            </TBody>
          </Table>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Button size="sm" icon={<CheckCircle2 className="h-3.5 w-3.5" />} onClick={() => setConfirming(true)}>
              Aprobar y postear
            </Button>
            <span className="text-[11px]" style={{ color: "var(--color-text-muted)" }}>
              ¿Algo no cuadra (faltas, préstamos, alguien que no va)? Corrígelo en Planilla.
            </span>
          </div>
        </div>
      )}

      {data.posted.some(inBranch) && (
        <div className="mt-3">
          <p className="mb-1 text-[11.5px] font-semibold" style={{ color: "var(--color-text)" }}>
            Ya posteada (no se vuelve a calcular)
          </p>
          <ul className="space-y-0.5">
            {data.posted.filter(inBranch).map((p) => (
              <li key={p.employeeId} className="flex flex-wrap items-center gap-x-3 text-[12px]" style={{ color: "var(--color-text)" }}>
                <span className="font-medium">{p.fullName}</span>
                <span className="text-[11px]" style={{ color: "var(--color-text-muted)" }}>{p.branchName ?? "—"}</span>
                <HalfChip label={`${payday.half}ª`} half={payday.half === 1 ? p.firstHalf : p.secondHalf} />
              </li>
            ))}
          </ul>
        </div>
      )}

      {confirming && (
        <ConfirmDialog
          title={`¿Aprobar la planilla de ${monthName}?`}
          message={`Se postea el mes completo para ${data.pending.length} empleado(s) de todas las sucursales: ${payday.half}ª quincena ${money(data.pendingTotals[payday.half === 1 ? "firstHalf" : "secondHalf"])}, neto del mes ${money(data.pendingTotals.netPay)}. Se descuentan los préstamos y queda lista para pagar las quincenas desde Planilla.`}
          confirmLabel="Aprobar y postear"
          tone="primary"
          busy={busy}
          onConfirm={approve}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}
