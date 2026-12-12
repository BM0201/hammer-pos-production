"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { Loader2, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { SizeInput } from "./brand-input";

type SizeRow = { id: string; sku: string; name: string; size: string | null; isActive: boolean; standardSalePrice: string; stock: Record<string, number> };

/**
 * Medidas de este producto (ANCLAS NIVELACION 1MM / 2MM). Cada medida es su
 * propio producto con su existencia; comparten nombre base, categoría y marcas.
 */
export function ProductSizesTab({ productId }: { productId: string }) {
  const [rows, setRows] = useState<SizeRow[] | null>(null);
  const [size, setSize] = useState("");
  const [price, setPrice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetch(`/api/catalog/products/${productId}/sizes`).then(async (r) => setRows(r.ok ? (unwrapApiData(await r.json()) as SizeRow[]) : [])).catch(() => setRows([]));
  }, [productId]);

  async function add() {
    if (!size.trim()) { toast.error("Escribe la medida."); return; }
    setBusy(true);
    try {
      const res = await apiFetch(`/api/catalog/products/${productId}/sizes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ size: size.trim(), standardSalePrice: price ? Number(price) : undefined }) });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.message ?? json?.message ?? "No se pudo agregar.");
      setRows(unwrapApiData(json) as SizeRow[]);
      setSize(""); setPrice("");
      toast.success("Medida agregada");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo agregar.");
    } finally {
      setBusy(false);
    }
  }

  const branches = [...new Set((rows ?? []).flatMap((r) => Object.keys(r.stock)))].sort();

  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-sm font-bold text-[var(--color-text)]">Medidas de este producto</h3>
        <p className="text-xs text-[var(--color-text-muted)]">Cada medida tiene su propia existencia y precio. En Vender salen juntas, en una sola tarjeta, para escoger la medida.</p>
      </div>

      {rows === null ? (
        <p className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]"><Loader2 className="h-4 w-4 animate-spin" /> Cargando…</p>
      ) : (
        <ul className="divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)]">
          {rows.map((r) => (
            <li key={r.id} className={`flex items-center justify-between gap-3 px-4 py-3 ${r.id === productId ? "bg-[var(--color-surface-alt)]" : ""}`}>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[var(--color-text)]">
                  {r.size ?? "Sin medida"} {r.id === productId ? <span className="text-xs font-normal text-[var(--color-text-muted)]">(este)</span> : null}{!r.isActive ? <span className="text-xs font-normal text-[var(--color-danger-600)]"> · inactivo</span> : null}
                </p>
                <p className="truncate text-xs text-[var(--color-text-muted)]">{r.name} · C$ {Number(r.standardSalePrice).toFixed(2)}</p>
              </div>
              <div className="flex shrink-0 items-center gap-3 text-xs tabular-nums text-[var(--color-text-secondary)]">
                {branches.map((b) => <span key={b}>{b} <b className="text-[var(--color-text)]">{r.stock[b] ?? 0}</b></span>)}
                {r.id !== productId ? <Link href={`/app/master/catalog-inventory/products/${r.id}?tab=sizes`} className="font-semibold text-[var(--color-info-700)] hover:underline">Abrir</Link> : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-3 rounded-lg border border-[var(--color-border)] p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div>
          <label htmlFor="ps-size" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">Nueva medida</label>
          <SizeInput id="ps-size" value={size} onChange={setSize} />
        </div>
        <div>
          <label htmlFor="ps-price" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">Precio general (opcional, si no: el de este)</label>
          <input id="ps-price" type="number" min="0" step="0.01" className="hm-input h-10 w-full" value={price} onChange={(e) => setPrice(e.target.value)} />
        </div>
        <Button type="button" onClick={() => void add()} disabled={busy} className="h-10">
          <Plus className="h-4 w-4" /> Agregar
        </Button>
      </div>
    </section>
  );
}
