"use client";

import { useEffect, useState } from "react";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { qty } from "@/lib/format";
import { Card, ErrorBlock, getErr, LoadingBlock, requestJson, type Branch } from "./shared";

export type StockProduct = { id: string; sku: string; name: string; unit: string; availableSaleStock?: number | string };

/** Al buscar en "Qué falta": todo lo que tiene existencia en cada sucursal, falte o no en otra. */
export function OtherProducts({ term, branches, onSend }: { term: string; branches: Branch[]; onSend: (fromBranchId: string, product: StockProduct) => void }) {
  const [found, setFound] = useState<Array<{ branch: Branch; products: StockProduct[] }> | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setFound(null);
    setError("");
    const timer = setTimeout(() => {
      Promise.all(branches.map(async (branch) => ({
        branch,
        products: await requestJson<StockProduct[]>(`/api/catalog/products?${new URLSearchParams({ isActive: "true", inStockOnly: "true", limit: "100", branchId: branch.id, q: term })}`, "No se pudo buscar."),
      })))
        .then((list) => { if (!cancelled) setFound(list.filter((b) => b.products.length > 0)); })
        .catch((e) => { if (!cancelled) setError(getErr(e, "No se pudo buscar.")); });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [term, branches, attempt]);

  return (
    <section className="space-y-3">
      <h2 className="text-base font-bold text-[var(--color-text)]">Todo lo que hay de “{term}”</h2>
      {error ? <ErrorBlock message={error} onRetry={() => setAttempt((n) => n + 1)} />
        : !found ? <LoadingBlock label="Buscando en las sucursales…" />
          : found.length === 0 ? <p className="text-sm text-[var(--color-text-muted)]">Ninguna sucursal tiene existencia de un producto con ese nombre o código.</p>
            : found.map(({ branch, products }) => (
              <Card key={branch.id} header={<h3 className="flex min-h-11 items-center text-sm font-bold text-[var(--color-text)]">En {branch.name} · {products.length >= 100 ? "los primeros 100" : products.length}</h3>}>
                <ul className="divide-y divide-[var(--color-border)]">
                  {products.map((p) => (
                    <li key={p.id} className="flex items-center gap-3 px-4 py-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-[var(--color-text)]">{p.name}</p>
                        <p className="text-[13px] text-[var(--color-text-muted)]">Hay {qty(p.availableSaleStock ?? 0)}</p>
                      </div>
                      <Button variant="secondary" className="min-h-11" icon={<Send className="h-4 w-4" aria-hidden />} aria-label={`Mandar ${p.name} desde ${branch.name}`} onClick={() => onSend(branch.id, p)}>Mandar</Button>
                    </li>
                  ))}
                </ul>
              </Card>
            ))}
    </section>
  );
}
