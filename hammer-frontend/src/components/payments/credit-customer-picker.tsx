"use client";

import { useEffect, useState } from "react";
import { Search, UserPlus } from "lucide-react";
import toast from "react-hot-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money } from "@/lib/format";

export type CreditCustomer = {
  id: string;
  name: string;
  taxId: string | null;
  phone: string | null;
  limit: number;
  outstanding: number;
  available: number;
  termsDays: number;
  /** Recargo % por pagar al crédito (0 = ninguno). El servidor lo suma al cobrar. */
  surchargePercent: number;
};

/** Aproximado de lo que queda debiendo: el servidor sube cada producto y redondea por línea. */
export function creditTotalWithSurcharge(total: number, percent: number) {
  const surcharge = percent > 0 ? Math.round(total * percent) / 100 : 0;
  return { surcharge, total: Math.round((total + surcharge) * 100) / 100 };
}

function errorMessage(raw: unknown, fallback: string) {
  return (raw as { error?: { message?: string } } | null)?.error?.message ?? fallback;
}

/**
 * "Al crédito" dentro del cobro: buscar el cliente y ver cuánto le queda.
 * Si no le alcanza (o es nuevo), se pide a Master y la venta espera; nunca se
 * vende al crédito por encima del límite.
 */
/** surchargeIncluded: el total ya trae el recargo de crédito (factura con retención). */
export function CreditCustomerPicker({ branchId, total, selected, onSelect, surchargeIncluded = false }: {
  branchId: string;
  total: number;
  surchargeIncluded?: boolean;
  selected: CreditCustomer | null;
  onSelect: (customer: CreditCustomer | null) => void;
}) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<CreditCustomer[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [requested, setRequested] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", taxId: "", phone: "", termsDays: 30 });

  useEffect(() => {
    if (selected || creating) return;
    let alive = true;
    const t = setTimeout(() => {
      apiFetch(`/api/branch/credit-customers?branchId=${encodeURIComponent(branchId)}&q=${encodeURIComponent(q)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((raw) => { if (alive) setResults(raw ? (unwrapApiData(raw) as CreditCustomer[]) : []); })
        .catch(() => { if (alive) setResults([]); });
    }, 250);
    return () => { alive = false; clearTimeout(t); };
  }, [q, branchId, selected, creating]);

  async function askMaster(body: Record<string, unknown>, who: string) {
    setBusy(true);
    try {
      const r = await apiFetch("/api/branch/credits/limit-request", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId, amount: total, ...body }),
      });
      const raw = await r.json();
      if (!r.ok) {
        toast.error(errorMessage(raw, "No se pudo enviar a Master"));
        return;
      }
      setRequested(who);
      setCreating(false);
      onSelect(null);
    } catch {
      toast.error("Error de conexión");
    } finally {
      setBusy(false);
    }
  }

  if (requested) {
    return (
      <div className="space-y-2 rounded-xl border border-[var(--color-warning-200)] bg-[var(--color-warning-50)] p-3 text-sm text-[var(--color-text)]" role="status">
        <p><strong>Enviado a confirmación:</strong> crédito para {requested} por {money(total)}.</p>
        <p className="text-xs text-[var(--color-text-secondary)]">Cuando lo aprueben, busca al cliente otra vez y vende al crédito. Mientras tanto la venta queda aquí.</p>
        <button type="button" className="min-h-11 text-xs font-semibold text-[var(--color-pay)] hover:underline" onClick={() => setRequested(null)}>Buscar de nuevo</button>
      </div>
    );
  }

  if (creating) {
    const valid = form.name.trim().length >= 2;
    return (
      <div className="space-y-2">
        <p className="text-sm font-semibold text-[var(--color-text)]">Cliente nuevo</p>
        <Input label="Nombre" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={160} autoFocus />
        <div className="grid grid-cols-2 gap-2">
          <Input label="Cédula o RUC (opcional)" value={form.taxId} onChange={(e) => setForm({ ...form, taxId: e.target.value })} maxLength={40} />
          <Input label="Teléfono (opcional)" inputMode="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} maxLength={40} />
        </div>
        <fieldset>
          <legend className="mb-1 text-sm font-medium text-[var(--color-text-secondary)]">Paga en</legend>
          <div className="grid grid-cols-2 gap-2">
            {[15, 30].map((d) => (
              <button key={d} type="button" aria-pressed={form.termsDays === d} onClick={() => setForm({ ...form, termsDays: d })}
                className={`min-h-11 rounded-lg border-[1.5px] text-sm font-semibold ${form.termsDays === d ? "border-[var(--color-pay)] bg-[var(--color-pay)]/10 text-[var(--color-pay)]" : "border-[var(--color-border)] text-[var(--color-text-secondary)]"}`}>
                {d} días
              </button>
            ))}
          </div>
        </fieldset>
        <p className="text-xs text-[var(--color-text-muted)]">Un cliente nuevo empieza sin crédito: se registra y se envía a confirmación por {money(total)}.</p>
        <div className="flex gap-2">
          <Button size="sm" loading={busy} disabled={!valid} onClick={() => void askMaster({ newCustomer: { ...form, taxId: form.taxId || null, phone: form.phone || null } }, form.name.trim())}>
            Registrar y enviar a confirmación
          </Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setCreating(false)}>Cancelar</Button>
        </div>
      </div>
    );
  }

  if (selected) {
    const credit = surchargeIncluded ? { surcharge: 0, total } : creditTotalWithSurcharge(total, selected.surchargePercent);
    const enough = selected.available + 0.005 >= credit.total;
    return (
      <div className="space-y-2">
        <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-alt)] p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-[var(--color-text)]">{selected.name}</p>
              <p className="text-xs text-[var(--color-text-muted)]">{[selected.taxId, selected.phone].filter(Boolean).join(" · ") || "Sin cédula ni teléfono"} · paga en {selected.termsDays} días</p>
            </div>
            <button type="button" className="min-h-11 shrink-0 px-2 text-xs font-semibold text-[var(--color-pay)] hover:underline" onClick={() => onSelect(null)}>Cambiar</button>
          </div>
          <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
            Debe {money(selected.outstanding)} · le queda <strong className="text-[var(--color-text)]">{money(selected.available)}</strong> de {money(selected.limit)}
          </p>
          {credit.surcharge > 0 ? (
            <p className="mt-1 text-sm text-[var(--color-text-secondary)]" data-testid="credit-surcharge">
              Al crédito cada producto sube {selected.surchargePercent}% (+{money(credit.surcharge)}) · queda debiendo ≈ <strong className="text-[var(--color-text)]">{money(credit.total)}</strong>
            </p>
          ) : null}
        </div>
        {!enough ? (
          <div className="space-y-2 rounded-xl border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] p-3 text-sm" role="alert">
            <p className="text-[var(--color-danger-600)]">No le alcanza el crédito para {money(credit.total)}.</p>
            <Button size="sm" loading={busy} onClick={() => void askMaster({ customerId: selected.id, amount: credit.total }, selected.name)}>Enviar a confirmación</Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-muted)]" aria-hidden />
        <input
          className="hm-input w-full pl-9"
          placeholder="Buscar cliente por nombre, cédula o teléfono"
          aria-label="Buscar cliente"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoFocus
        />
      </div>
      {results === null ? (
        <p className="text-sm text-[var(--color-text-muted)]">Buscando…</p>
      ) : results.length === 0 ? (
        <p className="text-sm text-[var(--color-text-muted)]">{q ? "No hay clientes con ese nombre." : "Todavía no hay clientes con crédito."}</p>
      ) : (
        <ul className="max-h-48 space-y-1 overflow-y-auto">
          {results.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => onSelect(c)}
                className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-[var(--color-border)] px-3 py-2 text-left hover:border-[var(--color-pay)]">
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold text-[var(--color-text)]">{c.name}</span>
                  <span className="block text-xs text-[var(--color-text-muted)]">{c.taxId ?? c.phone ?? "—"}</span>
                </span>
                <span className="shrink-0 text-right text-xs text-[var(--color-text-secondary)]">le queda<br /><strong className="text-[var(--color-text)]">{money(c.available)}</strong></span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" onClick={() => setCreating(true)} className="flex min-h-11 items-center gap-1.5 text-sm font-semibold text-[var(--color-pay)] hover:underline">
        <UserPlus className="h-4 w-4" aria-hidden /> Cliente nuevo
      </button>
    </div>
  );
}
