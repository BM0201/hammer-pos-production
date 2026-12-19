"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Building2, ChevronLeft, ChevronRight, Info, RefreshCw, Search } from "lucide-react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { showToast } from "@/components/ui/toast";
import { money } from "@/lib/format";

/* /api/master/finance/product-profit (finance/product-profit.ts) */
type Row = {
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  sales: number;
  cost: number;
  grossProfit: number;
  expenseShare: number;
  netProfit: number;
  netMarginPercent: number | null;
  emergency: number;
  free: number;
  freePercent: number | null;
  missingCost: boolean;
};
type ProductProfit = {
  emergencyPercent: number;
  expenseRates: Array<{ branchId: string; branchCode: string | null; sales: number; expenses: number; percent: number }>;
  totals: { sales: number; cost: number; grossProfit: number; expenseShare: number; netProfit: number; emergency: number; free: number; freePercent: number | null };
  missingCostCount: number;
  uncostedSales: number;
  rows: Row[];
};
type Branch = { id: string; code: string; name: string };
type SortKey = "free" | "loss" | "sales";

const MONTH_NAMES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

function managuaNow() {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Managua", year: "numeric", month: "2-digit" }).format(new Date());
  const [year, month] = ymd.split("-").map(Number);
  return { year, month };
}

const pctText = (p: number | null) => (p == null ? "—" : `${p.toFixed(1)}%`);
const tone = (n: number) => (n < 0 ? "var(--color-danger-600)" : "var(--color-text)");

export function ProductProfitPanel() {
  const [data, setData] = useState<ProductProfit | null>(null);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState(() => managuaNow());
  const [branches, setBranches] = useState<Branch[]>([]);
  const [branchId, setBranchId] = useState("");
  const [query, setQuery] = useState("");
  const [hideUncosted, setHideUncosted] = useState(true);
  const [sort, setSort] = useState<SortKey>("free");
  const now = managuaNow();
  const isCurrentMonth = period.year === now.year && period.month === now.month;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ year: String(period.year), month: String(period.month) });
      if (branchId) params.set("branchId", branchId);
      const res = await apiFetch(`/api/master/finance/product-profit?${params}`);
      const raw = await res.json();
      if (!res.ok) {
        showToast("error", raw?.error?.message ?? "No se pudo cargar la ganancia por producto.");
        return;
      }
      setData(unwrapApiData(raw) as ProductProfit);
    } catch {
      showToast("error", "Error de red al cargar la ganancia por producto.");
    } finally {
      setLoading(false);
    }
  }, [branchId, period.year, period.month]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    apiFetch("/api/branches")
      .then((r) => r.json())
      .then((raw) => setBranches((unwrapApiData(raw) as Branch[]) ?? []))
      .catch(() => { /* selector opcional */ });
  }, []);

  const rows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    const list = data.rows.filter((r) => (!hideUncosted || !r.missingCost) && (!q || r.name.toLowerCase().includes(q) || r.sku.toLowerCase().includes(q)));
    if (sort === "loss") return [...list].sort((a, b) => a.free - b.free);
    if (sort === "sales") return [...list].sort((a, b) => b.sales - a.sales);
    return list; // el API ya viene ordenado por lo que queda libre
  }, [data, query, hideUncosted, sort]);

  const losing = data ? data.rows.filter((r) => !r.missingCost && r.free < 0).length : 0;

  function shiftMonth(delta: number) {
    setPeriod((prev) => {
      const idx = prev.year * 12 + (prev.month - 1) + delta;
      return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5">
          <button onClick={() => shiftMonth(-1)} className="hm-icon-btn" aria-label="Mes anterior"><ChevronLeft className="h-4 w-4" /></button>
          <span className="min-w-[10rem] text-center text-sm font-bold capitalize text-[var(--color-text)]">
            {MONTH_NAMES[period.month - 1]} {period.year}
            {isCurrentMonth && <span className="ml-1.5 rounded bg-[var(--color-info-100)] px-1.5 py-0.5 text-[11px] font-semibold text-[var(--color-info-700)]">en curso</span>}
          </span>
          <button onClick={() => shiftMonth(1)} disabled={isCurrentMonth} className="hm-icon-btn disabled:opacity-40" aria-label="Mes siguiente"><ChevronRight className="h-4 w-4" /></button>
        </div>
        <div className="flex items-center gap-2">
          {branches.length > 0 && (
            <label className="flex items-center gap-1.5">
              <Building2 className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
              <select className="hm-input h-8 text-xs" value={branchId} onChange={(e) => setBranchId(e.target.value)} aria-label="Filtrar por sucursal">
                <option value="">Todas las sucursales</option>
                {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
              </select>
            </label>
          )}
          <button onClick={() => void load()} className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-3 text-xs font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} /> Actualizar
          </button>
        </div>
      </div>

      {loading && !data ? (
        <p className="p-6 text-center text-sm text-[var(--color-text-muted)]">Cargando ganancia por producto…</p>
      ) : !data ? null : (
        <>
          {/* Cómo se reparte: % de gasto por sucursal y fondo */}
          <div className="hm-module-card space-y-2 p-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label="Venta" value={money(data.totals.sales)} />
              <Stat label="Ganancia bruta" value={money(data.totals.grossProfit)} />
              <Stat label="Gasto operativo" value={`−${money(data.totals.expenseShare)}`} />
              <Stat label={`Queda libre${data.emergencyPercent > 0 ? " (después del fondo)" : ""}`} value={money(data.totals.free)} hint={pctText(data.totals.freePercent)} />
            </div>
            <p className="text-xs text-[var(--color-text-muted)]">
              Gasto operativo del mes por sucursal (gastos reales ÷ venta):{" "}
              {data.expenseRates.map((r, i) => (
                <span key={r.branchId}>{i > 0 && " · "}<strong className="text-[var(--color-text)]">{r.branchCode} {r.percent.toFixed(1)}%</strong></span>
              ))}
              . Fondo de emergencia: <strong className="text-[var(--color-text)]">{data.emergencyPercent}%</strong>
              {data.emergencyPercent === 0 && " (todavía sin definir en Tesorería)"}.
            </p>
            {isCurrentMonth && (
              <p className="text-xs text-[var(--color-text-muted)]">Mes en curso: la planilla y otros gastos que aún no se pagan no están, así que el % de gasto sale más bajo que al cerrar el mes.</p>
            )}
          </div>

          {data.missingCostCount > 0 && (
            <div className="hm-alert hm-alert-warning flex items-start gap-2 text-xs">
              <Info className="mt-0.5 h-4 w-4 flex-shrink-0" />
              <div>
                {data.missingCostCount === 1 ? "1 producto se vendió" : `${data.missingCostCount} productos se vendieron`} (al menos en parte) sin costo guardado — {money(data.uncostedSales)} de venta. Su ganancia sale inflada, por eso se ocultan.
                Cargarles el costo en Precios › Corregir costo los deja medir bien desde la próxima venta.
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-[14rem] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-text-muted)]" />
              <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar producto" className="hm-input h-9 w-full pl-8 text-sm" aria-label="Buscar producto" />
            </label>
            <select className="hm-input h-9 text-sm" value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Ordenar">
              <option value="free">Los que más dejan</option>
              <option value="loss">Los que pierden primero{losing > 0 ? ` (${losing})` : ""}</option>
              <option value="sales">Los que más se venden</option>
            </select>
            <label className="flex items-center gap-1.5 text-xs text-[var(--color-text-muted)]">
              <input type="checkbox" checked={hideUncosted} onChange={(e) => setHideUncosted(e.target.checked)} />
              Ocultar sin costo
            </label>
          </div>

          <div className="hm-module-card overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-[var(--color-border)] text-left text-[0.6875rem] uppercase tracking-wide text-[var(--color-text-muted)]">
                  <th className="px-3 py-2">Producto</th>
                  <th className="px-3 py-2 text-right">Venta</th>
                  <th className="px-3 py-2 text-right">Costo</th>
                  <th className="px-3 py-2 text-right">Gasto op.</th>
                  <th className="px-3 py-2 text-right">Ganancia neta</th>
                  {data.emergencyPercent > 0 && <th className="px-3 py-2 text-right">Fondo</th>}
                  <th className="px-3 py-2 text-right">Queda libre</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)]">
                {rows.map((r) => (
                  <tr key={r.productId}>
                    <td className="px-3 py-2">
                      <p className="font-medium text-[var(--color-text)]">{r.name}</p>
                      <p className="text-xs text-[var(--color-text-muted)]">{r.sku} · {r.quantity} vendidos{r.missingCost && " · sin costo en alguna venta"}</p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono">{money(r.sales)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-[var(--color-text-muted)]">{money(r.cost)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-[var(--color-text-muted)]">−{money(r.expenseShare)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono" style={{ color: tone(r.netProfit) }}>{money(r.netProfit)}</td>
                    {data.emergencyPercent > 0 && <td className="whitespace-nowrap px-3 py-2 text-right font-mono text-[var(--color-text-muted)]">−{money(r.emergency)}</td>}
                    <td className="whitespace-nowrap px-3 py-2 text-right font-mono font-semibold" style={{ color: tone(r.free) }}>
                      {money(r.free)}
                      <span className="block text-[0.6875rem] font-normal text-[var(--color-text-muted)]">{pctText(r.freePercent)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 && <p className="p-6 text-center text-xs text-[var(--color-text-muted)]">Sin productos para mostrar.</p>}
          </div>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div>
      <p className="text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{label}</p>
      <p className="font-mono text-base font-bold text-[var(--color-text)]">{value}{hint && <span className="ml-1.5 text-xs font-normal text-[var(--color-text-muted)]">{hint}</span>}</p>
    </div>
  );
}
