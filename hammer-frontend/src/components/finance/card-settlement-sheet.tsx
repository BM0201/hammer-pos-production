"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { X, Landmark } from "lucide-react";
import { apiFetch } from "@/lib/client/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import toast from "react-hot-toast";
import { money, formatBankAccountOption } from "@/lib/format";

type BankAccountOption = {
  id: string;
  type: string;
  bankName: string;
  accountAlias: string;
  accountNumber: string;
  currencyCode: string;
  isActive: boolean;
  owner: string | null;
};

/**
 * prompt-tesoreria-cerrar-circuito.md H-1/Fase 2 — confirmar que el
 * adquirente liquidó: SETTLEMENT baja por el BRUTO, el banco elegido sube
 * por el NETO (bruto − comisión), y la comisión queda registrada aparte
 * (CARD_FEE) como gasto financiero. El neto se muestra calculado ANTES de
 * confirmar — mismo principio que DirectDepositSheet (nunca escribir en
 * masa/con dinero real sin mostrar antes qué va a pasar).
 *
 * prompt-tesoreria-depositos.md Fase 2 — confirmCardSettlementTx exige que
 * la cuenta destino tenga la MISMA moneda que la cuenta de liquidación (no
 * "solo córdobas": no se captura tipo de cambio, así que mezclar monedas
 * dejaría un monto mal denominado sin ningún tipo de cambio real aplicado).
 * Las cuentas de otra moneda se MUESTRAN deshabilitadas, no se ocultan.
 */
/** Comisión que propone el %: bruto × % ÷ 100, a centavos. */
const feeFor = (gross: number, percent: number) => (Math.round(gross * percent) / 100).toFixed(2);

export function CardSettlementSheet({
  settlementAccountId,
  settlementBalance,
  settlementCurrencyCode,
  savedFeePercent,
  accounts,
  open,
  onClose,
  onDone,
}: {
  settlementAccountId: string;
  settlementBalance: number;
  settlementCurrencyCode: string;
  /** % de comisión guardado en la cuenta por liquidar (el último que se usó); null = nunca se ha puesto. */
  savedFeePercent: number | null;
  accounts: BankAccountOption[];
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const bankAccounts = accounts.filter((a) => a.type === "BANK" && a.isActive);
  const eligibleAccounts = bankAccounts.filter((a) => a.currencyCode === settlementCurrencyCode);

  const [grossAmount, setGrossAmount] = useState(settlementBalance.toFixed(2));
  const [feePercent, setFeePercent] = useState("");
  const [feeAmount, setFeeAmount] = useState("0.00");
  const [bankAccountId, setBankAccountId] = useState("");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const firstInputFieldRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<Element | null>(null);

  useEffect(() => {
    if (!open) return;
    setGrossAmount(settlementBalance.toFixed(2));
    setFeePercent(savedFeePercent ? String(savedFeePercent) : "");
    setFeeAmount(feeFor(settlementBalance, savedFeePercent ?? 0));
    setBankAccountId((prev) => (prev && eligibleAccounts.some((a) => a.id === prev) ? prev : eligibleAccounts[0]?.id ?? ""));
    setReferenceNumber("");
    setNotes("");
    returnFocusRef.current = document.activeElement;
    setTimeout(() => firstInputFieldRef.current?.focus(), 50);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, settlementAccountId]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
        return;
      }
      if (e.key !== "Tab" || !containerRef.current) return;
      const focusable = containerRef.current.querySelectorAll<HTMLElement>(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Con % puesto, la comisión se propone sola al cambiar el bruto o el %; se puede corregir a mano con lo que diga el banco.
  function changeGross(value: string) {
    setGrossAmount(value);
    if (Number(feePercent) > 0) setFeeAmount(feeFor(Number(value) || 0, Number(feePercent)));
  }
  function changePercent(value: string) {
    setFeePercent(value);
    setFeeAmount(feeFor(Number(grossAmount) || 0, Number(value) || 0));
  }

  function handleClose() {
    onClose();
    setTimeout(() => {
      if (returnFocusRef.current instanceof HTMLElement) returnFocusRef.current.focus();
    }, 50);
  }

  if (!open) return null;

  const grossNumber = Number(grossAmount) || 0;
  const feeNumber = Number(feeAmount) || 0;
  const percentNumber = Number(feePercent) || 0;
  const netAmount = Math.max(0, grossNumber - feeNumber);
  const overCap = grossNumber > settlementBalance + 0.01;
  const feeTooHigh = feeNumber >= grossNumber && grossNumber > 0;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return; // el doble click no puede generar dos liquidaciones — este endpoint mueve dinero real.
    if (!bankAccountId) { toast.error("Selecciona la cuenta destino."); return; }
    if (grossNumber <= 0) { toast.error("El monto bruto debe ser mayor que 0."); return; }
    if (overCap) { toast.error(`El monto no puede superar lo que hay por liquidar (${money(settlementBalance)}).`); return; }
    if (feeTooHigh) { toast.error("La comisión no puede ser mayor o igual al monto bruto."); return; }

    setSubmitting(true);
    try {
      const res = await apiFetch("/api/master/treasury/card-settlements", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settlementAccountId,
          bankAccountId,
          grossAmount: grossNumber,
          feeAmount: feeNumber,
          feePercent: percentNumber > 0 ? percentNumber : undefined,
          referenceNumber: referenceNumber.trim() || undefined,
          notes: notes.trim() || undefined,
        }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo confirmar la liquidación.");
      const account = eligibleAccounts.find((a) => a.id === bankAccountId);
      toast.success(`Liquidación de ${money(netAmount)} neto acreditada en ${account?.bankName ?? "la cuenta"}.`);
      onDone();
      handleClose();
    } catch (error) {
      // Error → el sheet queda ABIERTO con los datos intactos, nunca se cierra con un fallo.
      toast.error(error instanceof Error ? error.message : "No se pudo confirmar la liquidación.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/50" onClick={submitting ? undefined : handleClose} aria-hidden="true" />
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-label="Confirmar liquidación de tarjeta"
        className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[90vh] max-w-lg flex-col gap-3 overflow-y-auto rounded-t-2xl border-t border-[var(--color-border)] bg-[var(--color-surface)] p-5 shadow-2xl sm:inset-auto sm:left-1/2 sm:top-1/2 sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl"
      >
        <div className="flex flex-none items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold text-[var(--color-text)]">Confirmar liquidación</h3>
            <p className="text-xs text-[var(--color-text-muted)]">Por liquidar: {money(settlementBalance)}</p>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={handleClose} disabled={submitting} icon={<X className="h-4 w-4" />}>Cerrar</Button>
        </div>

        {eligibleAccounts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-surface-alt)] p-4 text-center text-sm">
            <Landmark className="mx-auto mb-2 h-5 w-5 text-[var(--color-text-soft)]" aria-hidden="true" />
            <p className="text-[var(--color-text-muted)]">No hay cuentas activas en {settlementCurrencyCode === "USD" ? "dólares" : "córdobas"}.</p>
            <Link href="/app/master/treasury" className="mt-2 inline-block text-xs font-semibold text-[var(--color-pay)] hover:underline">
              Ir a Cuentas bancarias
            </Link>
          </div>
        ) : (
          <form onSubmit={submit} className="flex-none space-y-3">
            <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
              Monto bruto liquidado
              <div className="mt-1 flex items-center gap-2">
                <Input
                  ref={firstInputFieldRef}
                  type="number"
                  step="0.01"
                  min="0.01"
                  value={grossAmount}
                  onChange={(e) => changeGross(e.target.value)}
                  className={overCap ? "border-[var(--color-danger-400)]" : ""}
                  required
                />
                <Button type="button" variant="secondary" size="sm" onClick={() => changeGross(settlementBalance.toFixed(2))}>Todo</Button>
              </div>
              <p className={["mt-1 text-[0.6875rem]", overCap ? "font-semibold text-[var(--color-danger-600)]" : "text-[var(--color-text-soft)]"].join(" ")}>
                Máximo por liquidar: {money(settlementBalance)}
              </p>
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
                % de comisión
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  max="100"
                  value={feePercent}
                  onChange={(e) => changePercent(e.target.value)}
                  placeholder="Ej.: 3.5"
                  className="mt-1"
                  data-testid="card-settlement-fee-percent"
                />
              </label>
              <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
                Comisión del adquirente
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={feeAmount}
                  onChange={(e) => setFeeAmount(e.target.value)}
                  className={["mt-1", feeTooHigh ? "border-[var(--color-danger-400)]" : ""].join(" ")}
                  data-testid="card-settlement-fee-amount"
                />
              </label>
            </div>
            <p className="-mt-2 text-[0.6875rem] text-[var(--color-text-soft)]">
              El % queda guardado para la próxima liquidación. Si el banco cobró otra cosa, corrige la comisión a mano.
            </p>

            <div className="rounded-lg bg-[var(--color-surface-alt)] p-3 text-sm">
              <span className="text-[var(--color-text-muted)]">Neto a acreditar: </span>
              <span className="font-bold text-[var(--color-text)]">{money(netAmount)}</span>
            </div>

            <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
              Cuenta destino
              <select className="hm-input mt-1 w-full" value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)} required>
                {bankAccounts.map((a) => (
                  <option key={a.id} value={a.id} disabled={a.currencyCode !== settlementCurrencyCode}>
                    {formatBankAccountOption({ ...a, accountAlias: a.owner ?? a.accountAlias })}
                    {a.currencyCode !== settlementCurrencyCode ? " — no coincide con la moneda a liquidar" : ""}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
              Referencia (opcional)
              <Input value={referenceNumber} onChange={(e) => setReferenceNumber(e.target.value)} placeholder="No. de liquidación del adquirente" className="mt-1" />
            </label>

            <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
              Notas (opcional)
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} className="mt-1" />
            </label>

            <Button type="submit" variant="success" loading={submitting} disabled={overCap || feeTooHigh} className="w-full">
              Confirmar liquidación {netAmount > 0 ? `· ${money(netAmount)} neto` : ""}
            </Button>
          </form>
        )}
      </div>
    </>
  );
}
