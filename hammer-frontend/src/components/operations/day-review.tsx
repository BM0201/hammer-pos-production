"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, PenLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { money, fmtTimeShort } from "@/lib/format";
import { splitCashDifference } from "@/components/operations/confirm-day-dialog";
import { UsdSalesLine, type UsdSales } from "@/components/operations/usd-sales-line";
import type { DayChecklist } from "@/components/operations/operational-day-checklist";

type Person = { username: string; fullName?: string | null } | null | undefined;

type ReviewSession = {
  id?: string;
  status: string;
  openedAt?: string | null;
  closedAt?: string | null;
  openingAmount: number;
  expectedCashAmount: number;
  countedCashAmount: number;
  differenceAmount?: number | null;
  cashFundClosedAmount?: number | null;
  expectedUsdAmount?: number | null;
  countedUsdAmount?: number | null;
  countedUsdRate?: number | null;
  requiresReview?: boolean;
  physicalCashBox?: { code: string; description?: string | null } | null;
  openedBy?: Person;
  closedBy?: Person;
};

/**
 * Lo que el servidor calcula del día (calculateOperationalSummaryTx). Un día
 * confirmado trae el mismo objeto congelado (reviewSummaryJson); los días
 * viejos pueden no traer los campos nuevos, por eso casi todo es opcional.
 */
export type DaySummary = {
  salesTotal?: number | null;
  paidSalesCount?: number | null;
  pendingPaymentTotal?: number | null;
  pendingPaymentCount?: number | null;
  cancelledSalesTotal?: number | null;
  cancelledSalesCount?: number | null;
  cashTenderNetTotal?: number | null;
  cardTenderTotal?: number | null;
  transferTenderTotal?: number | null;
  otherTenderTotal?: number | null;
  creditTenderTotal?: number | null;
  retentionTenderTotal?: number | null;
  usdSales?: UsdSales | null;
  refunds?: { total: number; count: number } | null;
  cashMovements?: { inflows: number; outflows: number; expenses: number } | null;
  expectedCashTotal?: number | null;
  expectedCashPendingReviewTotal?: number | null;
  countedCashTotal?: number | null;
  cashDifferenceTotal?: number | null;
  expensesOffDrawer?: { count: number; total: number; items: Array<{ description: string; amount: number }> } | null;
  lateOfflineSyncCount?: number | null;
  cashSessions?: ReviewSession[];
};

const num = (v: number | string | null | undefined) => Number(v ?? 0);
const signed = (v: number) => (Math.abs(v) < 0.005 ? "cuadra" : `${v > 0 ? "+" : "−"}${money(Math.abs(v))}`);
const who = (p: Person) => (p ? p.fullName || p.username : null);

/** Faltante / Sobrante / Cuadró con su color — el texto lo dice, el color solo acompaña. */
export function cashDiffTone(diff: number, tolerance: number) {
  if (Math.abs(diff) < 0.005) return { label: "Cuadró", color: "var(--color-success-700)" };
  const over = Math.abs(diff) > tolerance;
  return {
    label: diff > 0 ? "Sobrante" : "Faltante",
    color: over ? (diff < 0 ? "var(--color-danger-700)" : "var(--color-warning-700)") : "var(--color-text-secondary)",
  };
}

const UNCOUNTED = ["OPEN", "RECONCILING", "AUTO_CLOSED_PENDING_REVIEW"];

const SESSION_STATE: Record<string, { label: string; tone: "ok" | "warn" }> = {
  OPEN: { label: "sigue abierta", tone: "warn" },
  RECONCILING: { label: "contando", tone: "warn" },
  AUTO_CLOSED_PENDING_REVIEW: { label: "se cerró sola · falta contar", tone: "warn" },
  CLOSED: { label: "cerrada", tone: "ok" },
};

function Block({ title, right, children }: { title: string; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5">
      <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--color-text-muted)]">{title}</h3>
        {right}
      </div>
      {children}
    </section>
  );
}

function Line({ label, value, strong, hint }: { label: string; value: React.ReactNode; strong?: boolean; hint?: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 text-sm">
      <span className="text-[var(--color-text-secondary)]">
        {label}
        {hint ? <span className="ml-1.5 text-xs text-[var(--color-text-muted)]">{hint}</span> : null}
      </span>
      <span className={`hm-num tabular-nums ${strong ? "font-bold text-[var(--color-text)]" : "text-[var(--color-text)]"}`}>{value}</span>
    </div>
  );
}

type Props = {
  summary: DaySummary | null;
  checklist?: DayChecklist | null;
  /** Tolerancia de diferencia de caja de ESTA sucursal. */
  tolerance: number;
  /** Sin onConfirm la revisión es solo lectura (historial). */
  onConfirm?: (note: string) => Promise<void>;
};

/**
 * Revisión de un día, de arriba hacia abajo en el orden en que se revisa:
 * cuánto se vendió y cómo se cobró → si la caja cuadró → caja por caja →
 * lo que pide atención → firma. Los números son los del servidor; aquí solo
 * se ordenan y se explican.
 */
export function DayReview({ summary, checklist, tolerance, onConfirm }: Props) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (!summary) {
    return <p className="py-6 text-center text-sm text-[var(--color-text-muted)]" role="status">Calculando el día…</p>;
  }

  const diff = num(summary.cashDifferenceTotal);
  // Una caja sin contar deja la diferencia en 0: no es "Cuadró".
  const uncounted = (summary.cashSessions ?? []).some((s) => UNCOUNTED.includes(s.status));
  const tone = uncounted ? { label: "Sin contar", color: "var(--color-warning-700)" } : cashDiffTone(diff, tolerance);
  const split = splitCashDifference(summary.cashSessions);
  const offDrawer = diff < 0 && summary.expensesOffDrawer && summary.expensesOffDrawer.total > 0 ? summary.expensesOffDrawer : null;
  const pendingReviewCash = num(summary.expectedCashPendingReviewTotal);
  const moves = summary.cashMovements;
  const methods = summary.cashTenderNetTotal == null ? [] : [
    { label: "Efectivo", value: num(summary.cashTenderNetTotal) },
    { label: "Tarjeta", value: num(summary.cardTenderTotal) },
    { label: "Transferencia", value: num(summary.transferTenderTotal) },
    ...(num(summary.otherTenderTotal) > 0 ? [{ label: "Otros", value: num(summary.otherTenderTotal) }] : []),
    ...(num(summary.creditTenderTotal) > 0 ? [{ label: "Al crédito (no entró a caja)", value: num(summary.creditTenderTotal) }] : []),
    ...(num(summary.retentionTenderTotal) > 0 ? [{ label: "Retención (constancia)", value: num(summary.retentionTenderTotal) }] : []),
  ];
  const extras = [
    num(summary.pendingPaymentCount) > 0 && `${summary.pendingPaymentCount} por cobrar (${money(summary.pendingPaymentTotal)})`,
    num(summary.cancelledSalesCount) > 0 && `${summary.cancelledSalesCount} anulada(s) (${money(summary.cancelledSalesTotal)})`,
    num(summary.refunds?.count) > 0 && `${summary.refunds!.count} devolución(es) (${money(summary.refunds!.total)})`,
  ].filter(Boolean) as string[];

  const attention = checklist?.attention ?? [];
  const needsNote = attention.length > 0;
  const noteOk = !needsNote || note.trim().length >= 5;

  async function confirm() {
    if (!onConfirm) return;
    setBusy(true);
    try { await onConfirm(note.trim()); } finally { setBusy(false); }
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-2">
        {/* ── 1. Ventas ── */}
        <Block
          title="Ventas del día"
          right={summary.paidSalesCount != null ? <span className="text-xs text-[var(--color-text-muted)]">{summary.paidSalesCount} venta(s) cobrada(s)</span> : null}
        >
          <p className="hm-num text-left text-2xl font-bold tabular-nums text-[var(--color-text)]">{money(summary.salesTotal)}</p>
          {methods.length > 0 && (
            <div className="mt-2 divide-y divide-[var(--color-border)]">
              {methods.map((m) => <Line key={m.label} label={m.label} value={money(m.value)} />)}
            </div>
          )}
          <div className="mt-2"><UsdSalesLine usdSales={summary.usdSales} /></div>
          {extras.length > 0 && <p className="mt-2 text-xs text-[var(--color-text-muted)]">{extras.join(" · ")}</p>}
        </Block>

        {/* ── 2. Caja ── */}
        <Block
          title="Cuadre de caja"
          right={<span className="text-xs text-[var(--color-text-muted)]">tolerancia {money(tolerance)}</span>}
        >
          <p className="flex items-baseline gap-2">
            <span className="text-sm font-bold" style={{ color: tone.color }}>{tone.label}</span>
            {!uncounted && Math.abs(diff) >= 0.005 && <span className="hm-num text-2xl font-bold tabular-nums" style={{ color: tone.color }}>{money(Math.abs(diff))}</span>}
            {!uncounted && Math.abs(diff) > tolerance && <span className="text-xs font-semibold" style={{ color: tone.color }}>· fuera de tolerancia</span>}
          </p>
          <div className="mt-2 divide-y divide-[var(--color-border)]">
            {split ? (
              <>
                <Line label="Venta en efectivo" hint="debía → contaron" value={<>{money(split.salesExpected)} → {money(split.salesCounted)}</>} />
                <Line label="Sencillo" hint="abrió → quedó" value={<>{money(split.fundOpened)} → {money(split.fundClosed)}</>} />
              </>
            ) : (
              <Line label="Efectivo" hint="debía → contaron" value={<>{money(summary.expectedCashTotal)} → {money(summary.countedCashTotal)}</>} />
            )}
            {moves && moves.expenses > 0 && <Line label="Gastos pagados de la gaveta" value={money(moves.expenses)} />}
            {moves && moves.outflows - moves.expenses > 0.005 && <Line label="Otras salidas de la gaveta" value={money(moves.outflows - moves.expenses)} />}
            {moves && moves.inflows > 0 && <Line label="Entradas a la gaveta" value={money(moves.inflows)} />}
          </div>
          {split?.usd && (
            <p className="hm-num mt-2 text-xs text-[var(--color-text-secondary)]">
              Dólares: debía haber US${split.usd.expected.toFixed(2)} → contaron US${split.usd.counted.toFixed(2)}
              {split.usd.nio === null
                ? <span className="font-semibold text-[var(--color-warning-700)]"> · sin tipo de cambio, no entran en la diferencia. Fija la tasa en Tesorería y se recalcula.</span>
                : split.usd.nio !== 0 ? <> · equivalen a {signed(split.usd.nio)}, ya dentro de la diferencia</> : null}
            </p>
          )}
          {pendingReviewCash > 0 && (
            <p className="mt-2 text-xs font-semibold text-[var(--color-warning-700)]">
              {money(pendingReviewCash)} de cajas que se cerraron solas todavía no se cuentan: no entran en la diferencia.
            </p>
          )}
          {Math.abs(diff) >= 0.005 && (
            <p className="mt-2 text-xs leading-relaxed text-[var(--color-text-secondary)]">
              {diff > 0
                ? "Sobró dinero: entra como ingreso en Finanzas (Sobrante de caja). Si un cobro en efectivo quedó como tarjeta o transferencia, o el sencillo se contó con la venta, revísalo con quien cerró."
                : split?.usd?.nio === null
                  ? `Falta dinero, pero se contaron US$${split.usd.counted.toFixed(2)} sin tipo de cambio que no están en la diferencia. Fija la tasa en Tesorería: la caja se recalcula sola.`
                  : offDrawer
                  ? `Motivo probable: ese día se anotaron gastos sin caja abierta (${offDrawer.items.map((e) => `${e.description} ${money(e.amount)}`).join(", ")}). Si se pagaron con dinero de la gaveta, explican ${money(Math.min(offDrawer.total, Math.abs(diff)))} del faltante.`
                  : "Falta dinero. Si un cobro con tarjeta o transferencia se anotó como efectivo, corrígelo en Ventas → Pago y la diferencia se recalcula sola."}
            </p>
          )}
        </Block>
      </div>

      {/* ── 3. Caja por caja ── */}
      {(summary.cashSessions?.length ?? 0) > 0 && (
        <Block title={`Caja por caja · ${summary.cashSessions!.length}`}>
          <ul className="divide-y divide-[var(--color-border)]">
            {summary.cashSessions!.map((s, i) => {
              const state = SESSION_STATE[s.status] ?? { label: s.status, tone: "ok" as const };
              const counted = !UNCOUNTED.includes(s.status);
              const d = num(s.differenceAmount ?? s.countedCashAmount - s.expectedCashAmount);
              const t = cashDiffTone(d, tolerance);
              const opened = who(s.openedBy);
              const closed = who(s.closedBy);
              return (
                <li key={s.id ?? i} className="grid gap-1 py-2 text-sm sm:grid-cols-[1fr_auto] sm:items-center sm:gap-4">
                  <div className="min-w-0">
                    <p className="font-semibold text-[var(--color-text)]">
                      {s.physicalCashBox?.description || s.physicalCashBox?.code || `Caja ${i + 1}`}
                      <span
                        className="ml-2 text-xs font-semibold"
                        style={{ color: state.tone === "warn" ? "var(--color-warning-700)" : "var(--color-text-muted)" }}
                      >
                        {state.tone === "warn" ? "⚠ " : ""}{state.label}
                      </span>
                    </p>
                    {(opened || s.openedAt) && (
                      <p className="text-xs text-[var(--color-text-muted)]">
                        Abrió {opened ?? "—"}{s.openedAt ? ` ${fmtTimeShort(s.openedAt)}` : ""}
                        {s.closedAt ? ` · cerró ${closed ?? "el sistema"} ${fmtTimeShort(s.closedAt)}` : ""}
                      </p>
                    )}
                  </div>
                  <div className="hm-num flex items-baseline gap-3 tabular-nums sm:justify-end">
                    <span className="text-xs text-[var(--color-text-muted)]">debía {money(s.expectedCashAmount)}</span>
                    {counted ? (
                      <>
                        <span className="text-xs text-[var(--color-text-muted)]">contaron {money(s.countedCashAmount)}</span>
                        <span className="min-w-[6.5rem] text-right font-bold" style={{ color: t.color }}>{Math.abs(d) < 0.005 ? "Cuadró" : `${t.label} ${money(Math.abs(d))}`}</span>
                      </>
                    ) : (
                      <span className="min-w-[6.5rem] text-right text-xs font-semibold text-[var(--color-warning-700)]">sin contar</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Block>
      )}

      {num(summary.lateOfflineSyncCount) > 0 && (
        <p className="hm-alert hm-alert-warning text-xs">
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
          {summary.lateOfflineSyncCount} venta(s) sin internet se subieron después: van aparte, no cambian los números firmados.
        </p>
      )}

      {/* ── 4. Lo que pide atención ── */}
      {checklist && (
        <Block
          title="Antes de firmar"
          right={attention.length === 0
            ? <span className="text-xs font-semibold text-[var(--color-success-700)]">✓ todo en orden</span>
            : <span className="text-xs font-semibold text-[var(--color-warning-700)]">{attention.length} en atención · no bloquean</span>}
        >
          {attention.length > 0 && (
            <ul className="space-y-1.5">
              {attention.map((item) => (
                <li key={item.key} className="flex gap-2 text-sm">
                  <AlertTriangle className="mt-0.5 h-4 w-4 flex-shrink-0 text-[var(--color-warning-700)]" aria-hidden />
                  <span>
                    <span className="font-semibold text-[var(--color-text)]">{item.label}{typeof item.count === "number" ? ` (${item.count})` : ""}</span>
                    {item.message && <span className="block text-xs text-[var(--color-text-muted)]">{item.message}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {checklist.ok.length > 0 && (
            <p className="mt-2 flex gap-2 text-xs text-[var(--color-text-muted)]">
              <CheckCircle2 className="h-3.5 w-3.5 flex-shrink-0 text-[var(--color-success-700)]" aria-hidden />
              Sin problema: {checklist.ok.map((i) => i.label.toLowerCase()).join(", ")}.
            </p>
          )}
        </Block>
      )}

      {/* ── 5. Firma ── */}
      {onConfirm && (
        <div className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface-muted)] p-3.5">
          <label className="grid gap-1.5">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--color-text-secondary)]">
              <PenLine className="h-3.5 w-3.5" aria-hidden />
              {needsNote ? "Nota (obligatoria): qué viste y qué se hizo" : "Nota (opcional)"}
            </span>
            <textarea
              className="hm-input min-h-[4rem] resize-y rounded-lg px-3 py-2 text-sm"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={needsNote ? "Ej.: el faltante fue el flete pagado de la gaveta" : "Contexto para la auditoría"}
            />
            {needsNote && note.trim().length > 0 && note.trim().length < 5 && (
              <span className="text-xs text-[var(--color-warning-700)]">Mínimo 5 letras ({note.trim().length}/5)</span>
            )}
          </label>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-3">
            {!checklist && <span className="text-xs text-[var(--color-text-muted)]">Calculando lo que pide atención…</span>}
            <Button variant="primary" className="min-h-[44px]" onClick={confirm} loading={busy} disabled={!checklist || !noteOk}>
              Confirmar día
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
