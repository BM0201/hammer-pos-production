"use client";

import { money } from "@/lib/format";
import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import type { TicketLine } from "../types";

/**
 * Precio especial para una línea (p. ej. Huellas de 95 a 90): el cajero no
 * cambia el precio, lo PIDE y Master lo aprueba desde Aprobaciones. Mientras
 * espera, se revisa cada pocos segundos; al aprobarse, el ticket se recarga
 * con el precio nuevo.
 */

export type LinePriceRequest = {
  id: string;
  lineId: string;
  status: "REQUESTED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED";
  requestedPrice: number;
  resolutionNotes: string | null;
};

const POLL_MS = 8000;
const isPending = (r: LinePriceRequest) => r.status === "REQUESTED" || r.status === "UNDER_REVIEW";

/** Lo último pedido por cada línea de la venta; recarga el ticket cuando Master aprueba. */
export function useLinePriceRequests(orderId: string | null, onApproved: () => void) {
  const [byLine, setByLine] = useState<Record<string, LinePriceRequest>>({});
  // En refs: onApproved cambia en cada render y no debe rehacer la consulta.
  const onApprovedRef = useRef(onApproved);
  useEffect(() => { onApprovedRef.current = onApproved; }, [onApproved]);
  const prevRef = useRef<Record<string, LinePriceRequest>>({});

  const refresh = useCallback(async () => {
    if (!orderId) return;
    const res = await apiFetch(`/api/sales/orders/${orderId}/price-requests`).catch(() => null);
    if (!res?.ok) return;
    const rows = unwrapApiData(await res.json()) as LinePriceRequest[];
    const latest: Record<string, LinePriceRequest> = {};
    for (const r of rows) latest[r.lineId] ??= r; // la API ordena de la más nueva a la más vieja
    const prev = prevRef.current;
    if (Object.values(latest).some((r) => r.status === "APPROVED" && prev[r.lineId] && isPending(prev[r.lineId]))) onApprovedRef.current();
    prevRef.current = latest;
    setByLine(latest);
  }, [orderId]);

  useEffect(() => { prevRef.current = {}; setByLine({}); void refresh(); }, [refresh]);

  const anyPending = Object.values(byLine).some(isPending);
  useEffect(() => {
    if (!anyPending) return;
    const t = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(t);
  }, [anyPending, refresh]);

  return { byLine, refresh };
}

export function LinePriceRequestControl({ orderId, line, request, disabled, onAsked }: {
  orderId: string;
  line: TicketLine;
  request: LinePriceRequest | undefined;
  disabled: boolean;
  onAsked: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = Number(line.unitPrice);

  if (request && isPending(request)) {
    return (
      <p className="mt-1 text-[11px] font-semibold text-[var(--color-warning-700)]" role="status">
        Esperando confirmación: {money(request.requestedPrice)} c/u
      </p>
    );
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const value = Number(price);
    if (!(value > 0) || value >= current) { setError(`Tiene que ser menor que ${money(current)}.`); return; }
    if (note.trim().length < 3) { setError("Escribe por qué."); return; }
    setSaving(true);
    setError("");
    try {
      const res = await apiFetch(`/api/sales/orders/${orderId}/price-requests`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lineId: line.id, unitPrice: value, note: note.trim() }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) { setError(raw?.error?.message ?? "No se pudo enviar a confirmación."); return; }
      const data = unwrapApiData(raw) as { applied: boolean; created?: boolean };
      setOpen(false);
      setPrice("");
      setNote("");
      onAsked(data.applied ? "Precio especial aplicado." : data.created === false ? "Ya estaba enviado a confirmación." : "Enviado a confirmación. El precio cambia cuando lo confirmen.");
    } catch {
      setError("Error de conexión.");
    } finally {
      setSaving(false);
    }
  }

  if (!open) {
    return (
      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px]">
        {request?.status === "REJECTED" ? (
          <span className="text-[var(--color-danger-600)]">
            No se confirmó {money(request.requestedPrice)}{request.resolutionNotes ? `: ${request.resolutionNotes}` : ""}
          </span>
        ) : null}
        <button
          type="button"
          disabled={disabled}
          onClick={() => setOpen(true)}
          className="min-h-7 pointer-coarse:min-h-9 font-semibold text-[var(--color-pay)] hover:underline disabled:opacity-40"
        >
          Pedir precio especial
        </button>
      </div>
    );
  }

  return (
    // stopPropagation: el ticket usa Tab/Escape para saltar a Cobrar y a la búsqueda.
    <form onSubmit={submit} onKeyDown={(e) => e.stopPropagation()} className="mt-1.5 space-y-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-alt)] p-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="text-[11px] font-semibold text-[var(--color-text-secondary)]">
          Precio c/u
          <input
            type="text"
            inputMode="decimal"
            autoFocus
            value={price}
            onChange={(e) => { if (/^\d*\.?\d*$/.test(e.target.value)) setPrice(e.target.value); }}
            placeholder={current.toFixed(2)}
            className="hm-input ml-1.5 !w-24 py-1 text-[13px]"
          />
        </label>
        <input
          type="text"
          value={note}
          maxLength={300}
          onChange={(e) => setNote(e.target.value)}
          placeholder="¿Por qué? (cliente, cantidad…)"
          aria-label="Motivo"
          className="hm-input min-w-0 flex-1 py-1 text-[13px]"
        />
      </div>
      {error ? <p className="text-[11px] text-[var(--color-danger-600)]">{error}</p> : null}
      <div className="flex gap-2">
        <button type="submit" disabled={saving} className="min-h-8 pointer-coarse:min-h-10 rounded-lg bg-[var(--color-pay)] px-3 text-[12px] font-semibold text-white disabled:opacity-60">
          {saving ? "Enviando…" : "Pedir confirmación"}
        </button>
        <button type="button" disabled={saving} onClick={() => { setOpen(false); setError(""); }} className="min-h-8 pointer-coarse:min-h-10 px-2 text-[12px] font-semibold text-[var(--color-text-secondary)]">
          Cancelar
        </button>
      </div>
    </form>
  );
}
