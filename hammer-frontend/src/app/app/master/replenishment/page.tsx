"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { Route } from "next";
import { useRouter, useSearchParams } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { InventoryTopbar } from "@/components/inventory/inventory-topbar";
import { useInventoryScope } from "@/hooks/use-inventory-scope";
import type { ReplenishmentNetwork } from "@/lib/replenishment-logic";
import { MissingTab } from "@/components/replenishment/missing-tab";
import { PurchaseListTab } from "@/components/replenishment/purchase-list-tab";
import { SettingsTab } from "@/components/replenishment/settings-tab";
import { ShipmentsTab } from "@/components/replenishment/shipments-tab";
import { TimberTab } from "@/components/replenishment/timber-tab";
import { ErrorBlock, getErr, LoadingBlock, requestJson } from "@/components/replenishment/shared";

// Las claves de la URL se conservan (transit, plan, params): hay enlaces y la barra de Inventario que las usan.
const TABS = [
  { key: "missing", label: "Qué falta" },
  { key: "transit", label: "Envíos" },
  { key: "plan", label: "Compras" },
  { key: "timber", label: "Madera" },
  { key: "params", label: "Ajustes" },
] as const;
type TabKey = (typeof TABS)[number]["key"];

export default function ReplenishmentPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const scope = useInventoryScope();
  const [network, setNetwork] = useState<ReplenishmentNetwork | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const requested = searchParams.get("tab");
  const activeTab: TabKey = TABS.find((t) => t.key === requested)?.key ?? "missing";
  const branchId = scope.mode === "branch" ? scope.branchId : null;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setError("");
      setNetwork(await requestJson<ReplenishmentNetwork>("/api/inventory/replenishment/network", "No se pudo calcular qué falta."));
    } catch (e) {
      setError(getErr(e, "No se pudo calcular qué falta."));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  function selectTab(tab: TabKey) {
    const params = new URLSearchParams(searchParams.toString());
    if (tab === "missing") params.delete("tab"); else params.set("tab", tab);
    const query = params.toString();
    router.push((`/app/master/replenishment${query ? `?${query}` : ""}`) as Route);
  }

  // scope.branches es un arreglo nuevo en cada render: sin memo las pestañas volverían a cargar sin parar.
  const branchesKey = scope.branches.map((b) => b.id).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const branches = useMemo(() => scope.branches, [branchesKey]);

  return (
    <div className="flex min-h-full flex-col">
      {/* En celular la barra de Inventario se va con el scroll: fija taparía media lista. */}
      <div className="sm:contents">
        <Suspense fallback={null}>
          <InventoryTopbar />
        </Suspense>
      </div>
      <section className="space-y-5 p-4 sm:p-5 lg:p-8">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold tracking-[-0.02em] text-[var(--color-text)]">Reposición y envíos</h1>
            <p className="text-sm text-[var(--color-text-muted)]">Qué se está acabando en cada sucursal, quién lo tiene de sobra y cómo mandarlo.</p>
          </div>
          {activeTab === "missing" && (
            <button type="button" onClick={load} disabled={loading} aria-label="Volver a calcular" className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)] disabled:opacity-50">
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden />
            </button>
          )}
        </div>

        <nav aria-label="Secciones de reposición" className="erp-tabs-pill w-full overflow-x-auto sm:w-fit">
          {TABS.map((tab) => (
            <button key={tab.key} type="button" aria-current={activeTab === tab.key ? "page" : undefined} data-active={activeTab === tab.key} onClick={() => selectTab(tab.key)} className="min-h-11 shrink-0">
              {tab.label}
            </button>
          ))}
        </nav>

        {activeTab === "missing" && (
          error ? <ErrorBlock message={error} onRetry={load} />
            : !network ? <LoadingBlock label="Revisando ventas y existencias…" />
              : <MissingTab network={network} branchId={branchId} onBranchChange={(id) => scope.setScope(id ? { mode: "branch", branchId: id } : { mode: "all", branchId: null })} onChanged={load} onOpenList={() => selectTab("plan")} />
        )}
        {activeTab !== "missing" && (branches.length === 0 ? <LoadingBlock label="Cargando sucursales…" /> : (
          <>
            {activeTab === "transit" && <ShipmentsTab branches={branches} branchId={branchId} onChanged={load} />}
            {activeTab === "plan" && <PurchaseListTab branches={branches} branchId={branchId} onOrdered={load} />}
            {activeTab === "timber" && <TimberTab branches={branches} branchId={branchId} />}
            {activeTab === "params" && <SettingsTab branches={branches} branchId={branchId} />}
          </>
        ))}
      </section>
    </div>
  );
}
