"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Loader2, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { BrandInput } from "./brand-input";

type BrandOption = { id: string; brand: string; supplierId: string | null; supplier: { name: string; commercialName: string | null } | null };
type Supplier = { id: string; name: string; commercialName?: string | null };

/**
 * Marcas que se venden de este producto (CLAVO 2": FERROMAX, CLAVOS MIL) y quién
 * las trae. Las existencias siguen siendo del producto; al vender se escoge la marca.
 */
export function ProductBrandsTab({ productId }: { productId: string }) {
  const [rows, setRows] = useState<BrandOption[] | null>(null);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [brand, setBrand] = useState("");
  const [supplierId, setSupplierId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetch(`/api/catalog/products/${productId}/brands`).then(async (r) => setRows(r.ok ? (unwrapApiData(await r.json()) as BrandOption[]) : [])).catch(() => setRows([]));
    apiFetch("/api/suppliers").then(async (r) => (r.ok ? setSuppliers(unwrapApiData(await r.json()) as Supplier[]) : undefined)).catch(() => {});
  }, [productId]);

  async function send(url: string, init: { method: string; body?: string }, okMsg: string) {
    setBusy(true);
    try {
      const res = await apiFetch(url, { headers: { "Content-Type": "application/json" }, ...init });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.message ?? json?.message ?? "No se pudo guardar.");
      setRows(unwrapApiData(json) as BrandOption[]);
      toast.success(okMsg);
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    if (!brand.trim()) { toast.error("Escribe la marca."); return; }
    const done = await send(`/api/catalog/products/${productId}/brands`, { method: "POST", body: JSON.stringify({ brand: brand.trim(), supplierId: supplierId || null }) }, "Marca agregada");
    if (done) { setBrand(""); setSupplierId(""); }
  }

  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-sm font-bold text-[var(--color-text)]">Marcas de este producto</h3>
        <p className="text-xs text-[var(--color-text-muted)]">Las existencias son una sola; al vender se escoge qué marca se lleva el cliente, para saber cuál prefieren y cuál deja más.</p>
      </div>

      {rows === null ? (
        <p className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]"><Loader2 className="h-4 w-4 animate-spin" /> Cargando…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-[var(--color-text-muted)]">Sin marcas todavía.</p>
      ) : (
        <ul className="divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)]">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[var(--color-text)]">{r.brand}</p>
                <p className="text-xs text-[var(--color-text-muted)]">{r.supplier ? `Proveedor: ${r.supplier.commercialName || r.supplier.name}` : "Sin proveedor"}</p>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => { if (window.confirm(`¿Quitar la marca ${r.brand}? Las ventas anteriores la conservan.`)) void send(`/api/catalog/products/${productId}/brands/${r.id}`, { method: "DELETE" }, "Marca quitada"); }}
                className="flex h-11 w-11 items-center justify-center rounded-lg text-[var(--color-text-soft)] hover:bg-[var(--color-surface-alt)]"
                aria-label={`Quitar ${r.brand}`}
              >
                <X className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-3 rounded-lg border border-[var(--color-border)] p-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <div>
          <label htmlFor="pb-brand" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">Marca</label>
          <BrandInput id="pb-brand" value={brand} onChange={setBrand} />
        </div>
        <div>
          <label htmlFor="pb-supplier" className="mb-1 block text-xs font-semibold text-[var(--color-text-secondary)]">Proveedor (opcional)</label>
          <select id="pb-supplier" className="hm-input h-10 w-full" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">— Sin proveedor —</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.commercialName || s.name}</option>)}
          </select>
        </div>
        <Button type="button" onClick={() => void add()} disabled={busy} className="h-10">
          <Plus className="h-4 w-4" /> Agregar
        </Button>
      </div>
    </section>
  );
}
