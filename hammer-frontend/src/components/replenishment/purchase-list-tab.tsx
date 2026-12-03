"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { ClipboardList, ShoppingCart, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { ProductCombobox, type ComboboxProduct } from "@/components/catalog-inventory/product-combobox";
import { useSubmitting } from "@/lib/client/use-submitting";
import { fmtDate, money, qty } from "@/lib/format";
import { Card, ErrorBlock, getErr, LoadingBlock, QtyInput, requestJson, type Branch } from "./shared";

type DraftItem = {
  id: string;
  productName: string;
  recommendedSource: string;
  finalQuantity: number | null;
  supplierId: string | null;
  supplierName: string | null;
  estimatedUnitCost: number | null;
};
type Draft = { id: string; branchId: string; branchName: string; items: DraftItem[] };
type InboundDocument = { kind: "PURCHASE_ORDER" | "TRANSFER"; documentId: string; documentNumber: string; originLabel: string; productCount: number; estimatedValue: number; createdAt: string };

async function loadDrafts(branches: Branch[]) {
  const perBranch = await Promise.all(branches.map(async (b) => {
    const [list, inbound] = await Promise.all([
      requestJson<Array<{ id: string }>>(`/api/master/replenishment/drafts?branchId=${b.id}&status=DRAFT&limit=1`, "No se pudo cargar la lista de compra."),
      requestJson<InboundDocument[]>(`/api/inventory/replenishment/inbound-documents?branchId=${b.id}`, "No se pudieron cargar las compras por llegar."),
    ]);
    const draft = list?.[0] ? await requestJson<Draft>(`/api/master/replenishment/drafts/${list[0].id}`, "No se pudo cargar la lista de compra.") : null;
    return { branch: b, draft, inbound: (inbound ?? []).filter((d) => d.kind === "PURCHASE_ORDER") };
  }));
  return perBranch;
}

export function PurchaseListTab({ branches, branchId, onOrdered }: { branches: Branch[]; branchId: string | null; onOrdered: () => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof loadDrafts>> | null>(null);
  const [error, setError] = useState("");
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [discarding, setDiscarding] = useState<Draft | null>(null);
  const [ordering, setOrdering] = useState<Draft | null>(null);
  const [newProduct, setNewProduct] = useState<ComboboxProduct | null>(null);
  const [newQty, setNewQty] = useState("1");
  const [newBranchId, setNewBranchId] = useState(branchId ?? "");
  const [busy, run] = useSubmitting();

  useEffect(() => { if (branchId) setNewBranchId(branchId); }, [branchId]);

  const load = useCallback(async () => {
    try {
      setError("");
      setData(await loadDrafts(branches.filter((b) => !branchId || b.id === branchId)));
      setQuantities({});
    } catch (e) {
      setError(getErr(e, "No se pudo cargar la lista de compra."));
    }
  }, [branches, branchId]);
  useEffect(() => { void load(); }, [load]);

  const resetQuantity = (itemId: string) => setQuantities((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== itemId)));

  /** Guarda al salir del campo: antes cada tecla recargaba la lista entera. */
  async function saveQuantity(draft: Draft, item: DraftItem) {
    const raw = quantities[item.id];
    if (raw === undefined || Number(raw) === item.finalQuantity) return;
    if (!(Number(raw) > 0)) {
      resetQuantity(item.id);
      toast.error("La cantidad debe ser mayor que 0.");
      return;
    }
    try {
      await requestJson(`/api/master/replenishment/drafts/${draft.id}/items/${item.id}`, "No se pudo guardar la cantidad.", { method: "PATCH", body: { finalQuantity: Number(raw) } });
      setData((prev) => prev?.map((b) => b.draft?.id !== draft.id ? b : { ...b, draft: { ...b.draft, items: b.draft.items.map((i) => i.id === item.id ? { ...i, finalQuantity: Number(raw) } : i) } }) ?? null);
    } catch (e) {
      resetQuantity(item.id);
      toast.error(getErr(e, "No se pudo guardar la cantidad."));
    }
  }

  async function act(fn: () => Promise<string>, fallback: string) {
    await run(async () => {
      try {
        const message = await fn();
        toast.success(message);
        setDiscarding(null);
        setOrdering(null);
      } catch (e) {
        toast.error(getErr(e, fallback));
      }
      await load();
    });
  }

  const removeItem = (draft: Draft, item: DraftItem) => act(async () => {
    await requestJson(`/api/master/replenishment/drafts/${draft.id}/items/${item.id}`, "No se pudo quitar.", { method: "DELETE" });
    return `${item.productName} quitado de la lista`;
  }, "No se pudo quitar.");

  const discard = (draft: Draft) => act(async () => {
    await requestJson(`/api/master/replenishment/drafts/${draft.id}/discard`, "No se pudo vaciar la lista.", { method: "POST" });
    return "Lista vaciada";
  }, "No se pudo vaciar la lista.");

  const convert = (draft: Draft) => act(async () => {
    const result = await requestJson<{ purchaseOrdersCreated: string[]; transfersCreated: string[]; warnings: string[] }>(`/api/master/replenishment/drafts/${draft.id}/convert`, "No se pudo hacer el pedido.", { method: "POST" });
    for (const warning of result.warnings) toast(warning, { duration: 8000 });
    onOrdered();
    const orders = result.purchaseOrdersCreated.length;
    const transfers = result.transfersCreated.length;
    return [orders > 0 && `${orders} ${orders === 1 ? "pedido de compra" : "pedidos de compra"} en borrador`, transfers > 0 && `${transfers} envío(s) por mandar`].filter(Boolean).join(" y ") || "Lista cerrada";
  }, "No se pudo hacer el pedido.");

  const addProduct = () => act(async () => {
    await requestJson("/api/master/replenishment/drafts/add-manual-item", "No se pudo agregar.", {
      method: "POST",
      body: { branchId: newBranchId, productId: newProduct!.id, quantity: Number(newQty), source: "PURCHASE" },
    });
    const name = newProduct!.name;
    setNewProduct(null);
    setNewQty("1");
    return `${name} agregado`;
  }, "No se pudo agregar.");

  if (error) return <ErrorBlock message={error} onRetry={load} />;
  if (!data) return <LoadingBlock label="Cargando la lista de compra…" />;

  const lists = data.filter((b) => b.draft && b.draft.items.length > 0);
  const inbound = data.flatMap((b) => b.inbound.map((d) => ({ ...d, branchName: b.branch.name })));

  return (
    <div className="space-y-5">
      <Card header={<h3 className="flex min-h-11 items-center text-sm font-bold text-[var(--color-text)]">Agregar un producto a la lista</h3>}>
        <div className="flex flex-wrap items-end gap-3 p-4">
          <div className="min-w-0 flex-1 basis-64"><ProductCombobox value={newProduct} onSelect={setNewProduct} placeholder="Buscar producto" excludeTimber limit={100} /></div>
          <QtyInput value={newQty} onChange={setNewQty} label="Cantidad a comprar" />
          {!branchId && (
            <select value={newBranchId} onChange={(e) => setNewBranchId(e.target.value)} aria-label="Para qué sucursal" className="hm-input h-11 sm:w-48">
              <option value="">¿Para qué sucursal?</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          <Button className="min-h-11" loading={busy} disabled={!newProduct || !newBranchId || !(Number(newQty) > 0)} onClick={addProduct}>Agregar</Button>
        </div>
      </Card>

      {lists.length === 0 && <EmptyState icon={<ClipboardList />} title="La lista de compra está vacía" description="En “Qué falta”, elige lo que hay que comprar y pásalo aquí." />}

      {lists.map(({ draft: d }) => {
        const draft = d!;
        const total = draft.items.reduce((sum, i) => sum + Number(quantities[i.id] ?? i.finalQuantity ?? 0) * (i.estimatedUnitCost ?? 0), 0);
        const withoutCost = draft.items.filter((i) => i.recommendedSource === "SUPPLIER" && !i.estimatedUnitCost).length;
        return (
          <Card key={draft.id} header={
            <>
              <h3 className="flex min-h-11 flex-1 items-center gap-2 text-sm font-bold text-[var(--color-text)]"><ShoppingCart className="h-4 w-4 text-[var(--color-master-600)]" aria-hidden />Para {draft.branchName}</h3>
              <Button variant="ghost" className="min-h-11" onClick={() => setDiscarding(draft)}>Vaciar</Button>
              <Button className="min-h-11" onClick={() => setOrdering(draft)}>Hacer pedido</Button>
            </>
          }>
            <ul className="divide-y divide-[var(--color-border)]">
              {draft.items.map((item) => (
                <li key={item.id} className="flex items-center gap-2 px-4 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-[var(--color-text)]">{item.productName}</p>
                    <p className="text-[13px] text-[var(--color-text-muted)]">
                      {item.recommendedSource === "SUPPLIER"
                        ? <>{item.supplierName ?? "Sin proveedor"} · {item.estimatedUnitCost ? `último costo ${money(item.estimatedUnitCost)}` : "sin costo conocido"}</>
                        : item.recommendedSource === "PRODUCTION" ? "Se produce" : "Se manda de otra sucursal"}
                    </p>
                  </div>
                  <div onBlur={() => saveQuantity(draft, item)}>
                    <QtyInput value={quantities[item.id] ?? String(item.finalQuantity ?? 0)} onChange={(v) => setQuantities((p) => ({ ...p, [item.id]: v }))} label={`Cantidad de ${item.productName}`} />
                  </div>
                  <button type="button" aria-label={`Quitar ${item.productName}`} disabled={busy} onClick={() => removeItem(draft, item)} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-muted)] hover:bg-[var(--color-surface-alt)]"><X className="h-4 w-4" aria-hidden /></button>
                </li>
              ))}
            </ul>
            <p className="border-t border-[var(--color-border)] px-4 py-3 text-right text-sm text-[var(--color-text)]">
              Aproximado <b>{money(total)}</b>{withoutCost > 0 && <span className="text-[var(--color-text-muted)]"> sin contar {withoutCost} sin costo</span>}
            </p>
          </Card>
        );
      })}

      {inbound.length > 0 && (
        <Card header={<h3 className="flex min-h-11 flex-1 items-center text-sm font-bold text-[var(--color-text)]">Compras por llegar</h3>}>
          <ul className="divide-y divide-[var(--color-border)]">
            {inbound.map((doc) => (
              <li key={doc.documentId} className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2.5 text-sm text-[var(--color-text)]">
                <span>{doc.originLabel} <span className="text-[var(--color-text-muted)]">para {doc.branchName} · {qty(doc.productCount)} producto(s) · {fmtDate(doc.createdAt)}</span></span>
                <b className="tabular-nums">{money(doc.estimatedValue)}</b>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <p className="text-[13px] text-[var(--color-text-muted)]">Los pedidos se aprueban y reciben en <Link href="/app/master/purchase-orders" className="font-semibold text-[var(--color-master-600)] underline">Pedidos de compra</Link>.</p>

      {ordering && (
        <ConfirmDialog tone="primary" title={`¿Hacer el pedido para ${ordering.branchName}?`} message="Se crea un pedido de compra en borrador por cada proveedor. No se paga ni entra nada al inventario todavía." confirmLabel="Hacer pedido" busy={busy} onCancel={() => setOrdering(null)} onConfirm={() => convert(ordering)} />
      )}
      {discarding && (
        <ConfirmDialog title={`¿Vaciar la lista de ${discarding.branchName}?`} message={`Se quitan ${discarding.items.length} producto(s) de la lista.`} confirmLabel="Vaciar lista" busy={busy} onCancel={() => setDiscarding(null)} onConfirm={() => discard(discarding)} />
      )}
    </div>
  );
}
