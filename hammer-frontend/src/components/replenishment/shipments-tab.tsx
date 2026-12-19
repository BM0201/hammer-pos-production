"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { ArrowRight, Check, PackageCheck, Plus, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { useSubmitting } from "@/lib/client/use-submitting";
import { fmtDateTimeMedium, qty } from "@/lib/format";
import { NewShipmentDialog } from "./new-shipment-dialog";
import { ErrorBlock, getErr, LoadingBlock, QtyInput, requestJson, type Branch } from "./shared";

type TransferLine = {
  id: string;
  productId: string;
  product: { id: string; sku: string; name: string; unit: string };
  quantityRequested: number | string;
  quantityDispatched: number | string;
  quantityReceived: number | string;
};
type Transfer = {
  id: string;
  transferNumber: string;
  status: "DRAFT" | "REQUESTED" | "APPROVED" | "REJECTED" | "IN_TRANSIT" | "PARTIALLY_RECEIVED" | "RECEIVED" | "CANCELLED";
  fromBranch: Branch;
  toBranch: Branch;
  requestedBy: { username: string; fullName: string } | null;
  notes: string | null;
  lines: TransferLine[];
  createdAt: string;
  dispatchedAt: string | null;
  receivedAt: string | null;
};

const PENDING = ["DRAFT", "REQUESTED", "APPROVED"];
const ON_THE_WAY = ["IN_TRANSIT", "PARTIALLY_RECEIVED"];
const STEPS = ["Preparado", "En camino", "Recibido"];
const FINISHED_PAGE = 10;

const pendingOf = (line: TransferLine) => Number(line.quantityDispatched) - Number(line.quantityReceived);
/** Llegó una parte y lo que faltó se cerró (volvió al origen): se cuenta como recibido, no como cancelado. */
const closedShort = (t: Transfer) => t.status === "CANCELLED" && t.lines.some((l) => Number(l.quantityReceived) > 0);

function Steps({ status, short }: { status: Transfer["status"]; short?: boolean }) {
  if (short) status = "RECEIVED";
  if (status === "CANCELLED" || status === "REJECTED") return <span className="hm-badge hm-badge-neutral">Cancelado</span>;
  const current = PENDING.includes(status) ? 0 : ON_THE_WAY.includes(status) ? 1 : 2;
  return (
    <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]" aria-label={`Estado: ${STEPS[current]}`}>
      {STEPS.map((label, i) => (
        <li key={label} aria-current={i === current ? "step" : undefined} className={`flex items-center gap-1.5 ${i === current ? "font-bold text-[var(--color-text)]" : "text-[var(--color-text-muted)]"}`}>
          <span className={`flex h-5 w-5 items-center justify-center rounded-full border text-[11px] ${i <= current ? "border-[var(--color-master-600)] bg-[var(--btn-master-bg)] text-white" : "border-[var(--color-border-strong)]"}`} aria-hidden>
            {i < current || current === 2 ? <Check className="h-3 w-3" /> : i + 1}
          </span>
          {label}
        </li>
      ))}
      {short && <li className="hm-badge hm-badge-warning">Incompleto</li>}
    </ol>
  );
}

export function ShipmentsTab({ branches, branchId, onChanged }: { branches: Branch[]; branchId: string | null; onChanged: () => void }) {
  const [transfers, setTransfers] = useState<Transfer[] | null>(null);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const [sending, setSending] = useState<Transfer | null>(null);
  const [openPackages, setOpenPackages] = useState(false);
  const [actionError, setActionError] = useState("");
  const [cancelling, setCancelling] = useState<Transfer | null>(null);
  const [receiving, setReceiving] = useState<Transfer | null>(null);
  const [received, setReceived] = useState<Record<string, string>>({});
  const [finishedShown, setFinishedShown] = useState(FINISHED_PAGE);
  const [busy, run] = useSubmitting();

  const load = useCallback(async () => {
    try {
      setError("");
      const data = await requestJson<Transfer[]>("/api/master/transfers", "No se pudieron cargar los envíos.");
      setTransfers(Array.isArray(data) ? data : []);
    } catch (e) {
      setError(getErr(e, "No se pudieron cargar los envíos."));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const refresh = () => { void load(); onChanged(); };

  async function send(transfer: Transfer) {
    await run(async () => {
      setActionError("");
      try {
        if (transfer.status === "DRAFT") {
          await requestJson(`/api/master/transfers/${transfer.id}/approve`, "No se pudo aprobar el envío.", { method: "POST" });
          // Si el despacho falla, el reintento ya no vuelve a aprobar.
          setSending({ ...transfer, status: "APPROVED" });
        }
        await requestJson(`/api/master/transfers/${transfer.id}/dispatch`, "No se pudo mandar.", { method: "POST", body: { allowAutoOpen: openPackages } });
        toast.success(`En camino a ${transfer.toBranch.name}`);
        setSending(null);
      } catch (e) {
        setActionError(getErr(e, "No se pudo mandar."));
      }
      refresh();
    });
  }

  async function cancel(transfer: Transfer) {
    await run(async () => {
      try {
        await requestJson(`/api/master/transfers/${transfer.id}/cancel`, "No se pudo cancelar.", { method: "POST" });
        toast.success("Envío cancelado");
        setCancelling(null);
      } catch (e) {
        toast.error(getErr(e, "No se pudo cancelar."));
      }
      refresh();
    });
  }

  function openReceive(transfer: Transfer) {
    setActionError("");
    setReceived(Object.fromEntries(transfer.lines.map((l) => [l.id, String(pendingOf(l))])));
    setReceiving(transfer);
  }

  async function receive(transfer: Transfer) {
    await run(async () => {
      setActionError("");
      try {
        const items = transfer.lines
          .map((l) => ({ productId: l.productId, transferLineId: l.id, quantityReceived: Number(received[l.id]) }))
          .filter((item) => item.quantityReceived > 0);
        await requestJson(`/api/master/transfers/${transfer.id}/receive`, "No se pudo recibir.", { method: "POST", body: { items } });
        toast.success(`Recibido en ${transfer.toBranch.name}`);
        setReceiving(null);
        refresh();
      } catch (e) {
        setActionError(getErr(e, "No se pudo recibir."));
      }
    });
  }

  if (error) return <ErrorBlock message={error} onRetry={load} />;
  if (!transfers) return <LoadingBlock label="Cargando envíos…" />;

  const visible = branchId ? transfers.filter((t) => t.fromBranch.id === branchId || t.toBranch.id === branchId) : transfers;
  const pending = visible.filter((t) => PENDING.includes(t.status));
  const onTheWay = visible.filter((t) => ON_THE_WAY.includes(t.status));
  const finished = visible.filter((t) => !PENDING.includes(t.status) && !ON_THE_WAY.includes(t.status));

  const receivingLines = receiving?.lines.filter((l) => pendingOf(l) > 0) ?? [];
  const badQty = (l: TransferLine) => { const n = Number(received[l.id]); return received[l.id]?.trim() === "" || !(n >= 0) || n > pendingOf(l); };
  const incompleteReceive = receivingLines.some((l) => !badQty(l) && Number(received[l.id]) < pendingOf(l));

  function renderTransfer(t: Transfer) {
    const units = t.lines.length;
    const short = closedShort(t);
    return (
      <li key={t.id} className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)]">
        <div className="flex flex-wrap items-center gap-3 p-4">
          <div className="min-w-0 flex-1 basis-60 space-y-1.5">
            <p className="flex items-center gap-2 text-sm font-bold text-[var(--color-text)]">{t.fromBranch.name} <ArrowRight className="h-4 w-4" aria-label="a" /> {t.toBranch.name}</p>
            <Steps status={t.status} short={short} />
            <p className="text-[13px] text-[var(--color-text-muted)]">
              {units} producto{units === 1 ? "" : "s"} · {t.receivedAt ? `recibido ${fmtDateTimeMedium(t.receivedAt)}` : t.dispatchedAt ? `salió ${fmtDateTimeMedium(t.dispatchedAt)}` : `preparado ${fmtDateTimeMedium(t.createdAt)}`}
              {t.status === "PARTIALLY_RECEIVED" && <b className="text-[var(--color-warning-700)]"> · falta que llegue una parte</b>}
              {short && <b className="text-[var(--color-warning-700)]"> · no llegó todo</b>}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {PENDING.includes(t.status) && (
              <>
                <Button variant="ghost" className="min-h-11" onClick={() => setCancelling(t)}>Cancelar</Button>
                <Button className="min-h-11" icon={<Send className="h-4 w-4" aria-hidden />} onClick={() => { setActionError(""); setOpenPackages(false); setSending(t); }}>Mandar</Button>
              </>
            )}
            {ON_THE_WAY.includes(t.status) && <Button variant="success" className="min-h-11" icon={<PackageCheck className="h-4 w-4" aria-hidden />} onClick={() => openReceive(t)}>Ya llegó</Button>}
          </div>
        </div>
        <details className="border-t border-[var(--color-border)]">
          <summary className="flex min-h-11 cursor-pointer items-center px-4 text-[13px] font-semibold text-[var(--color-text-secondary)]">Ver productos</summary>
          <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
            {t.lines.map((l) => (
              <li key={l.id} className="flex flex-wrap items-baseline justify-between gap-x-3 px-4 py-2 text-sm text-[var(--color-text)]">
                <span className="min-w-0">{l.product.name}</span>
                <span className="tabular-nums">
                  <b>{qty(l.quantityRequested)}</b>
                  {Number(l.quantityReceived) > 0 && <span className="text-[var(--color-text-muted)]"> · recibido {qty(l.quantityReceived)}</span>}
                  {short && pendingOf(l) > 0 && <span className="text-[var(--color-warning-700)]"> · no llegó, volvió a {t.fromBranch.name}</span>}
                </span>
              </li>
            ))}
          </ul>
          <p className="border-t border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-text-muted)]">
            {t.transferNumber}{t.requestedBy && ` · lo preparó ${t.requestedBy.fullName || t.requestedBy.username}`}{t.notes && ` · ${t.notes}`}
          </p>
        </details>
      </li>
    );
  }

  const sections = [
    { title: "Por mandar", hint: "Todavía no se ha movido nada del inventario.", items: pending },
    { title: "En camino", hint: "Ya salió del origen; falta confirmar que llegó.", items: onTheWay },
    { title: "Terminados", hint: "", items: finished.slice(0, finishedShown) },
  ].filter((s) => s.items.length > 0);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-[var(--color-text-muted)]">{branchId ? `Envíos que salen o llegan a ${branches.find((b) => b.id === branchId)?.name ?? "esta sucursal"}.` : "Envíos entre todas las sucursales."}</p>
        <Button className="min-h-11" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={() => setCreating(true)}>Nuevo envío</Button>
      </div>

      {sections.length === 0 && <EmptyState icon={<Send />} title="Todavía no hay envíos" description="Crea uno con “Nuevo envío”, o elige productos en “Qué falta” y mándalos desde ahí." />}

      {sections.map((s) => (
        <section key={s.title} className="space-y-2">
          <h2 className="text-base font-bold text-[var(--color-text)]">{s.title}</h2>
          {s.hint && <p className="text-[13px] text-[var(--color-text-muted)]">{s.hint}</p>}
          <ul className="space-y-3">{s.items.map(renderTransfer)}</ul>
        </section>
      ))}
      {finished.length > finishedShown && <Button variant="secondary" className="min-h-11 w-full" onClick={() => setFinishedShown((n) => n + FINISHED_PAGE)}>Ver más terminados</Button>}

      {creating && <NewShipmentDialog branches={branches} initialFromBranchId={branchId} onClose={() => setCreating(false)} onCreated={() => { setCreating(false); refresh(); }} />}

      {sending && (
        <ConfirmDialog
          tone="primary"
          title={`¿Mandar a ${sending.toBranch.name}?`}
          confirmLabel="Mandar ahora"
          busy={busy}
          onCancel={() => setSending(null)}
          onConfirm={() => send(sending)}
          message={
            <div className="space-y-3">
              <p>{sending.lines.length === 1 ? "Sale 1 producto" : `Salen ${sending.lines.length} productos`} del inventario de {sending.fromBranch.name}.</p>
              <label className="flex min-h-11 items-center gap-3 text-[var(--color-text)]">
                <input type="checkbox" className="h-5 w-5 accent-[var(--color-master-600)]" checked={openPackages} onChange={(e) => setOpenPackages(e.target.checked)} />
                Si no alcanzan los sueltos, abrir paquetes cerrados
              </label>
              {actionError && <p role="alert" className="font-semibold text-[var(--color-danger-700)]">{actionError}</p>}
            </div>
          }
        />
      )}

      {cancelling && (
        <ConfirmDialog title="¿Cancelar este envío?" message={`${cancelling.fromBranch.name} a ${cancelling.toBranch.name}, ${cancelling.lines.length} producto(s). ${ON_THE_WAY.includes(cancelling.status) ? "Lo que ya salió y no se recibió vuelve al inventario de origen." : "No se ha movido nada del inventario."}`} confirmLabel="Cancelar envío" busy={busy} onCancel={() => setCancelling(null)} onConfirm={() => cancel(cancelling)} />
      )}

      {receiving && (
        <Dialog
          title={`¿Qué llegó a ${receiving.toBranch.name}?`}
          subtitle="Si llegó menos, corrige la cantidad. Lo que falte queda pendiente en el mismo envío."
          onClose={() => setReceiving(null)}
          busy={busy}
          footer={
            <>
              <Button variant="ghost" className="min-h-11" disabled={busy} onClick={() => setReceiving(null)}>Volver</Button>
              <Button variant="success" className="min-h-11" loading={busy} disabled={receivingLines.some(badQty) || !receivingLines.some((l) => Number(received[l.id]) > 0)} onClick={() => receive(receiving)}>
                {incompleteReceive ? "Recibir incompleto" : "Recibir todo"}
              </Button>
            </>
          }
        >
          {actionError && <p role="alert" className="mb-3 text-sm font-semibold text-[var(--color-danger-700)]">{actionError}</p>}
          <ul className="divide-y divide-[var(--color-border)]">
            {receivingLines.map((l) => (
              <li key={l.id} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-[var(--color-text)]">{l.product.name}</p>
                  <p className={`text-[13px] ${badQty(l) ? "font-semibold text-[var(--color-danger-700)]" : "text-[var(--color-text-muted)]"}`}>Por recibir: {qty(pendingOf(l))}</p>
                </div>
                <QtyInput value={received[l.id] ?? ""} invalid={badQty(l)} disabled={busy} label={`Cantidad recibida de ${l.product.name}`} onChange={(v) => setReceived((p) => ({ ...p, [l.id]: v }))} />
              </li>
            ))}
          </ul>
        </Dialog>
      )}
    </div>
  );
}
