"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Plus, Trees } from "lucide-react";
import { EmptyState } from "@/components/ui/empty-state";
import { fmtDate, qty } from "@/lib/format";
import { Card, ErrorBlock, getErr, LoadingBlock, requestJson, type Branch } from "./shared";

type TimberItem = { productId: string; name: string; unitsSoldLast30Days: number; unitsSoldLast90Days: number; lastSoldAt: string | null };

/** La madera se compra por viaje con medidas, no por punto de pedido: por eso va aparte de "Qué falta". */
export function TimberTab({ branches, branchId }: { branches: Branch[]; branchId: string | null }) {
  const [data, setData] = useState<Array<{ branch: Branch; items: TimberItem[] }> | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setError("");
      setData(await Promise.all(branches.filter((b) => !branchId || b.id === branchId).map(async (branch) => {
        const res = await requestJson<{ items?: TimberItem[] }>(`/api/inventory/replenishment/timber-signals?branchId=${branch.id}`, "No se pudo cargar la madera.");
        const items = res?.items ?? [];
        return { branch, items: items.sort((a, b) => b.unitsSoldLast90Days - a.unitsSoldLast90Days) };
      })));
    } catch (e) {
      setError(getErr(e, "No se pudo cargar la madera."));
    }
  }, [branches, branchId]);
  useEffect(() => { void load(); }, [load]);

  if (error) return <ErrorBlock message={error} onRetry={load} />;
  if (!data) return <LoadingBlock label="Cargando madera…" />;
  const withItems = data.filter((d) => d.items.length > 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-[var(--color-text-muted)]">Medidas de madera que se acabaron. La madera se compra por viaje.</p>
        <Link href="/app/master/timber/new" className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-[var(--color-master-600)] px-4 text-sm font-semibold text-white hover:bg-[var(--color-master-700)]"><Plus className="h-4 w-4" aria-hidden /> Nuevo viaje de madera</Link>
      </div>
      {withItems.length === 0 && <EmptyState tone="success" icon={<Trees />} title="Ninguna medida de madera está en cero" />}
      {withItems.map(({ branch, items }) => (
        <Card key={branch.id} header={<h3 className="flex min-h-11 items-center text-sm font-bold text-[var(--color-text)]">{branch.name} · {items.length} medida{items.length === 1 ? "" : "s"} en cero</h3>}>
          <ul className="divide-y divide-[var(--color-border)]">
            {items.map((item) => (
              <li key={item.productId} className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2.5 text-sm text-[var(--color-text)]">
                <span className="font-semibold">{item.name}</span>
                <span className="text-[13px] text-[var(--color-text-muted)]">{item.lastSoldAt ? `Vendió ${qty(item.unitsSoldLast30Days)} en 30 días y ${qty(item.unitsSoldLast90Days)} en 90 · última venta ${fmtDate(item.lastSoldAt)}` : "Nunca se ha vendido"}</span>
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}
