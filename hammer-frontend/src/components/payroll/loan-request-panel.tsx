"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { HandCoins } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money, fmtDate } from "@/lib/format";

type LoanRequestContext = {
  employees: { id: string; fullName: string; position: string }[];
  requests: {
    id: string;
    status: string;
    reason: string;
    createdAt: string;
    resolutionNotes: string | null;
    payloadJson: { employeeName?: string; amount?: number; installmentAmount?: number | null; installmentFrequency?: string } | null;
  }[];
};

const STATUS_LABEL: Record<string, { label: string; color: string }> = {
  REQUESTED: { label: "Esperando confirmación", color: "var(--color-warning-700)" },
  UNDER_REVIEW: { label: "Esperando confirmación", color: "var(--color-warning-700)" },
  APPROVED: { label: "Aprobado", color: "var(--color-success-700)" },
  EXECUTED: { label: "Aprobado", color: "var(--color-success-700)" },
  REJECTED: { label: "Rechazado", color: "var(--color-danger-600)" },
};

function errorMessage(raw: unknown, fallback: string) {
  const r = raw as { error?: { message?: string } } | null;
  return r?.error?.message ?? fallback;
}

/**
 * "Pedir préstamo" en Mi día: el supervisor lo pide para alguien de su
 * sucursal y Master lo aprueba o rechaza desde el Centro de mando. Si el
 * usuario no tiene el permiso, el panel no aparece.
 */
export function LoanRequestPanel({ branchId }: { branchId: string }) {
  const [ctx, setCtx] = useState<LoanRequestContext | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [employeeId, setEmployeeId] = useState("");
  const [amount, setAmount] = useState("");
  const [installment, setInstallment] = useState("");
  const [frequency, setFrequency] = useState<"MONTHLY" | "BIWEEKLY" | "ADVANCE">("ADVANCE");
  const [reason, setReason] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/payroll/loan-requests?branchId=${encodeURIComponent(branchId)}`);
      setCtx(r.ok ? (unwrapApiData(await r.json()) as LoanRequestContext) : null);
    } catch {
      setCtx(null);
    }
  }, [branchId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!ctx) return null;

  const submit = async () => {
    const amountNum = Number(amount);
    // El adelanto se descuenta completo en el siguiente pago: no lleva cuota.
    const installmentNum = frequency !== "ADVANCE" && installment.trim() ? Number(installment) : null;
    const invalid =
      !employeeId ? "Elige el empleado"
      : !(amountNum > 0) ? "Escribe el monto"
      : installmentNum !== null && !(installmentNum > 0) ? "La cuota debe ser mayor a 0"
      : reason.trim().length < 3 ? "Escribe para qué es"
      : null;
    if (invalid) {
      toast.error(invalid);
      return;
    }
    setBusy(true);
    try {
      const r = await apiFetch("/api/payroll/loan-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId, amount: amountNum, installmentAmount: installmentNum, installmentFrequency: frequency, reason: reason.trim() }),
      });
      const raw = await r.json();
      if (!r.ok) {
        toast.error(errorMessage(raw, "No se pudo enviar la solicitud"));
        return;
      }
      toast.success("Solicitud enviada. Queda esperando confirmación.");
      setOpen(false);
      setEmployeeId("");
      setAmount("");
      setInstallment("");
      setReason("");
      await load();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
          <span className="text-[var(--color-text-muted)]" aria-hidden><HandCoins className="h-4 w-4" /></span>
          Préstamos al personal
        </h2>
        {!open && ctx.employees.length > 0 ? (
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Pedir préstamo</Button>
        ) : null}
      </div>

      {open ? (
        <div className="flex flex-col gap-2">
          <label className="text-sm font-medium text-[var(--color-text-secondary)]" htmlFor="loan-employee">Empleado</label>
          <select id="loan-employee" className="hm-input" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            <option value="">Elige…</option>
            {ctx.employees.map((e) => (
              <option key={e.id} value={e.id}>{e.fullName} · {e.position}</option>
            ))}
          </select>
          <label className="text-sm font-medium text-[var(--color-text-secondary)]" htmlFor="loan-frequency">¿Qué es?</label>
          <select id="loan-frequency" className="hm-input" value={frequency} onChange={(e) => setFrequency(e.target.value as "MONTHLY" | "BIWEEKLY" | "ADVANCE")}>
            <option value="ADVANCE">Adelanto de pago</option>
            <option value="BIWEEKLY">Préstamo quincenal</option>
            <option value="MONTHLY">Préstamo mensual</option>
          </select>
          {frequency === "ADVANCE" ? (
            <>
              <Input label="Monto (C$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <p className="text-xs text-[var(--color-text-muted)]">Se descuenta completo el 15 o a fin de mes, el pago que venga primero.</p>
            </>
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Input label="Monto (C$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <Input label={frequency === "BIWEEKLY" ? "Cuota por quincena" : "Cuota al mes"} inputMode="decimal" value={installment} onChange={(e) => setInstallment(e.target.value)} hint="Vacío = se descuenta todo junto" />
            </div>
          )}
          <Input label="¿Para qué es?" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          <div className="flex gap-2">
            <Button size="sm" loading={busy} onClick={submit}>Enviar solicitud</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancelar</Button>
          </div>
        </div>
      ) : null}

      {ctx.requests.length === 0 ? (
        <p className="text-sm text-[var(--color-text-muted)]">Sin solicitudes todavía.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {ctx.requests.map((r) => {
            const st = STATUS_LABEL[r.status] ?? { label: r.status, color: "var(--color-text-muted)" };
            return (
              <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className="text-[var(--color-text)]">
                  {r.payloadJson?.employeeName ?? "—"} · <strong>{money(r.payloadJson?.amount ?? 0)}</strong>
                  <span className="text-xs text-[var(--color-text-muted)]"> · {fmtDate(r.createdAt)}</span>
                </span>
                <span className="text-xs font-semibold" style={{ color: st.color }}>{st.label}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
