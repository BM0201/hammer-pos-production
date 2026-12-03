"use client";

import { useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { ArrowRight, CheckCircle2, Factory, Search, Send, ShoppingCart, Truck, Warehouse } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { useSubmitting } from "@/lib/client/use-submitting";
import { qty } from "@/lib/format";
import { matchesAllTokens, tokenize } from "@/lib/product-search";
import {
  buildSuggestions, countByBranch, packageEquivalent,
  type MoveGroup, type ReplenishmentNetwork, type SuggestionRow,
} from "@/lib/replenishment-logic";
import { NewShipmentDialog } from "./new-shipment-dialog";
import { OtherProducts, type StockProduct } from "./other-products";
import { Card, getErr, QtyInput, requestJson } from "./shared";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const perMonth = (daily: number) => qty(daily * 30 >= 10 ? Math.round(daily * 30) : Math.round(daily * 300) / 10);

export function MissingTab({ network, branchId, onBranchChange, onChanged, onOpenList }: {
  network: ReplenishmentNetwork;
  branchId: string | null;
  onBranchChange: (branchId: string | null) => void;
  onChanged: () => void;
  onOpenList: () => void;
}) {
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [quantities, setQuantities] = useState<Record<string, string>>({});
  const [reviewing, setReviewing] = useState(false);
  const [openPackages, setOpenPackages] = useState(false);
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [newShipment, setNewShipment] = useState<{ fromBranchId: string; product: StockProduct } | null>(null);
  const [busy, run] = useSubmitting();
  const term = search.trim();
  // La sucursal elegida va primero.
  const searchBranches = useMemo(() => [...network.branches].sort((a, b) => Number(b.id === branchId) - Number(a.id === branchId)), [network, branchId]);

  const nameOf = useMemo(() => {
    const map = new Map(network.branches.map((b) => [b.id, b.name]));
    return (id: string) => map.get(id) ?? "otra sucursal";
  }, [network]);
  const counts = useMemo(() => countByBranch(network), [network]);
  const suggestions = useMemo(() => buildSuggestions(network, branchId), [network, branchId]);

  const tokens = tokenize(search);
  const matches = (row: SuggestionRow) => matchesAllTokens(row.product, tokens);
  const qtyOf = (row: SuggestionRow) => Number(quantities[row.key] ?? row.quantity);
  const stockOf = (row: SuggestionRow) => row.product.stocks.find((s) => s.branchId === row.source.branchId);
  const invalid = (row: SuggestionRow) => !(qtyOf(row) > 0) || (row.source.type === "TRANSFER" && qtyOf(row) > (stockOf(row)?.stock ?? 0));

  const shipments = suggestions.moves
    .map((group) => ({ group, rows: [...group.rows, ...group.ideas].filter((r) => selected.has(r.key)) }))
    .filter((s) => s.rows.length > 0);
  const purchases = suggestions.buys.flatMap((g) => [...g.rows, ...g.ideas]).filter((r) => selected.has(r.key));
  const shipmentRows = shipments.flatMap((s) => s.rows);
  const hasInvalid = [...shipmentRows, ...purchases].some(invalid);

  function toggle(keys: string[], on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const key of keys) if (on) next.add(key); else next.delete(key);
      return next;
    });
  }

  async function send(now: boolean) {
    await run(async () => {
      const errors: Record<string, string> = {};
      let done = 0;
      // Un envío por pareja de sucursales; si uno falla, los demás siguen y ese queda elegido para corregirlo.
      for (const { group, rows } of shipments) {
        try {
          await requestJson("/api/master/transfers", "No se pudo crear el envío.", {
            method: "POST",
            body: {
              fromBranchId: group.fromBranchId,
              toBranchId: group.toBranchId,
              sendNow: now,
              allowAutoOpen: openPackages,
              lines: rows.map((r) => ({ productId: r.product.productId, quantity: qtyOf(r) })),
            },
          });
          done += 1;
          toggle(rows.map((r) => r.key), false);
        } catch (error) {
          errors[group.key] = getErr(error, "No se pudo crear el envío.");
        }
      }
      setSendErrors(errors);
      if (done > 0) {
        toast.success(now ? `${plural(done, "envío")} en camino` : `${plural(done, "envío guardado", "envíos guardados")} sin mandar`);
        onChanged();
      }
      if (Object.keys(errors).length === 0) setReviewing(false);
    });
  }

  async function addToList() {
    await run(async () => {
      try {
        for (const targetBranchId of new Set(purchases.map((r) => r.signal.branchId))) {
          const rows = purchases.filter((r) => r.signal.branchId === targetBranchId);
          await requestJson("/api/master/replenishment/drafts/add-signals", "No se pudo pasar a la lista de compra.", {
            method: "POST",
            body: { branchId: targetBranchId, signals: rows.map((r) => ({ ...r.signal, sources: [{ ...r.source, quantity: qtyOf(r) }] })) },
          });
          toggle(rows.map((r) => r.key), false);
        }
        toast.success(`${plural(purchases.length, "producto")} en la lista de compra`);
        onOpenList();
      } catch (error) {
        toast.error(getErr(error, "No se pudo pasar a la lista de compra."));
      }
    });
  }

  async function stopSuggesting(row: SuggestionRow) {
    await run(async () => {
      try {
        await requestJson("/api/master/replenishment/params/excluded", "No se pudo guardar.", {
          method: "POST",
          body: { branchId: row.signal.branchId, productId: row.product.productId, excluded: true },
        });
        toggle([row.key], false);
        toast.success(`${row.product.name} ya no se sugiere en ${nameOf(row.signal.branchId)}. Se reactiva en Ajustes.`);
        onChanged();
      } catch (error) {
        toast.error(getErr(error, "No se pudo guardar."));
      }
    });
  }

  function renderRow(row: SuggestionRow) {
    const { signal, product, source } = row;
    const isMove = source.type === "TRANSFER";
    const donor = stockOf(row);
    const amount = qtyOf(row);
    const checked = selected.has(row.key);
    const days = signal.coverageDaysRemaining;
    const equivalent = packageEquivalent(product, amount);
    const others = product.stocks.filter((s) => s.branchId !== signal.branchId && s.branchId !== source.branchId && s.stock > 0);
    return (
      <li key={row.key} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5 sm:flex-nowrap">
        {source.type === "PRODUCTION" ? (
          <span className="flex h-11 w-6 items-center"><Factory className="h-5 w-5 text-[var(--color-text-muted)]" aria-hidden /></span>
        ) : (
          <label className="flex h-11 w-6 shrink-0 cursor-pointer items-center">
            <input type="checkbox" className="h-5 w-5 accent-[var(--color-master-600)]" checked={checked} onChange={(e) => toggle([row.key], e.target.checked)} aria-label={`Elegir ${product.name}`} />
          </label>
        )}
        <div className="min-w-0 flex-1 basis-[calc(100%-3rem)] sm:basis-0">
          <p className="text-sm font-semibold text-[var(--color-text)]">{product.name}</p>
          <p className="text-[13px] text-[var(--color-text-muted)]">
            {row.isIdea
              ? <>En {nameOf(signal.branchId)} no hay ni se ha vendido en 90 días; en otra tienda salen unos {perMonth(signal.averageDailyDemand)} al mes</>
              : <>
                  {nameOf(signal.branchId)}: {signal.stockOnHand > 0 ? <>quedan {qty(signal.stockOnHand)}</> : <b className="text-[var(--color-danger-700)]">se acabó</b>}
                  {signal.averageDailyDemand > 0 && <> · vende {perMonth(signal.averageDailyDemand)} al mes</>}
                  {signal.stockOnHand > 0 && days !== null && <> · alcanza <b className={days < 7 ? "text-[var(--color-danger-700)]" : ""}>{days < 1 ? "menos de 1 día" : plural(Math.floor(days), "día")}</b></>}
                </>}
            {signal.inboundQuantity > 0 && <> · ya vienen {qty(signal.inboundQuantity)}</>}
          </p>
          <p className="text-[13px] text-[var(--color-text-muted)]">
            {isMove && <>{nameOf(source.branchId!)} tiene {qty(donor?.stock ?? 0)}</>}
            {isMove && others.length > 0 && " · "}
            {others.map((s) => `${nameOf(s.branchId)} ${qty(s.stock)}`).join(" · ")}
            {!isMove && others.length === 0 && "No hay sobrante en otra sucursal"}
          </p>
          {checked && isMove && donor && amount > donor.stock && <p role="alert" className="text-[13px] font-semibold text-[var(--color-danger-700)]">Solo hay {qty(donor.stock)} en {nameOf(donor.branchId)}.</p>}
          {checked && isMove && donor && amount <= donor.stock && amount > donor.surplus && <p className="text-[13px] font-semibold text-[var(--color-warning-700)]">{nameOf(donor.branchId)} se quedaría con menos de lo que necesita.</p>}
        </div>
        <div className="ml-9 flex items-center gap-2 sm:ml-0">
          <button type="button" disabled={busy} onClick={() => stopSuggesting(row)} className="min-h-11 whitespace-nowrap rounded-lg px-2 text-[13px] text-[var(--color-text-muted)] underline-offset-2 hover:underline disabled:opacity-50" aria-label={`No sugerir más ${product.name} en ${nameOf(signal.branchId)}`}>No sugerir</button>
          {source.type === "PRODUCTION" ? (
            <Link href="/app/master/production" className="inline-flex min-h-11 items-center rounded-lg border border-[var(--color-border-strong)] px-3 text-sm font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">Producir {qty(row.quantity)}</Link>
          ) : (
            <div className="text-right">
              <QtyInput
                value={quantities[row.key] ?? String(row.quantity)}
                onChange={(value) => { setQuantities((p) => ({ ...p, [row.key]: value })); toggle([row.key], true); }}
                invalid={checked && invalid(row)}
                label={`Cantidad de ${product.name} (${product.unit ?? "unidades"})`}
              />
              {equivalent && <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">{equivalent}</p>}
            </div>
          )}
        </div>
      </li>
    );
  }

  function renderGroup(key: string, title: ReactNode, allRows: SuggestionRow[], allIdeas: SuggestionRow[]) {
    const rows = allRows.filter(matches);
    const ideas = allIdeas.filter(matches);
    if (rows.length + ideas.length === 0) return null;
    const selectable = rows.filter((r) => r.source.type !== "PRODUCTION");
    const allChosen = selectable.length > 0 && selectable.every((r) => selected.has(r.key));
    return (
      <Card key={key} header={
        <>
          <h3 className="flex min-h-11 flex-1 items-center gap-2 text-sm font-bold text-[var(--color-text)]">{title}</h3>
          {selectable.length > 0 && (
            <Button variant="ghost" className="min-h-11" onClick={() => toggle(selectable.map((r) => r.key), !allChosen)}>
              {allChosen ? "Quitar todos" : `Elegir ${selectable.length === 1 ? "este" : `los ${selectable.length}`}`}
            </Button>
          )}
        </>
      }>
        {rows.length > 0 && <ul className="divide-y divide-[var(--color-border)]">{rows.map(renderRow)}</ul>}
        {ideas.length > 0 && (
          <details className="border-t border-[var(--color-border)]" open={tokens.length > 0 || undefined}>
            <summary className="flex min-h-11 cursor-pointer items-center px-4 py-2 text-[13px] font-semibold text-[var(--color-text-secondary)]">
              {plural(ideas.length, "producto")} que aquí todavía no se {ideas.length === 1 ? "vende" : "venden"} y en otra tienda sí
            </summary>
            <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">{ideas.map(renderRow)}</ul>
          </details>
        )}
      </Card>
    );
  }

  const moveTitle = (group: MoveGroup) => (
    <><Truck className="h-4 w-4 text-[var(--color-master-600)]" aria-hidden />{nameOf(group.fromBranchId)} <ArrowRight className="h-4 w-4" aria-label="a" /> {nameOf(group.toBranchId)}</>
  );
  const moveCards = suggestions.moves.map((g) => renderGroup(g.key, moveTitle(g), g.rows, g.ideas)).filter(Boolean);
  const buyCards = suggestions.buys.map((g) => renderGroup(`buy:${g.branchId}`, <><ShoppingCart className="h-4 w-4 text-[var(--color-master-600)]" aria-hidden />Para {nameOf(g.branchId)}</>, g.rows, g.ideas)).filter(Boolean);

  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" role="group" aria-label="Filtrar por sucursal">
        {network.branches.map((branch) => {
          const c = counts.get(branch.id)!;
          const active = branchId === branch.id;
          return (
            <button
              key={branch.id}
              type="button"
              aria-pressed={active}
              onClick={() => onBranchChange(active ? null : branch.id)}
              className={`rounded-xl border p-4 text-left transition-colors ${active ? "border-[var(--color-master-500)] bg-[var(--color-master-50)]" : "border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-border-strong)]"}`}
            >
              <span className="flex items-center gap-2 text-sm font-bold text-[var(--color-text)]">
                {!branch.sells && <Warehouse className="h-4 w-4 text-[var(--color-text-muted)]" aria-hidden />}{branch.name}
              </span>
              {branch.sells ? (
                <>
                  <span className={`mt-1 block text-lg font-bold ${c.missing > 0 ? "text-[var(--color-danger-700)]" : "text-[var(--color-success-700)]"}`}>{c.missing > 0 ? `Le ${c.missing === 1 ? "falta" : "faltan"} ${plural(c.missing, "producto")}` : "No le falta nada"}</span>
                  <span className="block text-[13px] text-[var(--color-text-muted)]">{c.missing > 0 && (c.canSend === 0 ? "Hay que comprar" : `${c.canSend} se ${c.canSend === 1 ? "puede" : "pueden"} mandar de otra sucursal`)}</span>
                </>
              ) : (
                <>
                  <span className="mt-1 block text-lg font-bold text-[var(--color-text)]">{c.gives > 0 ? `Puede mandar ${plural(c.gives, "producto")}` : "Nada sugerido para mandar"}</span>
                  <span className="block text-[13px] text-[var(--color-text-muted)]">Sin ventas en 90 días: funciona como bodega</span>
                </>
              )}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-60">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-soft)]" aria-hidden />
          <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar producto" aria-label="Buscar producto" className="hm-input h-11 pl-10" />
        </div>
        {branchId && <Button variant="secondary" className="min-h-11" onClick={() => onBranchChange(null)}>Ver todas las sucursales</Button>}
      </div>

      {moveCards.length + buyCards.length === 0 && !term && (
        <EmptyState
          tone="success"
          icon={<CheckCircle2 />}
          title="No hay nada que reponer"
          description={branchId ? "Esta sucursal tiene suficiente de lo que vende, y no hay envíos sugeridos desde ella." : "Las sucursales tienen suficiente de lo que venden."}
        />
      )}

      {moveCards.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-base font-bold text-[var(--color-text)]">Se puede mandar de una sucursal a otra</h2>
          <p className="text-[13px] text-[var(--color-text-muted)]">Quien manda se queda siempre con lo que necesita para sus propias ventas.</p>
          {moveCards}
        </section>
      )}

      {buyCards.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-base font-bold text-[var(--color-text)]">Hay que comprarlo</h2>
          {buyCards}
        </section>
      )}

      {term && <OtherProducts term={term} branches={searchBranches} onSend={(fromBranchId, product) => setNewShipment({ fromBranchId, product })} />}

      {suggestions.coming.length > 0 && (
        <details className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]">
          <summary className="flex min-h-11 cursor-pointer items-center px-4 text-sm font-semibold text-[var(--color-text)]">{plural(suggestions.coming.length, "producto")} ya {suggestions.coming.length === 1 ? "pedido" : "pedidos"} o en camino</summary>
          <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
            {suggestions.coming.map((s) => (
              <li key={`${s.branchId}:${s.productId}`} className="px-4 py-2 text-sm text-[var(--color-text)]">{s.name} <span className="text-[var(--color-text-muted)]">· {nameOf(s.branchId)}: vienen {qty(s.inboundQuantity)}</span></li>
            ))}
          </ul>
        </details>
      )}

      {shipmentRows.length + purchases.length > 0 && (
        <div className="sticky bottom-0 z-20 -mx-1 flex flex-wrap items-center gap-2 rounded-t-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[var(--shadow-modal)]">
          <span className="min-w-0 flex-1 text-sm font-semibold text-[var(--color-text)]" aria-live="polite">{plural(shipmentRows.length + purchases.length, "producto elegido", "productos elegidos")}{hasInvalid && <span className="text-[var(--color-danger-700)]"> · revisa las cantidades en rojo</span>}</span>
          <Button variant="ghost" className="min-h-11" onClick={() => setSelected(new Set())}>Quitar selección</Button>
          <div className="flex w-full gap-2 sm:w-auto">
          {purchases.length > 0 && <Button variant="secondary" className="min-h-11 flex-1 whitespace-nowrap" disabled={purchases.some(invalid)} loading={busy && !reviewing} icon={<ShoppingCart className="h-4 w-4" aria-hidden />} onClick={addToList}>Pasar {purchases.length} a compras</Button>}
          {shipmentRows.length > 0 && <Button className="min-h-11 flex-1 whitespace-nowrap" disabled={shipmentRows.some(invalid)} icon={<Send className="h-4 w-4" aria-hidden />} onClick={() => { setSendErrors({}); setReviewing(true); }}>Mandar {shipmentRows.length}</Button>}
          </div>
        </div>
      )}

      {newShipment && <NewShipmentDialog branches={network.branches} initialFromBranchId={newShipment.fromBranchId} initialProduct={newShipment.product} onClose={() => setNewShipment(null)} onCreated={() => { setNewShipment(null); onChanged(); }} />}

      {reviewing && shipments.length > 0 && (
        <Dialog
          title="¿Mandar estos productos?"
          subtitle="Al mandar, salen del inventario de origen. Entran al destino cuando marques “Ya llegó” en Envíos."
          onClose={() => setReviewing(false)}
          busy={busy}
          footer={
            <>
              <Button variant="ghost" className="min-h-11" disabled={busy} onClick={() => send(false)}>Guardar sin mandar</Button>
              <Button className="min-h-11" loading={busy} data-autofocus icon={<Send className="h-4 w-4" aria-hidden />} onClick={() => send(true)}>Mandar ahora</Button>
            </>
          }
        >
          <div className="space-y-4">
            {shipments.map(({ group, rows }) => (
              <div key={group.key}>
                <h4 className="mb-1 flex items-center gap-2 text-sm font-bold text-[var(--color-text)]">{moveTitle(group)}</h4>
                {sendErrors[group.key] && <p role="alert" className="mb-1 text-sm font-semibold text-[var(--color-danger-700)]">{sendErrors[group.key]}</p>}
                <ul className="divide-y divide-[var(--color-border)] rounded-lg border border-[var(--color-border)]">
                  {rows.map((r) => (
                    <li key={r.key} className="flex items-baseline justify-between gap-3 px-3 py-2 text-sm text-[var(--color-text)]"><span className="min-w-0">{r.product.name}</span><b className="shrink-0 tabular-nums">{qty(qtyOf(r))}</b></li>
                  ))}
                </ul>
              </div>
            ))}
            {shipmentRows.some((r) => r.product.packageUnit) && (
              <label className="flex min-h-11 items-center gap-3 text-sm text-[var(--color-text)]">
                <input type="checkbox" className="h-5 w-5 accent-[var(--color-master-600)]" checked={openPackages} onChange={(e) => setOpenPackages(e.target.checked)} />
                Si no alcanzan los sueltos, abrir paquetes cerrados
              </label>
            )}
          </div>
        </Dialog>
      )}
    </div>
  );
}
