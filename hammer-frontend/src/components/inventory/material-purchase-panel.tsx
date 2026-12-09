"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { BrickWall } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money, fmtDate, qty2 } from "@/lib/format";
import { readTypedNumber } from "@/lib/read-typed-number";

type MaterialPurchaseContext = {
  products: { id: string; name: string; unit: string }[];
  requests: {
    id: string;
    status: string;
    createdAt: string;
    resolutionNotes?: string | null;
    payloadJson: { productName?: string; unit?: string; quantity?: number; amount?: number; paidFrom?: PaidFrom } | null;
  }[];
  /** Hay caja abierta en la sucursal (se puede pagar desde la gaveta). */
  cashOpen?: boolean;
  /** Efectivo guardado sin depositar que todavía se puede usar. */
  retainedAvailable?: number;
};

type PaidFrom = "CASH_BOX" | "RETAINED";

const STATUS_LABEL: Record<string, { label: string; color: string }> = {
  REQUESTED: { label: "Esperando confirmación", color: "var(--color-warning-700)" },
  UNDER_REVIEW: { label: "Esperando confirmación", color: "var(--color-warning-700)" },
  APPROVED: { label: "Cargado al inventario", color: "var(--color-success-700)" },
  EXECUTED: { label: "Cargado al inventario", color: "var(--color-success-700)" },
  REJECTED: { label: "Rechazado, dinero devuelto", color: "var(--color-danger-600)" },
};

function errorMessage(raw: unknown, fallback: string) {
  const r = raw as { error?: { message?: string } } | null;
  return r?.error?.message ?? fallback;
}

/**
 * "Compra de material" (Mi día y Caja): la sucursal paga arena, piedrín… con la
 * caja abierta o con el efectivo guardado sin depositar (sale al registrar) y
 * Master confirma que entre al inventario.
 * Si el usuario no opera caja en esta sucursal, el panel no aparece.
 */
export function MaterialPurchasePanel({ branchId, embedded = false, onDone }: {
  branchId: string;
  /** Dentro de la Caja: el formulario ya abierto y avisa al terminar para cerrar el modal. */
  embedded?: boolean;
  onDone?: () => void;
}) {
  const [ctx, setCtx] = useState<MaterialPurchaseContext | null>(null);
  const [open, setOpen] = useState(embedded);
  const [busy, setBusy] = useState(false);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [amount, setAmount] = useState("");
  const [supplier, setSupplier] = useState("");
  const [paidFromChoice, setPaidFromChoice] = useState<PaidFrom | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/branch/material-purchases?branchId=${encodeURIComponent(branchId)}`);
      setCtx(r.ok ? (unwrapApiData(await r.json()) as MaterialPurchaseContext) : null);
    } catch {
      setCtx(null);
    }
  }, [branchId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!ctx || ctx.products.length === 0) {
    return embedded && ctx ? <p className="text-sm text-[var(--color-text-muted)]">Esta sucursal no tiene materiales sueltos (categoría Arena) para registrar.</p> : null;
  }

  const unit = ctx.products.find((p) => p.id === productId)?.unit ?? "";
  const retainedAvailable = ctx.retainedAvailable ?? 0;
  const cashOpen = ctx.cashOpen ?? true;
  // Sin caja abierta, por defecto lo guardado; el usuario puede cambiarlo.
  const paidFrom: PaidFrom = paidFromChoice ?? (cashOpen || retainedAvailable <= 0 ? "CASH_BOX" : "RETAINED");

  const submit = async () => {
    const quantityNum = readTypedNumber(quantity);
    const amountNum = readTypedNumber(amount);
    const invalid =
      !productId ? "Elige el material"
      : !(quantityNum > 0) ? "Escribe la cantidad que llegó"
      : !(amountNum > 0) ? "Escribe cuánto pagaste"
      : paidFrom === "CASH_BOX" && !cashOpen ? "No hay caja abierta: elige pagar con lo guardado o abre la caja"
      : paidFrom === "RETAINED" && amountNum > retainedAvailable + 0.01 ? `Solo hay ${money(retainedAvailable)} guardado sin depositar`
      : null;
    if (invalid) {
      toast.error(invalid);
      return;
    }
    setBusy(true);
    try {
      const r = await apiFetch("/api/branch/material-purchases", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId, productId, quantity: quantityNum, amount: amountNum, supplierName: supplier.trim() || null, paidFrom }),
      });
      const raw = await r.json();
      if (!r.ok) {
        toast.error(errorMessage(raw, "No se pudo registrar la compra"));
        return;
      }
      toast.success(paidFrom === "RETAINED" ? "Pagado con lo guardado. Entra al inventario al confirmarse." : "Compra anotada en la caja. Entra al inventario al confirmarse.");
      setOpen(false);
      setProductId("");
      setQuantity("");
      setAmount("");
      setSupplier("");
      setPaidFromChoice(null);
      await load();
      onDone?.();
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
          <span className="text-[var(--color-text-muted)]" aria-hidden><BrickWall className="h-4 w-4" /></span>
          Compra de material
        </h2>
        {!open ? <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Registrar compra</Button> : null}
      </div>

      {open ? (
        <div className="flex flex-col gap-2">
          <label className="text-sm font-medium text-[var(--color-text-secondary)]" htmlFor="material-product">Material</label>
          <select id="material-product" className="hm-input" value={productId} onChange={(e) => setProductId(e.target.value)}>
            <option value="">Elige…</option>
            {ctx.products.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-sm font-medium text-[var(--color-text-secondary)]">¿De dónde sale el dinero?</legend>
            <div className="grid grid-cols-2 gap-2">
              {([
                { key: "CASH_BOX", label: "Caja abierta", sub: cashOpen ? "sale de la gaveta" : "no hay caja abierta", disabled: !cashOpen },
                { key: "RETAINED", label: "Dinero guardado", sub: `${money(retainedAvailable)} sin depositar`, disabled: retainedAvailable <= 0 },
              ] as const).map((o) => (
                <button
                  key={o.key}
                  type="button"
                  aria-pressed={paidFrom === o.key}
                  disabled={o.disabled || busy}
                  onClick={() => setPaidFromChoice(o.key)}
                  className={`min-h-11 rounded-lg border-[1.5px] px-3 py-2 text-left disabled:opacity-50 ${paidFrom === o.key ? "border-[var(--color-master-500)] bg-[var(--color-master-50)]" : "border-[var(--color-border)] bg-[var(--color-surface)]"}`}
                >
                  <span className="block text-sm font-semibold text-[var(--color-text)]">{o.label}</span>
                  <span className="block text-xs text-[var(--color-text-muted)]">{o.sub}</span>
                </button>
              ))}
            </div>
          </fieldset>
          <div className="grid grid-cols-2 gap-2">
            <Input label={unit ? `Cantidad (${unit.toLowerCase()})` : "Cantidad"} inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
            <Input label="Pagaste (C$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} hint={paidFrom === "RETAINED" ? "Baja lo guardado ahora" : "Sale de la caja ahora"} />
          </div>
          <Input label="Proveedor (opcional)" value={supplier} onChange={(e) => setSupplier(e.target.value)} maxLength={160} />
          <div className="flex gap-2">
            <Button size="sm" loading={busy} onClick={submit}>Pagar y enviar a confirmación</Button>
            {!embedded ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancelar</Button> : null}
          </div>
        </div>
      ) : null}

      {ctx.requests.length === 0 ? (
        <p className="text-sm text-[var(--color-text-muted)]">Sin compras todavía.</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {ctx.requests.map((r) => {
            const st = STATUS_LABEL[r.status] ?? { label: r.status, color: "var(--color-text-muted)" };
            const p = r.payloadJson;
            return (
              <li key={r.id} className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className="text-[var(--color-text)]">
                  {p?.productName ?? "—"} · {qty2(p?.quantity ?? 0)} {p?.unit?.toLowerCase() ?? ""} · <strong>{money(p?.amount ?? 0)}</strong>
                  <span className="text-xs text-[var(--color-text-muted)]"> · {p?.paidFrom === "RETAINED" ? "de lo guardado" : "de la caja"} · {fmtDate(r.createdAt)}</span>
                </span>
                <span className="text-xs font-semibold" style={{ color: st.color }}>{st.label}</span>
                {r.status === "REJECTED" && r.resolutionNotes ? <span className="w-full text-xs text-[var(--color-text-muted)]">Motivo: {r.resolutionNotes}. Vuelve a meterla bien.</span> : null}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
