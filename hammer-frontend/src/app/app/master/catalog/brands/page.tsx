"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { Route } from "next";
import { Loader2 } from "lucide-react";
import { InventoryTopbar } from "@/components/inventory/inventory-topbar";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money, qty } from "@/lib/format";

type Row = { productId: string; productName: string; brand: string; soldUnits: number; revenue: number; profit: number | null; marginPercent: number | null; shareOfProduct: number; brandUnitCost: number | null; enteredUnits: number; estimatedStock: number };
type Total = { brand: string; soldUnits: number; revenue: number; profit: number | null; marginPercent: number | null; products: number };
type Report = { days: number; rows: Row[]; brands: Total[] };
type Branch = { id: string; code: string; name: string };

const pct = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);

/** Por marca: qué marca prefieren los clientes y cuál deja más, con la existencia estimada de cada una. */
export default function BrandsReportPage() {
  const [days, setDays] = useState(90);
  const [branchId, setBranchId] = useState("");
  const [branches, setBranches] = useState<Branch[]>([]);
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    apiFetch("/api/branches").then(async (r) => (r.ok ? setBranches(unwrapApiData(await r.json()) as Branch[]) : undefined)).catch(() => {});
  }, []);

  useEffect(() => {
    setData(null);
    setError(null);
    const params = new URLSearchParams({ days: String(days), ...(branchId ? { branchId } : {}) });
    apiFetch(`/api/catalog/brands/report?${params}`)
      .then(async (r) => {
        const json = await r.json();
        if (!r.ok) throw new Error(json?.error?.message ?? "No se pudo cargar el reporte.");
        setData(unwrapApiData(json) as Report);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "No se pudo cargar el reporte."));
  }, [days, branchId]);

  // Productos con más de una marca primero: ahí es donde se compara.
  const groups = useMemo(() => {
    const term = q.trim().toUpperCase();
    const map = new Map<string, Row[]>();
    for (const r of data?.rows ?? []) {
      if (term && !r.productName.toUpperCase().includes(term) && !r.brand.includes(term)) continue;
      map.set(r.productId, [...(map.get(r.productId) ?? []), r]);
    }
    return [...map.values()].sort((a, b) => b.length - a.length || a[0].productName.localeCompare(b[0].productName));
  }, [data, q]);

  return (
    <>
      <Suspense fallback={null}><InventoryTopbar /></Suspense>
      <section className="space-y-6 p-4 animate-fade-in-up">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <h1 className="text-lg font-bold text-[var(--color-text)]">Por marca</h1>
            <p className="text-xs text-[var(--color-text-muted)]">Cuenta solo ventas y entradas donde se anotó la marca. La existencia por marca es estimada: lo que entró menos lo que se vendió de esa marca.</p>
          </div>
          <div className="ml-auto flex flex-wrap gap-2">
            <label className="sr-only" htmlFor="br-days">Período</label>
            <select id="br-days" className="hm-input h-9" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              <option value={30}>Últimos 30 días</option>
              <option value={90}>Últimos 90 días</option>
              <option value={365}>Último año</option>
            </select>
            <label className="sr-only" htmlFor="br-branch">Sucursal</label>
            <select id="br-branch" className="hm-input h-9" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">Toda la red</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} · {b.name}</option>)}
            </select>
          </div>
        </div>

        {error ? <p className="text-sm text-[var(--color-danger-600)]">{error}</p> : null}
        {!data && !error ? <p className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]"><Loader2 className="h-4 w-4 animate-spin" /> Cargando…</p> : null}

        {data ? (
          <>
            <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
              <table className="w-full text-sm">
                <caption className="px-4 py-3 text-left text-sm font-bold text-[var(--color-text)]">Marcas · últimos {data.days} días</caption>
                <thead className="bg-[var(--color-surface-alt)] text-xs text-[var(--color-text-muted)]">
                  <tr><th className="px-4 py-2 text-left">Marca</th><th className="px-4 py-2 text-right">Unidades</th><th className="px-4 py-2 text-right">Venta</th><th className="px-4 py-2 text-right">Ganancia</th><th className="px-4 py-2 text-right">Margen</th><th className="px-4 py-2 text-right">Productos</th></tr>
                </thead>
                <tbody>
                  {data.brands.length === 0 ? (
                    <tr><td colSpan={6} className="px-4 py-6 text-center text-[var(--color-text-muted)]">Todavía no hay ventas ni entradas con marca anotada.</td></tr>
                  ) : data.brands.map((b) => (
                    <tr key={b.brand} className="border-t border-[var(--color-border)]">
                      <td className="px-4 py-2 font-semibold">{b.brand}</td>
                      <td className="hm-num px-4 py-2 text-right">{qty(b.soldUnits)}</td>
                      <td className="hm-num px-4 py-2 text-right">{money(b.revenue)}</td>
                      <td className="hm-num px-4 py-2 text-right">{b.profit === null ? "sin costo" : money(b.profit)}</td>
                      <td className="hm-num px-4 py-2 text-right">{pct(b.marginPercent)}</td>
                      <td className="hm-num px-4 py-2 text-right">{b.products}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <h2 className="text-sm font-bold text-[var(--color-text)]">Por producto</h2>
                <label className="sr-only" htmlFor="br-q">Buscar producto o marca</label>
                <input id="br-q" className="hm-input h-9 max-w-xs" placeholder="Buscar producto o marca" value={q} onChange={(e) => setQ(e.target.value)} />
              </div>
              {groups.map((rows) => (
                <div key={rows[0].productId} className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
                  <Link href={`/app/master/catalog-inventory/products/${rows[0].productId}?tab=brands` as Route} className="block px-4 py-2 text-sm font-semibold text-[var(--color-master-700)] hover:underline">{rows[0].productName}</Link>
                  <table className="w-full text-sm">
                    <thead className="text-xs text-[var(--color-text-muted)]">
                      <tr><th className="px-4 py-1 text-left">Marca</th><th className="px-4 py-1 text-right">Prefieren</th><th className="px-4 py-1 text-right">Vendidas</th><th className="px-4 py-1 text-right">Venta</th><th className="px-4 py-1 text-right">Costo compra</th><th className="px-4 py-1 text-right">Ganancia</th><th className="px-4 py-1 text-right">Margen</th><th className="px-4 py-1 text-right">Entró</th><th className="px-4 py-1 text-right">Quedan aprox.</th></tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.brand} className="border-t border-[var(--color-border)]">
                          <td className="px-4 py-1.5 font-medium">{r.brand}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{r.soldUnits > 0 ? `${r.shareOfProduct.toFixed(0)}%` : "—"}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{qty(r.soldUnits)}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{money(r.revenue)}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{r.brandUnitCost === null ? "—" : money(r.brandUnitCost)}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{r.soldUnits === 0 ? "—" : r.profit === null ? "sin costo" : money(r.profit)}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{pct(r.marginPercent)}</td>
                          <td className="hm-num px-4 py-1.5 text-right">{qty(r.enteredUnits)}</td>
                          <td className={`hm-num px-4 py-1.5 text-right ${r.estimatedStock < 0 ? "text-[var(--color-danger-600)]" : ""}`}>{qty(r.estimatedStock)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </section>
    </>
  );
}
