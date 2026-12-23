"use client";

import { useEffect, useState } from "react";
import { X, Check } from "lucide-react";
import toast from "react-hot-toast";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { money, formatBankAccountOption } from "@/lib/format";
import { CATEGORY_LABELS } from "@/components/expenses/expense-manager.types";

type BankAccountOption = { id: string; type: string; bankName: string; accountAlias: string; accountNumber: string; currencyCode: string; isActive: boolean; owner: string | null };
type OpenOrder = { purchaseOrderId: string; orderNumber: string; balance: number; supplierName: string };

/** Qué pasó con el dinero que falta. DEPOSIT usa el depósito directo de siempre; OWNER es un gasto "Personal del dueño". */
const SHORTAGE_REASONS = [
  { key: "DEPOSIT", label: "Lo deposité al banco" },
  { key: "EXPENSE", label: "Pagué un gasto" },
  { key: "SUPPLIER", label: "Pagué un pedido a un proveedor" },
  { key: "OWNER", label: "Lo tomó el dueño" },
  { key: "UNKNOWN", label: "No sé" },
] as const;
type ShortageReason = (typeof SHORTAGE_REASONS)[number]["key"];

/** En qué se gastó: sin planilla (se sincroniza sola) ni "Personal del dueño" (tiene su propio botón). */
const EXPENSE_CATEGORIES = Object.keys(CATEGORY_LABELS).filter((c) => c !== "PAYROLL" && c !== "OWNER_PERSONAL");

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Contar lo guardado en la sucursal. El sistema dice cuánto debería haber;
 * Master anota cuánto hay y explica la diferencia. Cada explicación crea el
 * movimiento que faltaba, y cuando el número cuadra queda escrito el conteo.
 */
export function RetainedCountSheet({
  open, onClose, branchId, branchName, systemAmount, accounts, onChanged,
}: {
  open: boolean;
  onClose: () => void;
  branchId: string;
  branchName: string;
  systemAmount: number;
  accounts: BankAccountOption[];
  /** Algo cambió en lo guardado: el padre vuelve a cargar los números. */
  onChanged: () => void;
}) {
  const nioAccounts = accounts.filter((a) => a.type === "BANK" && a.isActive && a.currencyCode === "NIO");
  const [system, setSystem] = useState(systemAmount);
  const [counted, setCounted] = useState("");
  const [reason, setReason] = useState<ShortageReason>("DEPOSIT");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [category, setCategory] = useState(EXPENSE_CATEGORIES[0]);
  const [bankAccountId, setBankAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [orders, setOrders] = useState<OpenOrder[]>([]);
  const [purchaseOrderId, setPurchaseOrderId] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setSystem(systemAmount);
    setCounted("");
    setReason("DEPOSIT");
    setNote("");
    setReference("");
    setPurchaseOrderId("");
    // Solo al abrir: mientras está abierta, `system` se actualiza con cada explicación.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, branchId]);

  useEffect(() => {
    if (!open || reason !== "SUPPLIER" || orders.length > 0) return;
    apiFetch("/api/master/treasury/payables?onlyOpen=true")
      .then((r) => (r.ok ? r.json() : null))
      .then((raw) => {
        const bySupplier = (unwrapApiData(raw) as Array<{ supplierName: string; orders: Array<{ purchaseOrderId: string; orderNumber: string; balance: number }> }> | null) ?? [];
        setOrders(bySupplier.flatMap((s) => s.orders.map((o) => ({ ...o, supplierName: s.supplierName }))));
      })
      .catch(() => undefined);
  }, [open, reason, orders.length]);

  const hasCount = counted.trim() !== "" && Number.isFinite(Number(counted)) && Number(counted) >= 0;
  const countedNumber = hasCount ? round2(Number(counted)) : 0;
  const difference = hasCount ? round2(countedNumber - system) + 0 : 0;
  const pending = Math.abs(difference);

  // Cada vez que cambia lo que falta, el monto a explicar vuelve a ser todo lo pendiente.
  useEffect(() => { setAmount(pending > 0 ? pending.toFixed(2) : ""); }, [pending]);

  if (!open) return null;

  const amountNumber = round2(Number(amount) || 0);
  const selectedOrder = orders.find((o) => o.purchaseOrderId === purchaseOrderId) ?? null;
  const accountId = bankAccountId || nioAccounts[0]?.id || "";

  const problem = (() => {
    if (amountNumber <= 0) return "Escribe el monto";
    if (amountNumber > pending + 0.005) return `Solo ${difference < 0 ? "faltan" : "sobran"} ${money(pending)}`;
    if (difference > 0) return null;
    if (reason === "DEPOSIT" && !accountId) return "No hay cuenta en córdobas";
    if (reason === "EXPENSE" && note.trim().length < 5) return "Escribe qué se pagó";
    if (reason === "SUPPLIER" && !selectedOrder) return "Elige el pedido";
    if (reason === "SUPPLIER" && selectedOrder && amountNumber > selectedOrder.balance + 0.005) return `Ese pedido debe ${money(selectedOrder.balance)}`;
    return null;
  })();

  async function post(url: string, body: unknown) {
    const res = await apiFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const raw = await res.json().catch(() => null);
    if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo registrar.");
    return unwrapApiData(raw) as { systemAmount?: number } | null;
  }

  async function explain() {
    if (busy || problem) return; // el doble clic no puede registrar dos movimientos
    setBusy(true);
    try {
      if (difference < 0 && reason === "DEPOSIT") {
        await post("/api/master/treasury/branch-deposits", { branchId, bankAccountId: accountId, amount: amountNumber, referenceNumber: reference.trim() || undefined, notes: "Depósito anotado al contar lo guardado" });
        setSystem((s) => round2(s - amountNumber));
      } else {
        const kind = difference > 0 ? "SURPLUS" : reason === "OWNER" ? "EXPENSE" : reason;
        const data = await post("/api/master/treasury/retained-count", {
          branchId,
          countedAmount: countedNumber,
          explain: {
            kind,
            amount: amountNumber,
            note: reason === "OWNER" && difference < 0 ? (note.trim() || "Retiro del dueño") : note.trim() || null,
            category: kind === "EXPENSE" ? (reason === "OWNER" ? "OWNER_PERSONAL" : category) : null,
            purchaseOrderId: kind === "SUPPLIER" ? purchaseOrderId : null,
          },
        });
        setSystem((s) => data?.systemAmount ?? round2(s + (difference > 0 ? amountNumber : -amountNumber)));
      }
      toast.success(`${money(amountNumber)} anotados.`);
      setNote("");
      setReference("");
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo registrar.");
    } finally {
      setBusy(false);
    }
  }

  async function saveCount() {
    if (busy) return;
    setBusy(true);
    try {
      await post("/api/master/treasury/retained-count", { branchId, countedAmount: countedNumber });
      toast.success(`Conteo guardado: ${money(countedNumber)} en ${branchName}.`);
      onChanged();
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar el conteo.");
    } finally {
      setBusy(false);
    }
  }

  const field = "block text-xs font-medium text-[var(--color-text-secondary)]";

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" onClick={busy ? undefined : onClose} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Contar lo guardado"
        data-testid="retained-count-sheet"
        className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[90vh] max-w-lg flex-col gap-3 overflow-y-auto rounded-t-2xl border-t border-[var(--color-border)] bg-[var(--color-surface)] p-5 shadow-2xl sm:inset-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl"
      >
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-[var(--color-text)]">Contar lo guardado</h3>
            <p className="text-xs text-[var(--color-text-muted)]">{branchName}</p>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy} icon={<X className="h-4 w-4" />}>Cerrar</Button>
        </div>

        <div className="rounded-lg bg-[var(--color-surface-alt)] p-3">
          <p className="text-xs text-[var(--color-text-muted)]">El sistema dice que hay guardado</p>
          <p className="font-mono text-lg font-bold tabular-nums text-[var(--color-text)]" data-testid="retained-count-system">{money(system)}</p>
        </div>

        <label className={field}>
          ¿Cuánto hay de verdad? (C$)
          <Input className="mt-1" type="number" inputMode="decimal" min="0" step="0.01" value={counted} onChange={(e) => setCounted(e.target.value)} disabled={busy} autoFocus />
        </label>

        {hasCount && difference === 0 ? (
          <div className="space-y-3">
            <p className="rounded-lg border border-[var(--color-success-200)] bg-[var(--color-success-50)] px-3 py-2 text-sm font-semibold text-[var(--color-success-700)]" data-testid="retained-count-ok">
              Cuadra: lo contado es igual a lo del sistema.
            </p>
            <Button variant="success" className="w-full" onClick={() => void saveCount()} loading={busy} icon={<Check className="h-4 w-4" />}>Guardar conteo</Button>
          </div>
        ) : null}

        {hasCount && difference !== 0 ? (
          <div className="space-y-3">
            <p className="rounded-lg border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] px-3 py-2 text-sm font-semibold text-[var(--color-danger-600)]" data-testid="retained-count-difference">
              {difference < 0 ? `Faltan ${money(pending)}. ¿Qué pasó con ese dinero?` : `Sobran ${money(pending)}.`}
            </p>

            {difference < 0 ? (
              <div className="grid gap-1.5" role="radiogroup" aria-label="Qué pasó con el dinero">
                {SHORTAGE_REASONS.map((r) => (
                  <label key={r.key} className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm ${reason === r.key ? "border-[var(--color-master-700)] bg-[var(--color-surface-alt)] font-semibold" : "border-[var(--color-border)]"} text-[var(--color-text)]`}>
                    <input type="radio" name="retained-reason" checked={reason === r.key} onChange={() => setReason(r.key)} disabled={busy} />
                    {r.label}
                  </label>
                ))}
              </div>
            ) : null}

            <label className={field}>
              Monto (C$)
              <Input className="mt-1" type="number" inputMode="decimal" min="0" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} />
            </label>

            {difference < 0 && reason === "DEPOSIT" ? (
              <>
                <label className={field}>
                  Cuenta
                  <select className="hm-input mt-1 w-full rounded-lg" value={accountId} onChange={(e) => setBankAccountId(e.target.value)} disabled={busy}>
                    {nioAccounts.map((a) => <option key={a.id} value={a.id}>{formatBankAccountOption(a)}</option>)}
                  </select>
                </label>
                <label className={field}>
                  Número de comprobante (si lo tienes)
                  <Input className="mt-1" value={reference} onChange={(e) => setReference(e.target.value)} disabled={busy} />
                </label>
              </>
            ) : null}

            {difference < 0 && reason === "EXPENSE" ? (
              <label className={field}>
                En qué se gastó
                <select className="hm-input mt-1 w-full rounded-lg" value={category} onChange={(e) => setCategory(e.target.value)} disabled={busy}>
                  {EXPENSE_CATEGORIES.map((c) => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
                </select>
              </label>
            ) : null}

            {difference < 0 && reason === "SUPPLIER" ? (
              <label className={field}>
                Pedido
                <select className="hm-input mt-1 w-full rounded-lg" value={purchaseOrderId} onChange={(e) => setPurchaseOrderId(e.target.value)} disabled={busy}>
                  <option value="">{orders.length === 0 ? "No hay pedidos por pagar" : "Elige el pedido"}</option>
                  {orders.map((o) => <option key={o.purchaseOrderId} value={o.purchaseOrderId}>{o.orderNumber} · {o.supplierName} · debe {money(o.balance)}</option>)}
                </select>
              </label>
            ) : null}

            {difference > 0 || reason !== "DEPOSIT" ? (
              <label className={field}>
                {difference < 0 && reason === "EXPENSE" ? "Qué se pagó" : "Nota (si quieres)"}
                <Input className="mt-1" value={note} onChange={(e) => setNote(e.target.value)} disabled={busy} placeholder={difference < 0 && reason === "EXPENSE" ? "Ej.: recibo de luz de noviembre" : ""} />
              </label>
            ) : null}

            {difference < 0 && reason === "UNKNOWN" ? (
              <p className="text-xs text-[var(--color-text-muted)]">Queda anotado como faltante sin explicar, con tu nombre y la fecha.</p>
            ) : null}

            <Button className="w-full" onClick={() => void explain()} disabled={Boolean(problem)} loading={busy}>
              {problem ?? (difference > 0 ? `Anotar sobrante de ${money(amountNumber)}` : `Anotar ${money(amountNumber)}`)}
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}
