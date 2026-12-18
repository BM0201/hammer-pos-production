"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { CreditCard, Gauge, PiggyBank, Plus, RefreshCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { fmtDate, money, usdMoney } from "@/lib/format";

/**
 * Tesorería › Tarjetas: cada tarjeta del negocio con la cuenta a la que está
 * ligada, su corte y fecha de pago, y qué cuenta carga más gastos frente a lo
 * que le entra (para equilibrar desde cuál se paga). Y el % de ahorro de
 * emergencia que se aparta solo al confirmar cada día.
 */

type NextDate = { date: string; daysUntil: number } | null;
type CardRow = {
  id: string; label: string; brand: string | null; last4: string | null; cardType: "DEBIT" | "CREDIT";
  statementDay: number | null; paymentDueDay: number | null;
  accountId: string; accountLabel: string; currencyCode: string; spentLast30: number;
  nextStatement: NextDate; nextPayment: NextDate;
};
type PressureRow = {
  accountId: string; label: string; currencyCode: string; spent: number; received: number; balance: number;
  share: number; pressure: number | null; daysOfCover: number | null;
};
type Overview = { windowDays: number; cards: CardRow[]; pressure: PressureRow[]; suggestion: string | null };
export type TreasuryAccountOption = { id: string; type: string; bankName: string; accountAlias: string; currencyCode: string };

const fmt = (currency: string, v: number) => (currency === "USD" ? usdMoney(v) : money(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;
// Mediodía local: fmtDate con "YYYY-MM-DD" a medianoche UTC mostraría el día anterior en Managua.
const day = (d: string) => fmtDate(`${d}T12:00:00`);
const dueLabel = (n: number) => (n === 0 ? "hoy" : n === 1 ? "mañana" : `en ${n} días`);

async function send(url: string, method: string, body: unknown, fallback: string) {
  const res = await apiFetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const raw = await res.json().catch(() => null);
  if (!res.ok) throw new Error(raw?.error?.message ?? fallback);
  return unwrapApiData(raw);
}

const dayOrNull = (v: string) => (v.trim() === "" ? null : Number(v));
const validDay = (v: string) => v.trim() === "" || (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 31);

export function CardsPanel({ accounts }: { accounts: TreasuryAccountOption[] }) {
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAdd, setShowAdd] = useState(false);

  async function load() {
    setLoading(true);
    try {
      const res = await apiFetch("/api/master/treasury/cards");
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudieron cargar las tarjetas.");
      setData(unwrapApiData(raw) as Overview);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudieron cargar las tarjetas.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => { void load(); }, []);

  const byAccount = new Map<string, CardRow[]>();
  for (const c of data?.cards ?? []) byAccount.set(c.accountId, [...(byAccount.get(c.accountId) ?? []), c]);
  const upcoming = (data?.cards ?? []).filter((c) => c.nextPayment && c.nextPayment.daysUntil <= 5);

  return (
    <>
      <Card className="p-4">
        <div className="mb-3 flex items-center gap-2">
          <CreditCard className="h-4 w-4 text-[var(--color-master-700)]" />
          <h2 className="text-sm font-semibold text-[var(--color-text)]">Tarjetas del negocio</h2>
          <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={() => setShowAdd((v) => !v)} icon={<Plus className="h-3.5 w-3.5" />}>
            {showAdd ? "Cancelar" : "Agregar tarjeta"}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => void load()} icon={<RefreshCcw className="h-3.5 w-3.5" />}>Actualizar</Button>
        </div>

        {showAdd && <AddCardForm accounts={accounts.filter((a) => a.type === "BANK")} onAdded={() => { setShowAdd(false); void load(); }} />}

        {upcoming.length > 0 && (
          <div className="mb-3 rounded-lg border border-[var(--color-warning-300,#fcd34d)] bg-[var(--color-warning-50,#fffbeb)] p-3 text-sm">
            {upcoming.map((c) => (
              <p key={c.id}><strong>{c.label}</strong> ({c.accountLabel}) se paga {dueLabel(c.nextPayment!.daysUntil)}, el {day(c.nextPayment!.date)}.</p>
            ))}
          </div>
        )}

        {loading && !data ? (
          <p className="py-6 text-center text-sm text-[var(--color-text-muted)]">Cargando…</p>
        ) : !data || data.cards.length === 0 ? (
          <p className="py-6 text-center text-sm text-[var(--color-text-muted)]">Todavía no hay tarjetas. Agrégalas con su cuenta, el día de corte y el día de pago.</p>
        ) : (
          <div className="space-y-4">
            {[...byAccount.entries()].map(([accountId, cards]) => (
              <div key={accountId}>
                <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{cards[0].accountLabel}</p>
                <div className="space-y-2">
                  {cards.map((c) => <CardItem key={c.id} card={c} windowDays={data.windowDays} onSaved={() => void load()} />)}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {data && data.pressure.length > 0 && (
        <Card className="p-4">
          <div className="mb-1 flex items-center gap-2">
            <Gauge className="h-4 w-4 text-[var(--color-master-700)]" />
            <h2 className="text-sm font-semibold text-[var(--color-text)]">¿Qué cuenta carga más gastos?</h2>
          </div>
          <p className="mb-3 text-xs text-[var(--color-text-muted)]">
            Últimos {data.windowDays} días. Pagos que salieron de cada cuenta (con o sin tarjeta) frente a lo que le entró, depósitos de las sucursales incluidos. No cuentan los traspasos entre bancos propios, el ahorro ni los ajustes de conciliación.
          </p>
          {data.suggestion && <p className="mb-3 rounded-lg bg-[var(--color-surface-muted)] p-3 text-sm font-medium text-[var(--color-text)]">{data.suggestion}</p>}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-[var(--color-text-muted)]">
                  <th className="py-1.5 pr-3 font-medium">Cuenta</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Pagó</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Parte del gasto</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Le entró</th>
                  <th className="py-1.5 pr-3 text-right font-medium">Presión</th>
                  <th className="py-1.5 text-right font-medium">El saldo aguanta</th>
                </tr>
              </thead>
              <tbody>
                {data.pressure.map((r) => (
                  <tr key={r.accountId} className="border-t border-[var(--color-border)]">
                    <td className="py-2 pr-3 text-[var(--color-text)]">{r.label}</td>
                    <td className="hm-num py-2 pr-3 text-right">{fmt(r.currencyCode, r.spent)}</td>
                    <td className="hm-num py-2 pr-3 text-right">{pct(r.share)}</td>
                    <td className="hm-num py-2 pr-3 text-right">{fmt(r.currencyCode, r.received)}</td>
                    <td className="py-2 pr-3 text-right">
                      {r.spent <= 0 ? <Badge variant="neutral">Sin pagos</Badge>
                        : r.pressure == null ? <Badge variant="danger">Solo sale</Badge>
                        : <Badge variant={r.pressure > 1 ? "danger" : r.pressure > 0.8 ? "warning" : "success"}>{pct(r.pressure)} de lo que entra</Badge>}
                    </td>
                    <td className="hm-num py-2 text-right">{r.daysOfCover == null ? "—" : `${r.daysOfCover} días`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}

function CardItem({ card, windowDays, onSaved }: { card: CardRow; windowDays: number; onSaved: () => void }) {
  const [statement, setStatement] = useState(card.statementDay?.toString() ?? "");
  const [due, setDue] = useState(card.paymentDueDay?.toString() ?? "");
  const [saving, setSaving] = useState(false);
  const dirty = statement !== (card.statementDay?.toString() ?? "") || due !== (card.paymentDueDay?.toString() ?? "");

  async function save(body: Record<string, unknown>, okMsg: string) {
    setSaving(true);
    try {
      await send(`/api/master/treasury/cards/${card.id}`, "PATCH", body, "No se pudo guardar la tarjeta.");
      toast.success(okMsg);
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar la tarjeta.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-[var(--color-text)]">{card.label}</span>
        {card.last4 && <span className="text-xs text-[var(--color-text-muted)]">•••• {card.last4}</span>}
        <Badge variant={card.cardType === "CREDIT" ? "warning" : "info"}>{card.cardType === "CREDIT" ? "Crédito" : "Débito"}</Badge>
        <span className="ml-auto text-xs text-[var(--color-text-muted)]">Pagó {fmt(card.currencyCode, card.spentLast30)} en {windowDays} días</span>
      </div>
      {card.cardType === "CREDIT" && (
        <div className="mt-2 flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
            Día de corte
            <Input className="w-20" inputMode="numeric" value={statement} onChange={(e) => setStatement(e.target.value)} placeholder="—" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
            Día límite de pago
            <Input className="w-20" inputMode="numeric" value={due} onChange={(e) => setDue(e.target.value)} placeholder="—" />
          </label>
          {dirty && (
            <Button type="button" size="sm" loading={saving} disabled={!validDay(statement) || !validDay(due)}
              onClick={() => void save({ statementDay: dayOrNull(statement), paymentDueDay: dayOrNull(due) }, "Días de la tarjeta guardados.")}>
              Guardar días
            </Button>
          )}
          <div className="text-xs text-[var(--color-text-secondary)]">
            {card.nextStatement && <p>Próximo corte: {day(card.nextStatement.date)} ({dueLabel(card.nextStatement.daysUntil)})</p>}
            {card.nextPayment && <p>Próximo pago: <strong>{day(card.nextPayment.date)}</strong> ({dueLabel(card.nextPayment.daysUntil)})</p>}
          </div>
        </div>
      )}
      <div className="mt-2 flex justify-end">
        <Button type="button" variant="ghost" size="sm" loading={saving} onClick={() => void save({ isActive: false }, "Tarjeta dada de baja.")}>Dar de baja</Button>
      </div>
    </div>
  );
}

function AddCardForm({ accounts, onAdded }: { accounts: TreasuryAccountOption[]; onAdded: () => void }) {
  const [accountId, setAccountId] = useState("");
  const [label, setLabel] = useState("");
  const [last4, setLast4] = useState("");
  const [cardType, setCardType] = useState<"DEBIT" | "CREDIT">("CREDIT");
  const [statement, setStatement] = useState("");
  const [due, setDue] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!accountId) { toast.error("Elige la cuenta de la tarjeta."); return; }
    if (!label.trim()) { toast.error("Ponle un nombre a la tarjeta."); return; }
    if (last4 && !/^\d{4}$/.test(last4)) { toast.error("Los últimos 4 deben ser 4 números."); return; }
    if (!validDay(statement) || !validDay(due)) { toast.error("Los días van del 1 al 31."); return; }
    setSaving(true);
    try {
      await send(`/api/master/treasury/bank-accounts/${accountId}/cards`, "POST", {
        label: label.trim(), last4: last4 || null, cardType,
        statementDay: cardType === "CREDIT" ? dayOrNull(statement) : null,
        paymentDueDay: cardType === "CREDIT" ? dayOrNull(due) : null,
      }, "No se pudo agregar la tarjeta.");
      toast.success("Tarjeta agregada.");
      onAdded();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo agregar la tarjeta.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} className="mb-4 grid gap-3 rounded-lg bg-[var(--color-surface-muted)] p-3 text-sm sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
        Cuenta a la que está ligada
        <select className="hm-input w-full" value={accountId} onChange={(e) => setAccountId(e.target.value)} required>
          <option value="">Elegir…</option>
          {accounts.map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountAlias} ({a.currencyCode === "USD" ? "US$" : "C$"})</option>)}
        </select>
      </label>
      <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
        Nombre de la tarjeta
        <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ej. BAC Crédito Empresarial" maxLength={80} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
        Últimos 4 números (opcional)
        <Input value={last4} onChange={(e) => setLast4(e.target.value.replace(/\D/g, "").slice(0, 4))} inputMode="numeric" placeholder="1234" />
      </label>
      <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
        Tipo
        <select className="hm-input w-full" value={cardType} onChange={(e) => setCardType(e.target.value as "DEBIT" | "CREDIT")}>
          <option value="CREDIT">Crédito</option>
          <option value="DEBIT">Débito</option>
        </select>
      </label>
      {cardType === "CREDIT" && (
        <>
          <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
            Día de corte (1–31)
            <Input value={statement} onChange={(e) => setStatement(e.target.value)} inputMode="numeric" />
          </label>
          <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
            Día límite de pago (1–31)
            <Input value={due} onChange={(e) => setDue(e.target.value)} inputMode="numeric" />
          </label>
        </>
      )}
      <div className="sm:col-span-2 flex justify-end">
        <Button type="submit" size="sm" loading={saving}>Agregar tarjeta</Button>
      </div>
    </form>
  );
}

type SavingsStatus = {
  config: { percent: number; sourceAccountId: string | null; emergencyAccountId: string | null };
  emergencyBalance: number | null;
  savedLast30: number;
};

export function EmergencySavingsPanel({ accounts }: { accounts: TreasuryAccountOption[] }) {
  const [status, setStatus] = useState<SavingsStatus | null>(null);
  const [percent, setPercent] = useState("");
  const [sourceId, setSourceId] = useState("");
  const [emergencyId, setEmergencyId] = useState("");
  const [saving, setSaving] = useState(false);
  const nio = accounts.filter((a) => a.currencyCode === "NIO" && (a.type === "BANK" || a.type === "SAFE"));

  async function load() {
    try {
      const res = await apiFetch("/api/master/treasury/emergency-savings");
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo cargar el ahorro.");
      const s = unwrapApiData(raw) as SavingsStatus;
      setStatus(s);
      setPercent(s.config.percent ? String(s.config.percent) : "");
      setSourceId(s.config.sourceAccountId ?? "");
      setEmergencyId(s.config.emergencyAccountId ?? "");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo cargar el ahorro.");
    }
  }
  useEffect(() => { void load(); }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const p = percent.trim() === "" ? 0 : Number(percent);
    if (!Number.isFinite(p) || p < 0 || p > 50) { toast.error("El % va de 0 a 50."); return; }
    setSaving(true);
    try {
      await send("/api/master/treasury/emergency-savings", "PUT", { percent: p, sourceAccountId: sourceId || null, emergencyAccountId: emergencyId || null }, "No se pudo guardar el ahorro.");
      toast.success(p > 0 ? `Listo: cada día confirmado aparta ${p}% de la venta.` : "Ahorro apagado.");
      void load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar el ahorro.");
    } finally {
      setSaving(false);
    }
  }

  const label = (id: string | null) => { const a = accounts.find((x) => x.id === id); return a ? `${a.bankName} ${a.accountAlias}` : "—"; };

  return (
    <Card className="p-4">
      <div className="mb-1 flex items-center gap-2">
        <PiggyBank className="h-4 w-4 text-[var(--color-master-700)]" />
        <h2 className="text-sm font-semibold text-[var(--color-text)]">Ahorro de emergencia</h2>
      </div>
      <p className="mb-3 text-xs text-[var(--color-text-muted)]">
        Al confirmar cada día, Hammer pasa solo ese % de la venta del día de la cuenta origen a la cuenta de emergencia. Si el día se reabre y cambia la venta, solo se ajusta la diferencia.
      </p>

      {status?.config.emergencyAccountId && (
        <div className="mb-3 flex flex-wrap gap-4 rounded-lg bg-[var(--color-surface-muted)] p-3 text-sm">
          <div><p className="text-xs text-[var(--color-text-muted)]">Hay en {label(status.config.emergencyAccountId)}</p><p className="hm-num text-base font-bold">{money(status.emergencyBalance ?? 0)}</p></div>
          <div><p className="text-xs text-[var(--color-text-muted)]">Apartado en 30 días</p><p className="hm-num text-base font-bold">{money(status.savedLast30)}</p></div>
          <div><p className="text-xs text-[var(--color-text-muted)]">Se aparta</p><p className="hm-num text-base font-bold">{status.config.percent ? `${status.config.percent}% de la venta` : "Apagado"}</p></div>
        </div>
      )}

      <form onSubmit={(e) => void save(e)} className="grid gap-3 text-sm sm:grid-cols-3">
        <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
          % de la venta del día
          <Input value={percent} onChange={(e) => setPercent(e.target.value)} inputMode="decimal" placeholder="0 = apagado" />
        </label>
        <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
          Sale de la cuenta
          <select className="hm-input w-full" value={sourceId} onChange={(e) => setSourceId(e.target.value)}>
            <option value="">Elegir…</option>
            {nio.map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountAlias}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs text-[var(--color-text-secondary)]">
          Va a la cuenta de emergencia
          <select className="hm-input w-full" value={emergencyId} onChange={(e) => setEmergencyId(e.target.value)}>
            <option value="">Elegir…</option>
            {nio.filter((a) => a.id !== sourceId).map((a) => <option key={a.id} value={a.id}>{a.bankName} {a.accountAlias}</option>)}
          </select>
        </label>
        <div className="sm:col-span-3 flex items-center justify-between gap-3">
          <p className="text-xs text-[var(--color-text-muted)]">Solo cuentas en córdobas. Si la cuenta de emergencia no existe, créala primero en Cuentas.</p>
          <Button type="submit" size="sm" loading={saving}>Guardar</Button>
        </div>
      </form>
    </Card>
  );
}
