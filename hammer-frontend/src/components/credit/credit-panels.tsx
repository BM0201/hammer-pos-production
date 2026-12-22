"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { CheckCheck, NotebookPen, PackageCheck } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { money, fmtDate, fmtDateTimeShort, qty2 } from "@/lib/format";
import type { BankAccountOption } from "@/components/payments/payment-composer";
import type { CreditCustomer } from "@/components/payments/credit-customer-picker";

export type CreditInvoice = {
  saleOrderId: string;
  orderNumber: string;
  branchCode: string;
  pendingPickup: boolean;
  customerName: string;
  customerPhone: string | null;
  credit: number;
  collected: number;
  balance: number;
  soldAt: string;
  dueAt: string;
  termsDays: number;
  daysSinceSale: number;
  overdue: boolean;
  /** Se le dio este efectivo en vez de parte del producto (esa parte no salió del inventario). */
  cashHanded?: number;
  /** Lo que se llevó en esa factura. */
  lines?: { name: string; unit: string; brand: string | null; quantity: number; /** De esa cantidad, cuánto fue en efectivo. */ cashQuantity?: number; amount: number }[];
};

export type PendingPickup = {
  saleOrderId: string;
  orderNumber: string;
  branchCode: string;
  total: number;
  customerName: string | null;
  customerPhone: string | null;
  paidAt: string | null;
  method: string | null;
  lines: { name: string; unit: string; quantity: number }[];
};

/** Lo que el cliente ya retiró (últimos 7 días): cuándo y quién lo entregó. */
export type DeliveredPickup = {
  saleOrderId: string;
  orderNumber: string;
  total: number;
  customerName: string | null;
  deliveredAt: string | null;
  deliveredBy: string | null;
  lines: { name: string; quantity: number }[];
};

function errorMessage(raw: unknown, fallback: string) {
  return (raw as { error?: { message?: string } } | null)?.error?.message ?? fallback;
}

async function postJson(url: string, body: unknown) {
  const r = await apiFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const raw = await r.json().catch(() => null);
  return { ok: r.ok, raw };
}

function DueLabel({ inv }: { inv: CreditInvoice }) {
  return (
    <span className={inv.overdue ? "font-semibold text-[var(--color-danger-600)]" : "text-[var(--color-text-muted)]"}>
      {inv.daysSinceSale === 0 ? "hoy" : `hace ${inv.daysSinceSale} día${inv.daysSinceSale === 1 ? "" : "s"}`} · {inv.overdue ? "venció" : "vence"} {fmtDate(inv.dueAt)}
    </span>
  );
}

/** Registrar un pago a una factura al crédito: efectivo a la caja abierta o transferencia al banco. */
function CollectForm({ inv, branchId, onDone, onCancel }: { inv: CreditInvoice; branchId: string; onDone: () => void; onCancel: () => void }) {
  const [amount, setAmount] = useState(inv.balance.toFixed(2));
  const [method, setMethod] = useState<"CASH" | "TRANSFER">("CASH");
  const [accounts, setAccounts] = useState<BankAccountOption[]>([]);
  const [bankAccountId, setBankAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiFetch(`/api/master/treasury/bank-accounts?branchId=${encodeURIComponent(branchId)}&forPayments=true`)
      .then((r) => (r.ok ? r.json() : null))
      .then((raw) => setAccounts(raw ? (unwrapApiData(raw) as BankAccountOption[]) : []))
      .catch(() => setAccounts([]));
  }, [branchId]);

  async function submit() {
    const value = Number(amount);
    if (!(value > 0)) { toast.error("Escribe cuánto pagó"); return; }
    if (value > inv.balance + 0.005) { toast.error(`El saldo es ${money(inv.balance)}`); return; }
    if (method === "TRANSFER" && (!bankAccountId || !reference.trim())) { toast.error("Elige la cuenta y escribe la referencia"); return; }
    setBusy(true);
    try {
      const { ok, raw } = await postJson("/api/branch/credits/collect", {
        saleOrderId: inv.saleOrderId, amount: value, method,
        bankAccountId: method === "TRANSFER" ? bankAccountId : null, reference: method === "TRANSFER" ? reference.trim() : null,
      });
      if (!ok) { toast.error(errorMessage(raw, "No se pudo registrar el pago")); return; }
      toast.success(method === "CASH" ? "Pago anotado: entró a la caja." : "Pago anotado: entró al banco.");
      onDone();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 space-y-2 rounded-lg bg-[var(--color-surface-alt)] p-3">
      <div className="grid grid-cols-2 gap-2">
        {(["CASH", "TRANSFER"] as const).map((m) => (
          <button key={m} type="button" aria-pressed={method === m} onClick={() => setMethod(m)}
            className={`min-h-11 rounded-lg border-[1.5px] text-sm font-semibold ${method === m ? "border-[var(--color-master-500)] bg-[var(--color-master-50)] text-[var(--color-text)]" : "border-[var(--color-border)] text-[var(--color-text-secondary)]"}`}>
            {m === "CASH" ? "Efectivo (caja)" : "Transferencia"}
          </button>
        ))}
      </div>
      <Input label="Pagó (C$)" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} hint={`Saldo ${money(inv.balance)}`} />
      {method === "TRANSFER" ? (
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-sm font-medium text-[var(--color-text-secondary)]">
            Cuenta
            <select className="hm-input" value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)}>
              <option value="">Elige…</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.bankName} · {a.accountAlias}</option>)}
            </select>
          </label>
          <Input label="Referencia" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} />
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button size="sm" loading={busy} onClick={() => void submit()}>Registrar pago</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={onCancel}>Cancelar</Button>
      </div>
    </div>
  );
}

function InvoiceRow({ inv, branchId, showBranch, onChanged }: { inv: CreditInvoice; branchId?: string; showBranch?: boolean; onChanged?: () => void }) {
  const [collecting, setCollecting] = useState(false);
  const [showLines, setShowLines] = useState(false);
  const lines = inv.lines ?? [];
  return (
    <li className="rounded-lg border border-[var(--color-border)] p-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-[var(--color-text)]">{inv.customerName}</p>
          <p className="text-xs text-[var(--color-text-muted)]">
            {showBranch ? `${inv.branchCode} · ` : ""}{inv.orderNumber}{inv.customerPhone ? ` · ${inv.customerPhone}` : ""}{inv.pendingPickup ? " · retira después" : ""}
          </p>
          <p className="text-xs"><DueLabel inv={inv} /></p>
          {inv.cashHanded ? (
            <p className="text-xs font-semibold text-[var(--color-warning-700)]" data-testid="credit-invoice-cash-handed">Se le dieron {money(inv.cashHanded)} en efectivo en vez de producto</p>
          ) : null}
          {lines.length > 0 && !showLines ? (
            <p className="line-clamp-2 text-xs text-[var(--color-text-secondary)]">{lines.map((l) => `${qty2(l.quantity)} ${l.name}${l.cashQuantity ? ` (${qty2(l.cashQuantity)} en efectivo)` : ""}`).join(", ")}</p>
          ) : null}
          {lines.length > 0 ? (
            <button type="button" aria-expanded={showLines} className="min-h-9 text-xs font-semibold text-[var(--color-info-700)] hover:underline" onClick={() => setShowLines((v) => !v)}>
              {showLines ? "Ocultar productos" : `Ver productos (${lines.length})`}
            </button>
          ) : null}
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm font-bold tabular-nums text-[var(--color-text)]">{money(inv.balance)}</p>
          {inv.collected > 0 ? <p className="text-xs text-[var(--color-text-muted)]">de {money(inv.credit)}</p> : null}
          {branchId && !collecting && inv.balance > 0.005 ? (
            <button type="button" className="min-h-11 text-xs font-semibold text-[var(--color-info-700)] hover:underline" onClick={() => setCollecting(true)}>Registrar pago</button>
          ) : null}
        </div>
      </div>
      {showLines ? (
        <ul className="mt-1 divide-y divide-[var(--color-border)] rounded-lg bg-[var(--color-surface-alt)] px-3 text-xs" data-testid="credit-invoice-lines">
          {lines.map((l, i) => (
            <li key={i} className="flex items-baseline justify-between gap-3 py-1.5">
              <span className="min-w-0 text-[var(--color-text)]">
                <span className="font-semibold tabular-nums">{qty2(l.quantity)} {l.unit.toLowerCase()}</span> · {l.name}{l.brand ? <span className="text-[var(--color-text-muted)]"> · {l.brand}</span> : null}
                {l.cashQuantity ? <span className="block font-semibold text-[var(--color-warning-700)]">{l.cashQuantity >= l.quantity ? "Se lo llevó en efectivo" : `${qty2(l.cashQuantity)} en efectivo, ${qty2(l.quantity - l.cashQuantity)} entregado`}</span> : null}
              </span>
              <span className="shrink-0 tabular-nums text-[var(--color-text-secondary)]">{money(l.amount)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {collecting && branchId ? (
        <CollectForm inv={inv} branchId={branchId} onCancel={() => setCollecting(false)} onDone={() => { setCollecting(false); onChanged?.(); }} />
      ) : null}
    </li>
  );
}

function PickupRow({ p, canDeliver, showBranch, onChanged }: { p: PendingPickup; canDeliver: boolean; showBranch?: boolean; onChanged?: () => void }) {
  const [busy, setBusy] = useState(false);
  async function deliver() {
    if (!window.confirm(`¿${p.customerName ?? "El cliente"} ya retiró la factura ${p.orderNumber}?`)) return;
    setBusy(true);
    try {
      const { ok, raw } = await postJson("/api/branch/credits/deliver", { saleOrderId: p.saleOrderId });
      if (!ok) { toast.error(errorMessage(raw, "No se pudo marcar entregada")); return; }
      toast.success("Marcada como entregada");
      onChanged?.();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setBusy(false);
    }
  }
  const summary = p.lines.map((l) => `${qty2(l.quantity)} ${l.name}`).join(", ");
  return (
    <li className="flex items-start justify-between gap-3 rounded-lg border border-[var(--color-border)] p-3">
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-[var(--color-text)]">{p.customerName ?? "Cliente sin nombre"} · {p.orderNumber}</p>
        <p className="line-clamp-2 text-xs text-[var(--color-text-secondary)]">{summary}</p>
        <p className="text-xs text-[var(--color-text-muted)]">{showBranch ? `${p.branchCode} · ` : ""}{p.method === "CREDIT" ? "al crédito" : "pagada"}{p.paidAt ? ` el ${fmtDate(p.paidAt)}` : ""}{p.customerPhone ? ` · ${p.customerPhone}` : ""}</p>
      </div>
      {canDeliver ? <Button size="sm" variant="secondary" loading={busy} onClick={() => void deliver()}>Entregado</Button> : null}
    </li>
  );
}

/** Mi día y Caja: lo que los clientes deben, lo que vienen a retirar y lo ya entregado. Se oculta si no hay nada. */
export function BranchCreditPanel({ branchId }: { branchId: string }) {
  const [data, setData] = useState<{ invoices: CreditInvoice[]; pickups: PendingPickup[]; delivered?: DeliveredPickup[] } | null>(null);
  const load = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/branch/credits?branchId=${encodeURIComponent(branchId)}`);
      setData(r.ok ? (unwrapApiData(await r.json()) as { invoices: CreditInvoice[]; pickups: PendingPickup[]; delivered?: DeliveredPickup[] }) : null);
    } catch {
      setData(null);
    }
  }, [branchId]);
  useEffect(() => { void load(); }, [load]);

  const delivered = data?.delivered ?? [];
  if (!data || (data.invoices.length === 0 && data.pickups.length === 0 && delivered.length === 0)) return null;
  const owed = data.invoices.reduce((s, i) => s + i.balance, 0);
  const overdue = data.invoices.filter((i) => i.overdue).length;
  return (
    <Card className="flex flex-col gap-3">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
        <NotebookPen className="h-4 w-4 text-[var(--color-text-muted)]" aria-hidden /> Créditos y entregas
      </h2>
      {data.invoices.length > 0 ? (
        <section className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            Por cobrar · {money(owed)}{overdue ? <span className="text-[var(--color-danger-600)]"> · {overdue} vencida{overdue === 1 ? "" : "s"}</span> : null}
          </p>
          <ul className="space-y-2">{data.invoices.map((inv) => <InvoiceRow key={inv.saleOrderId} inv={inv} branchId={branchId} onChanged={() => void load()} />)}</ul>
        </section>
      ) : null}
      {data.pickups.length > 0 ? (
        <section className="space-y-2">
          <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            <PackageCheck className="h-3.5 w-3.5" aria-hidden /> Por entregar · {data.pickups.length}
          </p>
          <ul className="space-y-2">{data.pickups.map((p) => <PickupRow key={p.saleOrderId} p={p} canDeliver onChanged={() => void load()} />)}</ul>
        </section>
      ) : null}
      {delivered.length > 0 ? (
        <section className="space-y-2" data-testid="credit-delivered">
          <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
            <CheckCheck className="h-3.5 w-3.5" aria-hidden /> Entregadas · últimos 7 días
          </p>
          <ul className="space-y-1.5">
            {delivered.map((d) => (
              <li key={d.saleOrderId} className="rounded-lg bg-[var(--color-surface-alt)] px-3 py-2">
                <p className="truncate text-sm font-semibold text-[var(--color-text)]">{d.customerName ?? "Cliente sin nombre"} · {d.orderNumber}</p>
                <p className="line-clamp-2 text-xs text-[var(--color-text-secondary)]">{d.lines.map((l) => `${qty2(l.quantity)} ${l.name}`).join(", ")}</p>
                <p className="text-xs text-[var(--color-text-muted)]">Entregada{d.deliveredAt ? ` el ${fmtDateTimeShort(d.deliveredAt)}` : ""}{d.deliveredBy ? ` por ${d.deliveredBy}` : ""}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </Card>
  );
}

/** Master: crear un cliente o cambiar su límite y plazo. */
function CustomerEditor({ customer, onDone, onCancel }: { customer: CreditCustomer | null; onDone: () => void; onCancel: () => void }) {
  const [form, setForm] = useState({
    name: customer?.name ?? "", taxId: customer?.taxId ?? "", phone: customer?.phone ?? "",
    creditLimit: customer ? String(customer.limit) : "", termsDays: customer?.termsDays ?? 30,
    surchargePercent: customer?.surchargePercent ? String(customer.surchargePercent) : "",
  });
  const [busy, setBusy] = useState(false);
  async function save() {
    if (form.name.trim().length < 2) { toast.error("Escribe el nombre"); return; }
    const limit = Number(form.creditLimit);
    if (!(limit >= 0)) { toast.error("Escribe el límite de crédito"); return; }
    const surchargePercent = Number(form.surchargePercent || 0);
    if (!(surchargePercent >= 0 && surchargePercent <= 50)) { toast.error("El recargo va de 0% a 50%"); return; }
    setBusy(true);
    try {
      const { ok, raw } = await postJson("/api/master/credits", {
        customerId: customer?.id, name: form.name, taxId: form.taxId || null, phone: form.phone || null, creditLimit: limit, termsDays: form.termsDays, surchargePercent,
      });
      if (!ok) { toast.error(errorMessage(raw, "No se pudo guardar")); return; }
      toast.success("Cliente guardado");
      onDone();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-2 rounded-lg bg-[var(--color-surface-alt)] p-3">
      <Input label="Nombre" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} maxLength={160} />
      <div className="grid grid-cols-2 gap-2">
        <Input label="Cédula o RUC" value={form.taxId} onChange={(e) => setForm({ ...form, taxId: e.target.value })} maxLength={40} />
        <Input label="Teléfono" inputMode="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} maxLength={40} />
        <Input label="Límite de crédito (C$)" inputMode="decimal" value={form.creditLimit} onChange={(e) => setForm({ ...form, creditLimit: e.target.value })} />
        <Input label="Paga en (días)" inputMode="numeric" value={String(form.termsDays)} onChange={(e) => setForm({ ...form, termsDays: Number(e.target.value) || 0 })} />
        <Input label="Recargo al crédito (%)" inputMode="decimal" placeholder="0" value={form.surchargePercent} onChange={(e) => setForm({ ...form, surchargePercent: e.target.value })} />
      </div>
      <div className="flex gap-2">
        <Button size="sm" loading={busy} onClick={() => void save()}>Guardar</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={onCancel}>Cancelar</Button>
      </div>
    </div>
  );
}

/** Pantalla de Master: todo el crédito de la red, lo que falta entregar y los clientes con su límite. */
export function MasterCreditOverview() {
  const [data, setData] = useState<{ invoices: CreditInvoice[]; pickups: PendingPickup[]; customers: CreditCustomer[] } | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<CreditCustomer | "new" | null>(null);
  const [showPaid, setShowPaid] = useState(false);
  const load = useCallback(async () => {
    try {
      const r = await apiFetch("/api/master/credits");
      const raw = await r.json();
      if (!r.ok) { setError(errorMessage(raw, "No se pudo cargar el crédito")); return; }
      setData(unwrapApiData(raw) as typeof data);
    } catch {
      setError("Error de conexión");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (error) return <p className="text-sm text-[var(--color-danger-600)]">{error}</p>;
  if (!data) return <p className="text-sm text-[var(--color-text-muted)]">Cargando…</p>;

  const open = data.invoices.filter((i) => i.balance > 0.005);
  const shown = showPaid ? data.invoices : open;
  const owed = open.reduce((s, i) => s + i.balance, 0);
  const overdue = open.filter((i) => i.overdue);
  const stats = [
    { label: "Por cobrar", value: money(owed), sub: `${open.length} factura${open.length === 1 ? "" : "s"}` },
    { label: "Vencido", value: money(overdue.reduce((s, i) => s + i.balance, 0)), sub: `${overdue.length} factura${overdue.length === 1 ? "" : "s"}`, danger: overdue.length > 0 },
    { label: "Por entregar", value: String(data.pickups.length), sub: "facturas que retiran después" },
  ];

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        {stats.map((s) => (
          <Card key={s.label} className="flex flex-col gap-0.5">
            <span className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{s.label}</span>
            <span className={`text-2xl font-bold tabular-nums ${s.danger ? "text-[var(--color-danger-600)]" : "text-[var(--color-text)]"}`}>{s.value}</span>
            <span className="text-xs text-[var(--color-text-muted)]">{s.sub}</span>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[var(--color-text)]">Facturas al crédito</h2>
            <label className="flex min-h-11 items-center gap-2 text-xs text-[var(--color-text-secondary)]">
              <input type="checkbox" checked={showPaid} onChange={(e) => setShowPaid(e.target.checked)} /> Ver también las pagadas
            </label>
          </div>
          {shown.length === 0 ? <p className="text-sm text-[var(--color-text-muted)]">No hay facturas al crédito pendientes.</p> : (
            <ul className="space-y-2">{shown.map((inv) => <InvoiceRow key={inv.saleOrderId} inv={inv} showBranch />)}</ul>
          )}
          <p className="text-xs text-[var(--color-text-muted)]">Los pagos los registra la sucursal desde Mi día: el efectivo entra a su caja abierta.</p>
        </Card>

        <Card className="flex flex-col gap-3">
          <h2 className="text-sm font-semibold text-[var(--color-text)]">Por entregar</h2>
          {data.pickups.length === 0 ? <p className="text-sm text-[var(--color-text-muted)]">No hay facturas pendientes de entrega.</p> : (
            <ul className="space-y-2">{data.pickups.map((p) => <PickupRow key={p.saleOrderId} p={p} canDeliver={false} showBranch />)}</ul>
          )}
        </Card>
      </div>

      <Card className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[var(--color-text)]">Clientes con crédito</h2>
          {editing === null ? <Button size="sm" variant="secondary" onClick={() => setEditing("new")}>Nuevo cliente</Button> : null}
        </div>
        {editing === "new" ? <CustomerEditor customer={null} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); void load(); }} /> : null}
        {data.customers.length === 0 ? <p className="text-sm text-[var(--color-text-muted)]">Todavía no hay clientes. Créalos aquí o desde el cobro con “Cliente nuevo”.</p> : (
          <ul className="divide-y divide-[var(--color-border)]">
            {data.customers.map((c) => (
              <li key={c.id} className="py-2">
                {editing !== "new" && editing?.id === c.id ? (
                  <CustomerEditor customer={c} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); void load(); }} />
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-[var(--color-text)]">{c.name}</p>
                      <p className="text-xs text-[var(--color-text-muted)]">{[c.taxId, c.phone].filter(Boolean).join(" · ") || "—"} · paga en {c.termsDays} días{c.surchargePercent > 0 ? ` · recargo ${c.surchargePercent}%` : ""}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-3 text-right">
                      <span className="text-xs text-[var(--color-text-secondary)]">Debe <strong className="text-[var(--color-text)]">{money(c.outstanding)}</strong><br />de {money(c.limit)}</span>
                      <button type="button" className="min-h-11 px-2 text-xs font-semibold text-[var(--color-info-700)] hover:underline" onClick={() => setEditing(c)}>Editar</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

/** Centro Master: resumen de una línea con enlace; se oculta si no hay crédito ni entregas pendientes. */
export function MasterCreditSummaryCard() {
  const [data, setData] = useState<{ invoices: CreditInvoice[]; pickups: PendingPickup[] } | null>(null);
  useEffect(() => {
    apiFetch("/api/master/credits")
      .then((r) => (r.ok ? r.json() : null))
      .then((raw) => setData(raw ? (unwrapApiData(raw) as { invoices: CreditInvoice[]; pickups: PendingPickup[] }) : null))
      .catch(() => setData(null));
  }, []);
  const open = data?.invoices.filter((i) => i.balance > 0.005) ?? [];
  if (!data || (open.length === 0 && data.pickups.length === 0)) return null;
  const overdue = open.filter((i) => i.overdue).length;
  return (
    <Card className="flex flex-wrap items-center justify-between gap-3">
      <p className="flex items-center gap-2 text-sm text-[var(--color-text)]">
        <NotebookPen className="h-4 w-4 text-[var(--color-text-muted)]" aria-hidden />
        <span>
          Por cobrar <strong>{money(open.reduce((s, i) => s + i.balance, 0))}</strong> en {open.length} factura{open.length === 1 ? "" : "s"}
          {overdue ? <strong className="text-[var(--color-danger-600)]"> · {overdue} vencida{overdue === 1 ? "" : "s"}</strong> : null}
          {data.pickups.length ? <> · {data.pickups.length} por entregar</> : null}
        </span>
      </p>
      <Link href="/app/master/credits" className="flex min-h-11 items-center text-sm font-semibold text-[var(--color-info-700)] hover:underline">Ver créditos →</Link>
    </Card>
  );
}
