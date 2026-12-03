"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Search, Send, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { BranchMatrix } from "@/components/multi-branch/branch-matrix";
import { useProductSearch } from "@/components/catalog-inventory/product-combobox";
import { useSubmitting } from "@/lib/client/use-submitting";
import { buildMatrixPayloadLines, type MatrixLine } from "@/lib/multi-branch-matrix";
import { qty } from "@/lib/format";
import type { StockProduct } from "./other-products";
import { getErr, QtyInput, requestJson, type Branch } from "./shared";

/** availableSaleStock ya viene convertido: en un producto fusionado es lo que hay del grupo en esta presentación. */
const toLine = (p: StockProduct): Line => ({ productId: p.id, name: p.name, stock: Number(p.availableSaleStock ?? 0), quantity: "1" });
type Line = { productId: string; name: string; stock: number; quantity: string };

export function NewShipmentDialog({ branches, initialFromBranchId, initialProduct, onClose, onCreated }: {
  branches: Branch[];
  initialFromBranchId: string | null;
  initialProduct?: StockProduct;
  onClose: () => void;
  onCreated: () => void;
}) {
  const [fromBranchId, setFromBranchId] = useState(initialFromBranchId ?? "");
  const [toBranchId, setToBranchId] = useState("");
  const [notes, setNotes] = useState("");
  const [term, setTerm] = useState("");
  const [lines, setLines] = useState<Line[]>(initialProduct ? [toLine(initialProduct)] : []);
  const [openPackages, setOpenPackages] = useState(false);
  const [error, setError] = useState("");
  const [busy, run] = useSubmitting();
  const searchTerm = fromBranchId ? term : "";
  const results = useProductSearch(searchTerm, { branchId: fromBranchId, inStockOnly: true, limit: 100 }) as StockProduct[];
  // Los que existen pero aquí están en cero se muestran al final, para que no parezca que faltan en el catálogo.
  const withoutStock = (useProductSearch(searchTerm, { branchId: fromBranchId, limit: 100 }) as StockProduct[]).filter((p) => Number(p.availableSaleStock ?? 0) <= 0);

  const [multi, setMulti] = useState(false);
  const [multiToIds, setMultiToIds] = useState<string[]>([]);
  const [multiLines, setMultiLines] = useState<MatrixLine[]>([]);
  const [originStock, setOriginStock] = useState<Record<string, number>>({});
  const [clientRequestId] = useState(() => crypto.randomUUID());

  const multiProductIds = multiLines.map((l) => l.productId).join(",");
  useEffect(() => {
    if (!multi || !fromBranchId || !multiProductIds) { setOriginStock({}); return; }
    let cancelled = false;
    requestJson<StockProduct[]>(`/api/catalog/products?ids=${multiProductIds}&branchId=${fromBranchId}`, "")
      .then((list) => { if (!cancelled) setOriginStock(Object.fromEntries((list ?? []).map((p) => [p.id, Number(p.availableSaleStock ?? 0)]))); })
      .catch(() => { if (!cancelled) setOriginStock({}); });
    return () => { cancelled = true; };
  }, [multi, fromBranchId, multiProductIds]);

  function changeOrigin(id: string) {
    setFromBranchId(id);
    if (id === toBranchId) setToBranchId("");
    setMultiToIds((prev) => prev.filter((x) => x !== id));
    // Las existencias mostradas eran de la otra sucursal.
    setLines([]);
    setTerm("");
  }

  function addProduct(p: StockProduct) {
    setLines((prev) => prev.some((l) => l.productId === p.id) ? prev : [...prev, toLine(p)]);
    setTerm("");
  }

  const badLine = (l: Line) => !(Number(l.quantity) > 0) || Number(l.quantity) > l.stock;
  const canSubmit = multi
    ? Boolean(fromBranchId) && multiToIds.length >= 2 && buildMatrixPayloadLines(multiLines, multiToIds).length > 0
    : Boolean(fromBranchId && toBranchId) && lines.length > 0 && !lines.some(badLine);

  async function submit(now: boolean) {
    await run(async () => {
      setError("");
      try {
        if (multi) {
          const data = await requestJson<{ transfers: unknown[] }>("/api/transfers/groups", "No se pudieron crear los envíos.", {
            method: "POST",
            body: { clientRequestId, fromBranchId, toBranchIds: multiToIds, notes: notes || undefined, lines: buildMatrixPayloadLines(multiLines, multiToIds).map((l) => ({ productId: l.productId, quantity: l.quantity, overrides: l.overrides })) },
          });
          toast.success(`${data.transfers.length} envíos guardados. Mándalos desde “Por mandar”.`);
        } else {
          await requestJson("/api/master/transfers", "No se pudo crear el envío.", {
            method: "POST",
            body: { fromBranchId, toBranchId, notes: notes || undefined, sendNow: now, allowAutoOpen: openPackages, lines: lines.map((l) => ({ productId: l.productId, quantity: Number(l.quantity) })) },
          });
          toast.success(now ? "Envío en camino" : "Envío guardado sin mandar");
        }
        onCreated();
      } catch (e) {
        setError(getErr(e, "No se pudo crear el envío."));
      }
    });
  }

  return (
    <Dialog
      size={multi ? "lg" : "md"}
      title="Nuevo envío"
      subtitle={multi ? "Se guarda un envío por cada sucursal; después los mandas uno por uno." : "Al mandar, los productos salen del inventario de origen."}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant={multi ? "primary" : "ghost"} className="min-h-11" disabled={!canSubmit} loading={multi && busy} onClick={() => submit(false)}>Guardar sin mandar</Button>
          {!multi && <Button className="min-h-11" disabled={!canSubmit} loading={busy} icon={<Send className="h-4 w-4" aria-hidden />} onClick={() => submit(true)}>Mandar ahora</Button>}
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-sm font-semibold text-[var(--color-text)]">
            Sale de
            <select value={fromBranchId} disabled={busy} onChange={(e) => changeOrigin(e.target.value)} className="hm-input mt-1 h-11 font-normal">
              <option value="">Elige la sucursal</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          {!multi && (
            <label className="block text-sm font-semibold text-[var(--color-text)]">
              Va para
              <select value={toBranchId} disabled={busy} onChange={(e) => setToBranchId(e.target.value)} className="hm-input mt-1 h-11 font-normal">
                <option value="">Elige la sucursal</option>
                {branches.filter((b) => b.id !== fromBranchId).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          )}
        </div>
        {branches.length > 2 && (
          <label className="flex min-h-11 items-center gap-3 text-sm text-[var(--color-text)]">
            <input type="checkbox" className="h-5 w-5 accent-[var(--color-master-600)]" checked={multi} disabled={busy} onChange={(e) => setMulti(e.target.checked)} />
            Repartir a varias sucursales
          </label>
        )}

        {multi ? (
          <BranchMatrix
            kind="TRANSFER"
            branches={branches.filter((b) => b.id !== fromBranchId)}
            selectedBranchIds={multiToIds}
            onSelectedBranchIdsChange={setMultiToIds}
            storageKey="hammer_matrix_branches_transfer"
            lines={multiLines}
            onLinesChange={setMultiLines}
            originStockByProductId={originStock}
            originBranchId={fromBranchId}
          />
        ) : (
          <div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-soft)]" aria-hidden />
              <input
                type="search"
                value={term}
                disabled={!fromBranchId || busy}
                onChange={(e) => setTerm(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && results[0]) { e.preventDefault(); addProduct(results[0]); } }}
                placeholder={fromBranchId ? "Buscar y agregar producto" : "Primero elige de dónde sale"}
                aria-label="Buscar y agregar producto"
                className="hm-input h-11 pl-10"
              />
            </div>
            {results.length + withoutStock.length > 0 && (
              <ul className="mt-1 max-h-64 divide-y divide-[var(--color-border)] overflow-y-auto rounded-lg border border-[var(--color-border)]">
                {results.map((p) => (
                  <li key={p.id}>
                    <button type="button" onClick={() => addProduct(p)} className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm text-[var(--color-text)] hover:bg-[var(--color-surface-alt)]">
                      <span className="min-w-0">{p.name}</span>
                      <span className="shrink-0 text-[13px] text-[var(--color-text-muted)]">hay {qty(p.availableSaleStock ?? 0)}</span>
                    </button>
                  </li>
                ))}
                {withoutStock.map((p) => (
                  <li key={p.id} className="flex min-h-11 items-center justify-between gap-3 px-3 py-2 text-sm text-[var(--color-text-muted)]">
                    <span className="min-w-0">{p.name}</span><span className="shrink-0 text-[13px]">no hay</span>
                  </li>
                ))}
              </ul>
            )}
            {lines.length > 0 && (
              <ul className="mt-3 divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)]">
                {lines.map((l) => (
                  <li key={l.productId} className="flex items-center gap-2 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-[var(--color-text)]">{l.name}</p>
                      <p className={`text-[13px] ${badLine(l) ? "font-semibold text-[var(--color-danger-700)]" : "text-[var(--color-text-muted)]"}`}>Hay {qty(l.stock)}</p>
                    </div>
                    <QtyInput value={l.quantity} invalid={badLine(l)} disabled={busy} label={`Cantidad de ${l.name}`} onChange={(quantity) => setLines((prev) => prev.map((x) => x.productId === l.productId ? { ...x, quantity } : x))} />
                    <button type="button" aria-label={`Quitar ${l.name}`} disabled={busy} onClick={() => setLines((prev) => prev.filter((x) => x.productId !== l.productId))} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-muted)] hover:bg-[var(--color-surface-alt)]"><X className="h-4 w-4" aria-hidden /></button>
                  </li>
                ))}
              </ul>
            )}
            {lines.length > 0 && (
              <label className="mt-2 flex min-h-11 items-center gap-3 text-sm text-[var(--color-text)]">
                <input type="checkbox" className="h-5 w-5 accent-[var(--color-master-600)]" checked={openPackages} onChange={(e) => setOpenPackages(e.target.checked)} />
                Si no alcanzan los sueltos, abrir paquetes cerrados
              </label>
            )}
          </div>
        )}

        <label className="block text-sm font-semibold text-[var(--color-text)]">
          Nota (opcional)
          <input type="text" value={notes} disabled={busy} onChange={(e) => setNotes(e.target.value)} className="hm-input mt-1 h-11 font-normal" placeholder="Ej. va en el camión de las 2" />
        </label>
        {error && <p role="alert" className="text-sm font-semibold text-[var(--color-danger-700)]">{error}</p>}
      </div>
    </Dialog>
  );
}
