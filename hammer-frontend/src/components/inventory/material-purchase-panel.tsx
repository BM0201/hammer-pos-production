"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { BrickWall } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money, fmtDate, qty2 } from "@/lib/format";

type MaterialPurchaseContext = {
  products: { id: string; name: string; unit: string }[];
  requests: {
    id: string;
    status: string;
    createdAt: string;
    payloadJson: { productName?: string; unit?: string; quantity?: number; amount?: number } | null;
  }[];
};

const STATUS_LABEL: Record<string, { label: string; color: string }> = {
  REQUESTED: { label: "Esperando a Master", color: "var(--color-warning-700)" },
  UNDER_REVIEW: { label: "Esperando a Master", color: "var(--color-warning-700)" },
  APPROVED: { label: "Cargado al inventario", color: "var(--color-success-700)" },
  EXECUTED: { label: "Cargado al inventario", color: "var(--color-success-700)" },
  REJECTED: { label: "Rechazado, no entró", color: "var(--color-danger-600)" },
};

function errorMessage(raw: unknown, fallback: string) {
  const r = raw as { error?: { message?: string } } | null;
  return r?.error?.message ?? fallback;
}

/**
 * "Compra de material" en Mi día: la sucursal paga arena, piedrín… con la caja
 * (sale de la gaveta al registrar) y Master confirma que entre al inventario.
 * Si el usuario no opera caja en esta sucursal, el panel no aparece.
 */
export function MaterialPurchasePanel({ branchId }: { branchId: string }) {
  const [ctx, setCtx] = useState<MaterialPurchaseContext | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [productId, setProductId] = useState("");
  const [quantity, setQuantity] = useState("");
  const [amount, setAmount] = useState("");
  const [supplier, setSupplier] = useState("");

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

  if (!ctx || ctx.products.length === 0) return null;

  const unit = ctx.products.find((p) => p.id === productId)?.unit ?? "";

  const submit = async () => {
    const quantityNum = Number(quantity);
    const amountNum = Number(amount);
    const invalid =
      !productId ? "Elige el material"
      : !(quantityNum > 0) ? "Escribe la cantidad que llegó"
      : !(amountNum > 0) ? "Escribe cuánto pagaste"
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
        body: JSON.stringify({ branchId, productId, quantity: quantityNum, amount: amountNum, supplierName: supplier.trim() || null }),
      });
      const raw = await r.json();
      if (!r.ok) {
        toast.error(errorMessage(raw, "No se pudo registrar la compra"));
        return;
      }
      toast.success("Compra anotada en la caja. Master confirma la carga al inventario.");
      setOpen(false);
      setProductId("");
      setQuantity("");
      setAmount("");
      setSupplier("");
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
          <span className="text-[var(--color-text-muted)]" aria-hidden><BrickWall className="h-4 w-4" /></span>
          Compra de material
        </h2>
        {!open ? <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Comprar con caja</Button> : null}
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
          <div className="grid grid-cols-2 gap-2">
            <Input label={unit ? `Cantidad (${unit.toLowerCase()})` : "Cantidad"} inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
            <Input label="Pagaste (C$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} hint="Sale de la caja ahora" />
          </div>
          <Input label="Proveedor (opcional)" value={supplier} onChange={(e) => setSupplier(e.target.value)} maxLength={160} />
          <div className="flex gap-2">
            <Button size="sm" loading={busy} onClick={submit}>Pagar y enviar a Master</Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancelar</Button>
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
