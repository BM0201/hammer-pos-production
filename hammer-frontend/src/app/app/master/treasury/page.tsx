"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import type { Route } from "next";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import dynamic from "next/dynamic";
import { Landmark, Plus, X, Check, RefreshCcw, PiggyBank, Wallet, Vault, Users, ArrowLeft, ArrowLeftRight, ChevronLeft, ChevronRight, AlarmClock, ListFilter, CreditCard, Banknote } from "lucide-react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import toast from "react-hot-toast";
import { STATE_META, type CashPosition, type CashIndicatorState } from "@/components/navigation/cash-indicator-panel";
import { CashAccumulationBar } from "@/components/finance/cash-accumulation-bar";
import { money, formatBankAccountOption, localToday, fmtDate } from "@/lib/format";
import { treasuryVisibleState } from "@/lib/treasury-visible-state";
import { ExchangeRatePanel } from "@/components/treasury/exchange-rate-panel";
import { computeTreasuryTotals } from "@/lib/treasury-totals";

// Fase 5 (prompt-flujo-velocidad.md): los 3 sheets se controlan por `open`
// pero se montan siempre (para animar su cierre) — igual se benefician de
// separarse del bundle principal de esta página. RetainedCashExpenseList
// solo se monta al expandir una sucursal (accordion, línea ~771), así que
// además difiere la carga hasta que el usuario realmente la abre.
const RetainedCashExpenseSheet = dynamic(() => import("@/components/finance/retained-cash-expense-sheet").then((m) => m.RetainedCashExpenseSheet), { ssr: false });
const RetainedCashExpenseList = dynamic(() => import("@/components/finance/retained-cash-expense-list").then((m) => m.RetainedCashExpenseList), { ssr: false });
const DirectDepositSheet = dynamic(() => import("@/components/finance/direct-deposit-sheet").then((m) => m.DirectDepositSheet), { ssr: false });
const RetainedCountSheet = dynamic(() => import("@/components/treasury/retained-count-sheet").then((m) => m.RetainedCountSheet), { ssr: false });
const CardSettlementSheet = dynamic(() => import("@/components/finance/card-settlement-sheet").then((m) => m.CardSettlementSheet), { ssr: false });
// prompt-cxp.md Fase 4 — "Por pagar" pide su propia consulta agrupada al
// montarse; igual que el resto de los paneles de esta página, se difiere.
const CardsPanel = dynamic(() => import("@/components/treasury/cards-savings-panels").then((m) => m.CardsPanel), { ssr: false });
const EmergencySavingsPanel = dynamic(() => import("@/components/treasury/cards-savings-panels").then((m) => m.EmergencySavingsPanel), { ssr: false });
const PayablesPanel = dynamic(() => import("@/components/treasury/payables-panel").then((m) => m.PayablesPanel), { ssr: false });

type Branch = { id: string; code: string; name: string; cashFundAmount: string | null };

type AccountType = "BANK" | "SETTLEMENT" | "CUSTODY" | "SAFE";

type TreasuryAccountBalance = {
  openingBalance: number;
  openingBalanceAt: string | null;
  totalIn: number;
  totalOut: number;
  balance: number;
  pendingOpening: boolean;
};

type TreasuryCard = {
  id: string;
  accountId: string;
  label: string;
  brand: string | null;
  last4: string | null;
  cardType: "DEBIT" | "CREDIT";
  isActive: boolean;
};

type BankAccount = {
  id: string;
  type: AccountType;
  bankName: string;
  accountAlias: string;
  accountNumber: string;
  currencyCode: string;
  branchId: string | null;
  /** Sucursales que cobran/depositan a esta cuenta; vacío = según branchId (null = todas). */
  branchIds?: string[];
  isActive: boolean;
  owner: string | null;
  acceptsCustomerPayments: boolean;
  /** Solo la cuenta por liquidar: % de comisión del adquirente guardado. */
  cardFeePercent?: number | string | null;
  balance: TreasuryAccountBalance;
  cards?: TreasuryCard[];
};

type Position = {
  banks: { total: number | null; byCurrency: Record<string, number> };
  settlement: { total: number | null; byCurrency: Record<string, number> };
  safe: { total: number | null; byCurrency: Record<string, number> };
  custody: { total: number | null; byCurrency: Record<string, number> };
  latestExchangeRate: { rate: number; effectiveAt: string; source: string } | null;
  accountsPendingOpening: Array<{ id: string; bankName: string; accountAlias: string; type: AccountType }>;
};


type DepositPolicy = { id: string; branchId: string; thresholdAmount: string; maxDaysHolding: number };

type CashPositionRow = { branch: { id: string; code: string; name: string }; position: CashPosition; consecutivePostponements: number; lastCount?: { at: string; amount: number } | null };

type DepositSummary = {
  period: { from: string; to: string };
  deposited: { total: number; count: number; accountsCount: number };
  byAccount: Array<{
    accountId: string;
    bankName: string;
    accountAlias: string;
    accountNumber: string;
    currencyCode: string;
    total: number;
    count: number;
    lastDepositAt: string | null;
  }>;
  byBranch: Array<{ branchId: string; branchName: string; total: number; count: number }>;
};


/**
 * Orden de severidad (prompt-ajustes-finales-tesoreria.md §1/§2): la
 * sucursal más urgente encabeza la lista. Solo estos estados cuentan como
 * "necesita atención" — ACCUMULATING es información neutra (está juntando
 * efectivo con normalidad), no una alerta; contarlo como pendiente producía
 * un mensaje de alarma sin nada urgente en ningún lado (§2, la regresión
 * reportada en el sidebar de Master, corregida acá donde ahora vive el dato).
 */
const STATE_PRIORITY: Record<CashIndicatorState, number> = {
  CRITICAL: 0, OVERDUE: 1, READY: 2, APPROACHING: 3, ACCUMULATING: 4, IN_TRANSIT_ONLY: 5, CLEAR: 6,
};
// prompt-tesoreria-sin-transito.md Fase 2 — SOLO en esta pantalla, vía
// treasuryVisibleState (lib/treasury-visible-state.ts): IN_TRANSIT_ONLY se
// ve como CLEAR. Tesorería es el punto final del retenido — el tránsito es
// del día, ya no se muestra acá. No toca computeCashIndicatorState
// (backend) ni las vistas del día (cash-indicator-panel.tsx,
// cash-accumulation-bar.tsx, money-week), donde ese estado sigue siendo
// información real y visible.
const FLAGGED_STATES = new Set<CashIndicatorState>(["APPROACHING", "READY", "OVERDUE", "CRITICAL"]);

/**
 * Tesorería en una sola puerta, igual que RRHH (hr-hub.tsx): una portada con
 * cuánto hay y una tarjeta por tema; cada tarjeta abre su sección (?sec=…,
 * con enlace propio y "volver"). Las secciones reusan los bloques que ya
 * existían — acá no hay lógica nueva de dinero.
 */
const SECTIONS = [
  { key: "sucursales", group: "La plata de hoy", icon: Wallet, title: "Efectivo en sucursales", desc: "Cuánto hay en cada sucursal y en la Central. Depositar a cuenta o pagar un gasto con ese efectivo." },
  { key: "confirmar", group: "La plata de hoy", icon: Users, title: "Por confirmar", desc: "Plata enviada desde caja que falta confirmar en el banco, y tarjeta por liquidar." },
  { key: "cuentas", group: "Cuentas y pagos", icon: Landmark, title: "Cuentas", desc: "Bancos y caja fuerte: saldo, movimientos, anular un depósito y qué sucursales usan cada cuenta." },
  { key: "pagos", group: "Cuentas y pagos", icon: Banknote, title: "Pagos", desc: "Pagar a proveedor, planilla o gasto desde una cuenta, y lo que falta por pagar." },
  { key: "tarjetas", group: "Cuentas y pagos", icon: CreditCard, title: "Tarjetas", desc: "Qué tarjeta está ligada a qué cuenta, su corte y fecha de pago, y qué cuenta carga más gastos." },
  { key: "ahorro", group: "Cuentas y pagos", icon: PiggyBank, title: "Ahorro de emergencia", desc: "El % de la venta de cada día que se aparta solo a la cuenta de emergencia." },
  { key: "tasa", group: "Consulta y ajustes", icon: ArrowLeftRight, title: "Tipo de cambio", desc: "La tasa del dólar vigente y su histórico." },
  { key: "historial", group: "Consulta y ajustes", icon: ListFilter, title: "Historial", desc: "Qué entró a cada cuenta en un rango de fechas." },
  { key: "ajustes", group: "Consulta y ajustes", icon: AlarmClock, title: "Ajustes", desc: "Sencillo con el que abre cada caja y política de depósito por sucursal." },
] as const;
type SectionKey = (typeof SECTIONS)[number]["key"];
const SECTION_GROUPS = [...new Set(SECTIONS.map((s) => s.group))];
// Configuración enlaza a #sencillo y #politica-de-deposito: esos bloques viven en Ajustes.
const AJUSTES_HASHES = new Set(["#sencillo", "#politica-de-deposito"]);

export default function TreasuryPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-[var(--color-text-muted)]">Cargando Tesorería…</div>}>
      <TreasuryScreen />
    </Suspense>
  );
}

/**
 * prompt-libro-mayor-tesoreria.md §6 — la pantalla lidera con el dinero
 * (6.1 posición, 6.2 lista con saldo real), no con metadatos. La palabra
 * "esperado" no es adorno: Hammer no se conecta al banco.
 */
function TreasuryScreen() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [hashSec, setHashSec] = useState<SectionKey | null>(null);
  useEffect(() => { if (AJUSTES_HASHES.has(window.location.hash)) setHashSec("ajustes"); }, []);
  const sec = (params.get("sec") as SectionKey | null) ?? hashSec;
  const current = SECTIONS.find((s) => s.key === sec) ?? null;
  const go = (key: SectionKey | null) => { setHashSec(null); router.push((key ? `${pathname}?sec=${key}` : pathname) as Route); };
  const [refreshKey, setRefreshKey] = useState(0);

  const [branches, setBranches] = useState<Branch[]>([]);
  // El hash se salta a su tarjeta cuando Ajustes ya está en pantalla con las sucursales cargadas.
  useEffect(() => {
    if (branches.length > 0 && current?.key === "ajustes" && window.location.hash) document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [branches.length, current?.key]);
  const [accounts, setAccounts] = useState<BankAccount[]>([]);
  const [position, setPosition] = useState<Position | null>(null);
  const [policies, setPolicies] = useState<DepositPolicy[]>([]);
  const [cashPositions, setCashPositions] = useState<CashPositionRow[]>([]);
  const [depositSummary, setDepositSummary] = useState<DepositSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [showAddAccount, setShowAddAccount] = useState(false);
  const [detailAccountId, setDetailAccountId] = useState<string | null>(null);
  const [expandedCashBranchId, setExpandedCashBranchId] = useState<string | null>(null);
  const [expenseSheetBranchId, setExpenseSheetBranchId] = useState<string | null>(null);
  const [expenseListRefreshKey, setExpenseListRefreshKey] = useState(0);
  const [depositSheetBranchId, setDepositSheetBranchId] = useState<string | null>(null);
  const [countSheetBranchId, setCountSheetBranchId] = useState<string | null>(null);
  const [settlementSheetAccountId, setSettlementSheetAccountId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [branchesRes, accountsRes, positionRes, policiesRes, cashPositionsRes, depositSummaryRes] = await Promise.all([
        apiFetch("/api/master/branches"),
        apiFetch("/api/master/treasury/bank-accounts/with-balances"),
        apiFetch("/api/master/treasury/position"),
        apiFetch("/api/master/treasury/deposit-policy"),
        apiFetch("/api/master/treasury/cash-positions"),
        apiFetch("/api/master/treasury/deposit-summary"),
      ]);
      const branchesRaw = await branchesRes.json();
      const accountsRaw = await accountsRes.json();
      const positionRaw = await positionRes.json();
      const policiesRaw = await policiesRes.json();
      const cashPositionsRaw = await cashPositionsRes.json();
      const depositSummaryRaw = await depositSummaryRes.json();
      if (!branchesRes.ok) throw new Error(branchesRaw?.error?.message ?? "No se pudieron cargar las sucursales.");
      if (!accountsRes.ok) throw new Error(accountsRaw?.error?.message ?? "No se pudieron cargar las cuentas.");
      if (!positionRes.ok) throw new Error(positionRaw?.error?.message ?? "No se pudo cargar la posición.");
      if (!policiesRes.ok) throw new Error(policiesRaw?.error?.message ?? "No se pudo cargar la política de depósito.");
      if (!cashPositionsRes.ok) throw new Error(cashPositionsRaw?.error?.message ?? "No se pudo cargar el efectivo por sucursal.");
      if (!depositSummaryRes.ok) throw new Error(depositSummaryRaw?.error?.message ?? "No se pudo cargar el resumen de depósitos.");
      setBranches(unwrapApiData(branchesRaw) as Branch[]);
      setAccounts(unwrapApiData(accountsRaw) as BankAccount[]);
      setPosition(unwrapApiData(positionRaw) as Position);
      setPolicies(unwrapApiData(policiesRaw) as DepositPolicy[]);
      setCashPositions(unwrapApiData(cashPositionsRaw) as CashPositionRow[]);
      setDepositSummary(unwrapApiData(depositSummaryRaw) as DepositSummary);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo cargar Tesorería.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function saveCashFund(branchId: string, value: string) {
    const parsed = value.trim() === "" ? null : Number(value);
    if (parsed !== null && (!Number.isFinite(parsed) || parsed < 0)) {
      toast.error("El sencillo debe ser un número mayor o igual a 0.");
      return;
    }
    try {
      const res = await apiFetch(`/api/master/branches/${branchId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cashFundAmount: parsed }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo guardar el sencillo.");
      toast.success("Sencillo actualizado. La caja abre con este monto.");
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar el sencillo.");
    }
  }

  async function savePolicy(branchId: string, thresholdAmount: string, maxDaysHolding: string) {
    const threshold = Number(thresholdAmount);
    const maxDays = Number(maxDaysHolding);
    if (!Number.isFinite(threshold) || threshold <= 0) {
      toast.error("El umbral debe ser un número mayor que 0.");
      return;
    }
    if (!Number.isInteger(maxDays) || maxDays <= 0) {
      toast.error("Los días máximos deben ser un entero mayor que 0.");
      return;
    }
    try {
      const res = await apiFetch(`/api/master/treasury/deposit-policy?branchId=${branchId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ thresholdAmount: threshold, maxDaysHolding: maxDays }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo guardar la política.");
      toast.success("Política de depósito actualizada.");
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar la política.");
    }
  }

  async function toggleAccountActive(account: BankAccount) {
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${account.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !account.isActive }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo actualizar la cuenta.");
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo actualizar la cuenta.");
    }
  }

  async function toggleAcceptsCustomerPayments(account: BankAccount) {
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${account.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acceptsCustomerPayments: !account.acceptsCustomerPayments }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo actualizar la cuenta.");
      await load();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo actualizar la cuenta.");
    }
  }

  const branchName = (id: string | null) => (id ? branches.find((b) => b.id === id)?.name ?? id : "Todas las sucursales (central)");
  const accountBranchesLabel = (a: BankAccount) =>
    a.branchIds?.length ? a.branchIds.map((id) => branches.find((b) => b.id === id)?.name ?? id).join(", ") : branchName(a.branchId);
  const bankAccountsOnly = accounts.filter((a) => a.type === "BANK");
  const settlementAccounts = accounts.filter((a) => a.type === "SETTLEMENT");
  const safeAndCustodyAccounts = accounts.filter((a) => a.type === "SAFE" || a.type === "CUSTODY");
  const urgentCount = cashPositions.filter((r) => FLAGGED_STATES.has(treasuryVisibleState(r.position.state))).length;
  // Lo que la portada resume sin pedir nada extra: todo sale de lo que la página ya carga.
  const pendingDeposit = computeTreasuryTotals(cashPositions.map((r) => r.position)).pendingDeposit;
  const pendingConfirm = (position?.custody.byCurrency.NIO ?? 0) + (position?.settlement.byCurrency.NIO ?? 0);
  const sectionMeta: Record<SectionKey, string> = {
    sucursales: pendingDeposit > 0 ? `${money(pendingDeposit)} para depositar` : "Nada pendiente de depositar",
    confirmar: pendingConfirm > 0 ? `${money(pendingConfirm)} por confirmar` : "Nada por confirmar",
    cuentas: `${bankAccountsOnly.length} cuenta${bankAccountsOnly.length === 1 ? "" : "s"}${position?.accountsPendingOpening.length ? ` · ${position.accountsPendingOpening.length} sin apertura` : ""}`,
    pagos: "",
    tarjetas: `${bankAccountsOnly.reduce((n, a) => n + (a.cards?.filter((c) => c.isActive !== false).length ?? 0), 0)} tarjeta(s)`,
    ahorro: "",
    tasa: position?.latestExchangeRate ? `1 USD = ${position.latestExchangeRate.rate} NIO` : "Sin tasa cargada",
    historial: depositSummary ? `Depositado este mes: ${money(depositSummary.deposited.total)}` : "",
    ajustes: `${policies.length} de ${branches.length} sucursales con política de depósito`,
  };

  const otherAccountsCard = (title: string, list: BankAccount[]) => list.length > 0 && (
    <Card className="p-4">
      <div className="mb-3 flex items-center gap-2">
        <ArrowLeftRight className="h-4 w-4 text-[var(--color-master-700)]" />
        <h2 className="text-sm font-semibold text-[var(--color-text)]">{title}</h2>
      </div>
      <div className="space-y-1.5">
        {list.map((a) => (
          <div
            key={a.id}
            className="flex w-full flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 hover:border-[var(--color-border-strong)]"
          >
            <button
              type="button"
              onClick={() => setDetailAccountId(a.id)}
              className="flex min-w-0 flex-1 items-center justify-between gap-3 text-left"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="neutral">{a.type === "SETTLEMENT" ? "Por liquidar" : a.type === "CUSTODY" ? "Custodia" : "Caja fuerte"}</Badge>
                  <span className="font-semibold text-[var(--color-text)]">{a.owner ?? a.accountAlias}</span>
                </div>
                <p className="truncate text-xs text-[var(--color-text-muted)]">{branchName(a.branchId)}</p>
              </div>
              <span className="shrink-0 text-base font-bold tabular-nums text-[var(--color-text)]">{money(a.balance.balance)}</span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-[var(--color-text-soft)]" />
            </button>
            {a.type === "SETTLEMENT" && a.balance.balance > 0 && (
              <Button type="button" variant="secondary" size="sm" className="w-full sm:w-auto" onClick={() => setSettlementSheetAccountId(a.id)}>
                Confirmar liquidación
              </Button>
            )}
          </div>
        ))}
      </div>
    </Card>
  );

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          {current ? (
            <button type="button" onClick={() => go(null)} className="hm-module-card flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap px-3 text-sm font-medium text-[var(--color-text)]">
              <ArrowLeft className="h-4 w-4" aria-hidden /> Toda la Tesorería
            </button>
          ) : (
            <div className="h-8 w-1 rounded-full" style={{ background: "var(--color-master-600)" }} />
          )}
          <div className="min-w-0 flex-1">
            <h1 className="flex items-center gap-2 text-lg font-semibold text-[var(--color-text)]">
              {current && <current.icon className="h-4 w-4 text-[var(--color-master-500)]" aria-hidden />}
              {current ? current.title : "Tesorería"}
            </h1>
            <p className="text-sm text-[var(--color-text-muted)]">{current ? current.desc : "Dónde está la plata ahora — los saldos se calculan del libro mayor, nunca se editan."}</p>
          </div>
        </div>
        <Button variant="ghost" size="sm" loading={loading} onClick={() => { setRefreshKey((k) => k + 1); void load(); }} icon={<RefreshCcw className="h-3.5 w-3.5" />}>Actualizar</Button>
      </div>

      {!current && (
        <>
          {/* 6.1 · Posición — prompt-tesoreria-sin-transito.md Fase 2: Tesorería es
              el punto final, el retenido solo se deposita. "En tránsito" es del
              día (Caja, Destino del efectivo, Operación del día) — acá ya no se
              muestra. El grid queda en 3 columnas. */}
          {position && (
            <Card className="p-4">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <PositionTile icon={Landmark} label="Bancos" data={position.banks} rate={position.latestExchangeRate} />
                <PositionTile icon={Wallet} label="Por liquidar" data={position.settlement} rate={position.latestExchangeRate} />
                <PositionTile icon={Vault} label="Caja fuerte" data={position.safe} rate={position.latestExchangeRate} />
              </div>
              {position.accountsPendingOpening.length > 0 && (
                <p className="mt-2 rounded-lg bg-[var(--color-warning-50)] px-3 py-2 text-xs text-[var(--color-warning-700)]">
                  {position.accountsPendingOpening.length} cuenta(s) sin saldo de apertura declarado — su saldo de abajo es solo el movimiento desde que se cargaron, no el real. Abrí la cuenta y tocá “Declarar saldo de apertura”.
                </p>
              )}
            </Card>
          )}

          {SECTION_GROUPS.map((group) => (
            <div key={group} className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{group}</h2>
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {SECTIONS.filter((s) => s.group === group).map((s) => {
                  const badge = s.key === "sucursales" && urgentCount > 0 ? `${urgentCount} necesitan atención` : s.key === "confirmar" && pendingConfirm > 0 ? "Pendiente" : null;
                  return (
                    <button
                      key={s.key}
                      type="button"
                      onClick={() => go(s.key)}
                      className="hm-module-card flex min-h-[72px] items-start gap-3 p-3 text-left transition-colors hover:border-[var(--color-master-500)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-master-500)]"
                    >
                      <s.icon className="mt-0.5 h-5 w-5 shrink-0 text-[var(--color-master-500)]" aria-hidden />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
                          {s.title}
                          {badge && <Badge variant="warning">{badge}</Badge>}
                        </span>
                        <span className="block text-xs leading-snug text-[var(--color-text-secondary)]">{s.desc}</span>
                        {sectionMeta[s.key] && <span className="mt-1 block text-xs font-semibold text-[var(--color-text)]">{sectionMeta[s.key]}</span>}
                      </span>
                      <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-text-soft)]" aria-hidden />
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </>
      )}

      {/* Cada sección reusa los bloques de siempre; `key` remonta los paneles que cargan solos al tocar Actualizar. */}
      {current && (
        <div key={refreshKey} className="space-y-5">
          {current.key === "sucursales" && cashPositions.length > 0 && (
            <>
              {/* Totales consolidados — cuánto hay acumulado/para depositar en las sucursales, y cuánto se depositó ya este mes. */}
              <TreasuryTotalsBar cashPositions={cashPositions} depositSummary={depositSummary} />
              {/* Efectivo por sucursal (prompt-ajustes-finales-tesoreria.md §1) — sin ninguna sucursal oculta detrás de un link. */}
              <Card className="p-4">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Wallet className="h-4 w-4 text-[var(--color-master-700)]" />
                    <h2 className="text-sm font-semibold text-[var(--color-text)]">Efectivo por sucursal</h2>
                  </div>
                  {urgentCount > 0 && <Badge variant="warning">{urgentCount} necesitan atención</Badge>}
                </div>
                <div className="space-y-1.5">
                  {[...cashPositions]
                    .sort((a, b) => STATE_PRIORITY[treasuryVisibleState(a.position.state)] - STATE_PRIORITY[treasuryVisibleState(b.position.state)])
                    .map((row) => (
                      <CashPositionRowItem
                        key={row.branch.id}
                        branch={row.branch}
                        position={row.position}
                        consecutivePostponements={row.consecutivePostponements}
                        expanded={expandedCashBranchId === row.branch.id}
                        onToggle={() => setExpandedCashBranchId((current) => (current === row.branch.id ? null : row.branch.id))}
                        onRegisterExpense={() => setExpenseSheetBranchId(row.branch.id)}
                        onDeposit={() => setDepositSheetBranchId(row.branch.id)}
                        onCount={() => setCountSheetBranchId(row.branch.id)}
                        lastCount={row.lastCount ?? null}
                        refreshKey={expenseListRefreshKey}
                      />
                    ))}
                </div>
              </Card>
            </>
          )}

          {current.key === "confirmar" && (
            <>
              {/* Confirmación de depósitos — Pantalla 4 */}
              <DepositConfirmationPanel bankAccounts={bankAccountsOnly} branches={branches} onConfirmed={() => void load()} />
              {otherAccountsCard("Tarjeta por liquidar", settlementAccounts)}
              {pendingConfirm <= 0 && settlementAccounts.length === 0 && (
                <p className="py-6 text-center text-sm text-[var(--color-text-muted)]">Nada por confirmar: no hay plata enviada desde caja ni tarjeta por liquidar.</p>
              )}
            </>
          )}

          {current.key === "cuentas" && (
            <>
              {/* 6.2 · Cuentas bancarias, con saldo real */}
              <Card className="p-4">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Landmark className="h-4 w-4 text-[var(--color-master-700)]" />
                    <h2 className="text-sm font-semibold text-[var(--color-text)]">Cuentas bancarias</h2>
                  </div>
                  <Button variant="success" size="sm" onClick={() => setShowAddAccount(true)} icon={<Plus className="h-3.5 w-3.5" />}>Agregar cuenta</Button>
                </div>
                {bankAccountsOnly.length === 0 ? (
                  <p className="py-6 text-center text-sm text-[var(--color-text-muted)]">Sin cuentas registradas todavía.</p>
                ) : (
                  <div className="space-y-1.5">
                    {bankAccountsOnly.map((a) => (
                      <button
                        key={a.id}
                        type="button"
                        onClick={() => setDetailAccountId(a.id)}
                        className="flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-left hover:border-[var(--color-border-strong)]"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-[var(--color-text)]">{a.bankName}</span>
                              <Badge variant={a.currencyCode === "USD" ? "success" : "info"}>{a.currencyCode === "USD" ? "Dólares" : "Córdobas"}</Badge>
                              {!a.isActive && <Badge variant="neutral">Inactiva</Badge>}
                            </div>
                            <p className="truncate text-xs text-[var(--color-text-muted)]">{a.owner ?? a.accountAlias} · <span className="font-mono">{a.accountNumber}</span> · {accountBranchesLabel(a)}</p>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <div className="text-right">
                            {a.balance.pendingOpening ? (
                              <span className="text-xs font-semibold text-[var(--color-warning-700)]">Pendiente de apertura</span>
                            ) : (
                              <span className="text-lg font-bold tabular-nums text-[var(--color-text)]">{a.currencyCode === "USD" ? "$" : "C$"}{a.balance.balance.toLocaleString("es-NI", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span>
                            )}
                          </div>
                          <ChevronRight className="h-4 w-4 text-[var(--color-text-soft)]" />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </Card>
              {/* Cuentas de tesorería no-bancarias (CUSTODY/SAFE) — de solo lectura salvo SAFE, que Master crea a mano */}
              {otherAccountsCard("Custodia y caja fuerte", safeAndCustodyAccounts)}
            </>
          )}

          {current.key === "pagos" && (
            <>
              {/* Tarjetas ligadas + pagos SALIENTES desde una cuenta registrada */}
              <AccountPaymentsPanel accounts={bankAccountsOnly} onChanged={() => void load()} />
              {/* Cuentas por pagar — prompt-cxp.md Fase 4 */}
              <PayablesPanel />
            </>
          )}

          {current.key === "tarjetas" && <CardsPanel accounts={accounts} />}
          {current.key === "ahorro" && <EmergencySavingsPanel accounts={accounts} />}

          {/* H-7 (prompt-tesoreria-cerrar-circuito.md) — tasa vigente + histórico. Nunca convierte saldos acá: solo se muestra, con fecha y fuente. */}
          {current.key === "tasa" && <ExchangeRatePanel onSaved={() => void load()} />}

          {/* §5 · Entradas por cuenta, en un rango */}
          {current.key === "historial" && <EntriesByAccountPanel branches={branches} />}

          {current.key === "ajustes" && (
            <>
              <Card id="sencillo" className="scroll-mt-4 p-4">
                <div className="mb-3 flex items-center gap-2">
                  <PiggyBank className="h-4 w-4 text-[var(--color-master-700)]" />
                  <h2 className="text-sm font-semibold text-[var(--color-text)]">Sencillo actual por sucursal</h2>
                </div>
                <p className="mb-3 text-xs text-[var(--color-text-muted)]">
                  Cuánto sencillo (billetes pequeños y monedas) tiene hoy cada sucursal. Al guardarlo, la caja propone abrir con este monto hasta el próximo cierre contado.
                </p>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {branches.map((branch) => (
                    <CashFundEditor key={branch.id} branch={branch} onSave={saveCashFund} />
                  ))}
                </div>
              </Card>

              {/* Política de depósito — la base del indicador de efectivo de la barra lateral */}
              <Card id="politica-de-deposito" className="scroll-mt-4 p-4">
                <div className="mb-3 flex items-center gap-2">
                  <AlarmClock className="h-4 w-4 text-[var(--color-master-700)]" />
                  <h2 className="text-sm font-semibold text-[var(--color-text)]">Política de depósito por sucursal</h2>
                </div>
                <p className="mb-3 text-xs text-[var(--color-text-muted)]">
                  Umbral de efectivo acumulado y días máximos de retención — sin esto configurado, el indicador de efectivo de esa sucursal no calcula estado ni proyección.
                </p>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {branches.map((branch) => (
                    <DepositPolicyEditor key={branch.id} branch={branch} policy={policies.find((p) => p.branchId === branch.id) ?? null} onSave={savePolicy} />
                  ))}
                </div>
              </Card>
            </>
          )}
        </div>
      )}

      {showAddAccount && (
        <AddBankAccountModal
          branches={branches}
          onClose={() => setShowAddAccount(false)}
          onSaved={() => { setShowAddAccount(false); void load(); }}
        />
      )}

      {detailAccountId && (
        <AccountDetailDrawer
          accountId={detailAccountId}
          account={accounts.find((a) => a.id === detailAccountId) ?? null}
          branches={branches}
          onClose={() => setDetailAccountId(null)}
          onChanged={() => void load()}
          onToggleActive={(a) => void toggleAccountActive(a)}
          onToggleCustomerPayments={(a) => void toggleAcceptsCustomerPayments(a)}
        />
      )}

      <RetainedCashExpenseSheet
        open={expenseSheetBranchId !== null}
        onClose={() => setExpenseSheetBranchId(null)}
        branchId={expenseSheetBranchId ?? ""}
        position={cashPositions.find((r) => r.branch.id === expenseSheetBranchId)?.position ?? null}
        bankAccounts={bankAccountsOnly}
        onSaved={() => { setExpenseListRefreshKey((k) => k + 1); void load(); }}
      />

      <RetainedCountSheet
        open={countSheetBranchId !== null}
        onClose={() => setCountSheetBranchId(null)}
        branchId={countSheetBranchId ?? ""}
        branchName={branches.find((b) => b.id === countSheetBranchId)?.name ?? ""}
        systemAmount={cashPositions.find((r) => r.branch.id === countSheetBranchId)?.position.accumulatedAmount ?? 0}
        accounts={bankAccountsOnly}
        onChanged={() => void load()}
      />

      <DirectDepositSheet
        open={depositSheetBranchId !== null}
        onClose={() => setDepositSheetBranchId(null)}
        branchId={depositSheetBranchId ?? ""}
        branchName={branches.find((b) => b.id === depositSheetBranchId)?.name ?? ""}
        directDepositAvailable={cashPositions.find((r) => r.branch.id === depositSheetBranchId)?.position.directDepositAvailable ?? 0}
        cashInDrawerToday={cashPositions.find((r) => r.branch.id === depositSheetBranchId)?.position.cashInDrawerToday ?? 0}
        accounts={bankAccountsOnly}
        onDone={() => void load()}
      />

      <CardSettlementSheet
        open={settlementSheetAccountId !== null}
        onClose={() => setSettlementSheetAccountId(null)}
        settlementAccountId={settlementSheetAccountId ?? ""}
        settlementBalance={accounts.find((a) => a.id === settlementSheetAccountId)?.balance.balance ?? 0}
        settlementCurrencyCode={accounts.find((a) => a.id === settlementSheetAccountId)?.currencyCode ?? "NIO"}
        savedFeePercent={Number(accounts.find((a) => a.id === settlementSheetAccountId)?.cardFeePercent ?? 0) || null}
        accounts={bankAccountsOnly}
        onDone={() => void load()}
      />
    </section>
  );
}

function PositionTile({ icon: Icon, label, data, rate, amber }: {
  icon: typeof Landmark;
  label: string;
  data: { total: number | null; byCurrency: Record<string, number> };
  rate: { rate: number; effectiveAt: string; source: string } | null;
  amber?: boolean;
}) {
  const usd = data.byCurrency.USD ?? 0;
  const nio = data.byCurrency.NIO ?? 0;
  const hasBalance = nio > 0 || usd > 0;
  return (
    <div className={["rounded-xl border p-3", amber && hasBalance ? "border-[var(--color-warning-200)] bg-[var(--color-warning-50)]" : "border-[var(--color-border)] bg-[var(--color-surface-alt)]"].join(" ")}>
      <div className="flex items-center gap-1.5 text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
        <Icon className="h-3 w-3" /> {label}
      </div>
      <p className="mt-1 text-xl font-bold tabular-nums text-[var(--color-text)]">{money(nio)}</p>
      {usd !== 0 && (
        <p className="text-xs text-[var(--color-text-muted)]">
          + ${usd.toLocaleString("es-NI", { minimumFractionDigits: 2 })} {rate ? `≈ ${money(usd * rate.rate)} (tasa ${rate.rate})` : "(sin tasa cargada)"}
        </p>
      )}
    </div>
  );
}

/**
 * Totales consolidados — Tesorería pasa de tablero informativo a operativo:
 * las tres primeras cifras se derivan de cashPositions ya cargado (sin fetch
 * extra); "Depositado (mes)" viene del nuevo resumen de depósitos. El
 * subtexto de "Depositado" expande el desglose por cuenta.
 */
function TreasuryTotalsBar({ cashPositions, depositSummary }: { cashPositions: CashPositionRow[]; depositSummary: DepositSummary | null }) {
  const [showByAccount, setShowByAccount] = useState(false);

  // prompt-tesoreria-sin-transito.md v2 Commit 2 — "Total para depositar"
  // suma directDepositAvailable, nunca pendingDeposit (esa incluye la
  // gaveta abierta — caja, no Tesorería).
  const totals = useMemo(() => computeTreasuryTotals(cashPositions.map((row) => row.position)), [cashPositions]);

  return (
    <Card className="p-4">
      {/* prompt-tesoreria-sin-transito.md Fase 2 — sin la tarjeta "En tránsito": Tesorería es el punto final. */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <TotalTile label="Total acumulado" value={totals.accumulated} />
        <TotalTile label="Total para depositar" value={totals.pendingDeposit} amber={totals.pendingDeposit > 0} />
        <div className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-alt)] p-3">
          <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Depositado (mes)</div>
          <p className="mt-1 text-xl font-bold tabular-nums text-[var(--color-text)]">{money(depositSummary?.deposited.total ?? 0)}</p>
          {depositSummary && depositSummary.deposited.count > 0 ? (
            <button
              type="button"
              onClick={() => setShowByAccount((v) => !v)}
              className="mt-0.5 text-xs text-[var(--color-pay)] hover:underline"
            >
              {depositSummary.deposited.count} depósito{depositSummary.deposited.count !== 1 ? "s" : ""} en {depositSummary.deposited.accountsCount} cuenta{depositSummary.deposited.accountsCount !== 1 ? "s" : ""}
            </button>
          ) : (
            <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">Sin depósitos este mes</p>
          )}
        </div>
      </div>

      {showByAccount && depositSummary && depositSummary.byAccount.length > 0 && (
        <div className="mt-3 space-y-1.5 border-t border-[var(--color-border)] pt-3">
          {depositSummary.byAccount.map((row) => (
            <div key={row.accountId} className="flex items-center justify-between gap-3 rounded-lg bg-[var(--color-surface-alt)] px-3 py-2 text-xs">
              <div className="min-w-0">
                <span className="font-semibold text-[var(--color-text)]">{row.bankName} · {row.accountAlias}</span>
                <span className="ml-2 text-[var(--color-text-muted)]">
                  {row.count} depósito{row.count !== 1 ? "s" : ""}
                  {row.lastDepositAt ? ` · última ${new Date(row.lastDepositAt).toLocaleDateString("es-NI", { day: "2-digit", month: "2-digit" })}` : ""}
                </span>
              </div>
              <span className="shrink-0 font-mono font-bold tabular-nums text-[var(--color-text)]">{money(row.total)}</span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function TotalTile({ label, value, amber }: { label: string; value: number; amber?: boolean }) {
  return (
    <div className={["rounded-xl border p-3", amber ? "border-[var(--color-warning-200)] bg-[var(--color-warning-50)]" : "border-[var(--color-border)] bg-[var(--color-surface-alt)]"].join(" ")}>
      <div className="text-[0.6875rem] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{label}</div>
      <p className="mt-1 text-xl font-bold tabular-nums text-[var(--color-text)]">{money(value)}</p>
    </div>
  );
}

function CashPositionRowItem({
  branch,
  position,
  consecutivePostponements,
  expanded,
  onToggle,
  onRegisterExpense,
  onDeposit,
  onCount,
  lastCount,
  refreshKey,
}: {
  branch: { id: string; code: string; name: string };
  position: CashPosition;
  consecutivePostponements: number;
  expanded: boolean;
  onToggle: () => void;
  onRegisterExpense: () => void;
  onDeposit: () => void;
  onCount: () => void;
  lastCount: { at: string; amount: number } | null;
  refreshKey: number;
}) {
  const meta = STATE_META[treasuryVisibleState(position.state)];
  return (
    <div
      className={[
        "rounded-lg border",
        meta.tone === "critical" ? "border-[var(--color-danger-200)] bg-[var(--color-danger-50)]" :
        meta.tone === "amber" ? "border-[var(--color-warning-200)] bg-[var(--color-warning-50)]" :
        "border-[var(--color-border)] bg-[var(--color-surface)]",
      ].join(" ")}
    >
      <button type="button" onClick={onToggle} className="flex w-full flex-wrap items-center justify-between gap-3 p-3 text-left">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-[var(--color-text)]">{branch.name}</span>
            <Badge variant={meta.tone === "critical" ? "danger" : meta.tone === "amber" ? "warning" : "neutral"}>{meta.label}</Badge>
            {/* Si el cajero declara una posposición y Master nunca la ve, posponer
                es un botón que solo sirve para que la plata se quede quieta sin
                que nadie se entere (Parte 3). */}
            {consecutivePostponements > 0 && <Badge variant="warning">Pospuesto {consecutivePostponements}x</Badge>}
          </div>
          {/* prompt-tesoreria-sin-transito.md v2 Commit 2 — sin "En caja hoy":
              lo que pasa en una caja abierta del día nunca cambia el saldo de
              Tesorería. "En tesorería" y "Acumulado" coinciden hoy
              (directDepositAvailable es identidad sobre accumulatedAmount),
              pero son conceptos distintos — separados por si algún día dejan
              de coincidir. */}
          <p className="text-xs text-[var(--color-text-muted)]">
            En tesorería {money(position.directDepositAvailable)} · Acumulado {money(position.accumulatedAmount)}
          </p>
        </div>
        <div className="ml-auto shrink-0 text-right">
          <p className="text-xs text-[var(--color-text-muted)]">Depositable ahora</p>
          <p className="font-mono text-base font-bold tabular-nums text-[var(--color-text)]">{money(position.directDepositAvailable)}</p>
          {/* prompt-tesoreria-sin-transito.md v2 Commit 2 — sin "Incluye caja
              abierta" (pendingDeposit) ni pendingDepositNote ("sin fondo
              configurado"): el fondo es de caja, no de Tesorería. */}
        </div>
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-[var(--color-border)] p-3">
          <CashAccumulationBar position={position} configureHref="?sec=ajustes#politica-de-deposito" />
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={onCount} data-testid={`retained-count-open-${branch.code}`}>Contar lo guardado</Button>
            <Button variant="secondary" size="sm" onClick={onRegisterExpense}>Registrar gasto con efectivo retenido</Button>
            <Button
              variant="success"
              size="sm"
              onClick={onDeposit}
              disabled={position.directDepositAvailable <= 0.01}
              title={position.directDepositAvailable <= 0.01 ? "No hay efectivo retenido pendiente de depósito" : undefined}
            >
              Depositar a cuenta
            </Button>
          </div>
          <p className="text-xs text-[var(--color-text-muted)]">{lastCount ? `Contado por última vez el ${fmtDate(lastCount.at)}: ${money(lastCount.amount)}.` : "Nadie ha contado este dinero todavía."}</p>
          <RetainedCashExpenseList branchId={branch.id} refreshKey={refreshKey} />
        </div>
      )}
    </div>
  );
}

function CashFundEditor({ branch, onSave }: { branch: Branch; onSave: (branchId: string, value: string) => Promise<void> }) {
  const [value, setValue] = useState(branch.cashFundAmount ?? "");
  const [saving, setSaving] = useState(false);
  const dirty = value !== (branch.cashFundAmount ?? "");

  async function save() {
    setSaving(true);
    try {
      await onSave(branch.id, value);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] p-2.5">
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs font-semibold text-[var(--color-text)]">{branch.name}</div>
        <div className="text-[10px] text-[var(--color-text-muted)]">{branch.code}</div>
      </div>
      <Input type="number" min="0" step="0.01" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Sin configurar" className="!w-28 text-xs" />
      {dirty && (
        <Button variant="secondary" size="sm" loading={saving} onClick={() => void save()} icon={<Check className="h-3.5 w-3.5" />}>Guardar</Button>
      )}
    </div>
  );
}

function DepositPolicyEditor({ branch, policy, onSave }: { branch: Branch; policy: DepositPolicy | null; onSave: (branchId: string, thresholdAmount: string, maxDaysHolding: string) => Promise<void> }) {
  const [threshold, setThreshold] = useState(policy?.thresholdAmount ?? "");
  const [maxDays, setMaxDays] = useState(policy ? String(policy.maxDaysHolding) : "");
  const [saving, setSaving] = useState(false);
  const dirty = threshold !== (policy?.thresholdAmount ?? "") || maxDays !== (policy ? String(policy.maxDaysHolding) : "");

  async function save() {
    setSaving(true);
    try {
      await onSave(branch.id, threshold, maxDays);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] p-2.5">
      <div className="mb-2 flex items-center justify-between">
        <div className="min-w-0">
          <div className="truncate text-xs font-semibold text-[var(--color-text)]">{branch.name}</div>
          <div className="text-[10px] text-[var(--color-text-muted)]">{branch.code}</div>
        </div>
        {dirty && (
          <Button variant="secondary" size="sm" loading={saving} onClick={() => void save()} icon={<Check className="h-3.5 w-3.5" />}>Guardar</Button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="block text-[10px] font-semibold text-[var(--color-text-muted)]">
          Umbral (C$)
          <Input type="number" min="0.01" step="0.01" value={threshold} onChange={(e) => setThreshold(e.target.value)} placeholder="Sin configurar" className="mt-0.5 text-xs" />
        </label>
        <label className="block text-[10px] font-semibold text-[var(--color-text-muted)]">
          Días máx.
          <Input type="number" min="1" step="1" value={maxDays} onChange={(e) => setMaxDays(e.target.value)} placeholder="Sin configurar" className="mt-0.5 text-xs" />
        </label>
      </div>
    </div>
  );
}

type EntriesByAccountRow = {
  account: { id: string; bankName: string; accountAlias: string; accountNumber: string; currencyCode: string };
  total: number;
  breakdown: Array<{ entryType: string; total: number; count: number }>;
};

/** §5 · No es lo mismo que entren depósitos de sucursal que transferencias de clientes — desglose por tipo, no solo un total. */
function EntriesByAccountPanel({ branches }: { branches: Branch[] }) {
  const today = localToday();
  const firstOfMonth = `${today.slice(0, 7)}-01`;
  const [from, setFrom] = useState(firstOfMonth);
  const [to, setTo] = useState(today);
  const [branchId, setBranchId] = useState("");
  const [rows, setRows] = useState<EntriesByAccountRow[] | null>(null);
  const [loading, setLoading] = useState(false);

  const search = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ from: new Date(`${from}T00:00:00`).toISOString(), to: new Date(`${to}T23:59:59`).toISOString() });
      if (branchId) params.set("branchId", branchId);
      const res = await apiFetch(`/api/master/treasury/entries-by-account?${params.toString()}`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudieron cargar las entradas.");
      setRows(unwrapApiData(raw) as EntriesByAccountRow[]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudieron cargar las entradas.");
    } finally {
      setLoading(false);
    }
  }, [from, to, branchId]);

  useEffect(() => { void search(); }, [search]);

  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center gap-2">
        <ListFilter className="h-4 w-4 text-[var(--color-master-700)]" />
        <h2 className="text-sm font-semibold text-[var(--color-text)]">Entradas por cuenta</h2>
      </div>
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <label className="block text-[10px] font-semibold text-[var(--color-text-muted)]">
          Desde
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="mt-0.5 text-xs" />
        </label>
        <label className="block text-[10px] font-semibold text-[var(--color-text-muted)]">
          Hasta
          <Input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="mt-0.5 text-xs" />
        </label>
        <label className="block text-[10px] font-semibold text-[var(--color-text-muted)]">
          Sucursal
          <select className="hm-input mt-0.5 text-xs" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            <option value="">Todas</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.code} - {b.name}</option>)}
          </select>
        </label>
        <Button variant="ghost" size="sm" loading={loading} onClick={() => void search()} icon={<RefreshCcw className="h-3.5 w-3.5" />}>Buscar</Button>
      </div>
      {loading ? (
        <p className="py-6 text-center text-sm text-[var(--color-text-muted)]">Cargando…</p>
      ) : !rows || rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-[var(--color-text-muted)]">Sin entradas en este rango.</p>
      ) : (
        <div className="space-y-2">
          {rows.map((row) => (
            <div key={row.account.id} className="rounded-lg border border-[var(--color-border)] p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-sm font-semibold text-[var(--color-text)]">{row.account.bankName} · {row.account.accountAlias}</span>
                <span className="font-mono text-sm font-bold tabular-nums text-[var(--color-text)]">{money(row.total)}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {row.breakdown.map((b) => (
                  <span key={b.entryType} className="hm-chip hm-chip-warning">
                    {ENTRY_TYPE_LABEL[b.entryType] ?? b.entryType}: {money(b.total)} ({b.count})
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

function AddBankAccountModal({ branches, onClose, onSaved }: { branches: Branch[]; onClose: () => void; onSaved: () => void }) {
  const [bankName, setBankName] = useState("");
  const [owner, setOwner] = useState("");
  const [accountAlias, setAccountAlias] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [currencyCode, setCurrencyCode] = useState("NIO");
  const [branchId, setBranchId] = useState<string>("");
  const [acceptsCustomerPayments, setAcceptsCustomerPayments] = useState(true);
  const [accountType, setAccountType] = useState<"BANK" | "SAFE">("BANK");
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      const res = await apiFetch("/api/master/treasury/bank-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bankName, accountAlias, accountNumber, currencyCode,
          branchId: branchId || null,
          owner: owner.trim() || null,
          acceptsCustomerPayments,
          type: accountType,
        }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo registrar la cuenta.");
      toast.success("Cuenta registrada.");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo registrar la cuenta.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={submit} className="w-full max-w-md space-y-3 rounded-xl bg-[var(--color-surface)] p-5 shadow-2xl">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Agregar cuenta</h3>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} icon={<X className="h-4 w-4" />}>Cerrar</Button>
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Tipo</label>
          <div className="inline-flex rounded-lg border border-[var(--color-border)] p-0.5">
            <button type="button" onClick={() => setAccountType("BANK")} className={["rounded-md px-3 py-1.5 text-xs font-medium", accountType === "BANK" ? "bg-[var(--color-pay)] text-white" : "text-[var(--color-text-secondary)]"].join(" ")}>Cuenta bancaria</button>
            <button type="button" onClick={() => setAccountType("SAFE")} className={["rounded-md px-3 py-1.5 text-xs font-medium", accountType === "SAFE" ? "bg-[var(--color-pay)] text-white" : "text-[var(--color-text-secondary)]"].join(" ")}>Caja fuerte</button>
          </div>
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">{accountType === "SAFE" ? "Descripción" : "Banco"}</label>
          <Input value={bankName} onChange={(e) => setBankName(e.target.value)} placeholder={accountType === "SAFE" ? "Caja fuerte" : "BAC, BANPRO, Lafise…"} required />
        </div>
        {accountType === "BANK" && (
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Titular de la cuenta</label>
            <Input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="Nombre completo, como en el estado de cuenta" />
          </div>
        )}
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Alias / descripción</label>
          <Input value={accountAlias} onChange={(e) => setAccountAlias(e.target.value)} placeholder="Córdobas Managua" required />
        </div>
        {accountType === "BANK" && (
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Número de cuenta</label>
            <Input value={accountNumber} onChange={(e) => setAccountNumber(e.target.value)} required />
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Moneda</label>
            <select className="hm-input w-full" value={currencyCode} onChange={(e) => setCurrencyCode(e.target.value)}>
              <option value="NIO">NIO (córdobas)</option>
              <option value="USD">USD (dólares)</option>
            </select>
          </div>
          <div>
            <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Sucursal</label>
            <select className="hm-input w-full" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
              <option value="">Central (todas)</option>
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} - {b.name}</option>)}
            </select>
          </div>
        </div>
        {accountType === "BANK" && (
          <label className="flex items-center gap-2 text-xs font-medium text-[var(--color-text-muted)]">
            <input type="checkbox" checked={acceptsCustomerPayments} onChange={(e) => setAcceptsCustomerPayments(e.target.checked)} />
            Acepta pagos de clientes (aparece en el cobro por transferencia)
          </label>
        )}
        <Button type="submit" variant="success" loading={saving} className="w-full" icon={<Check className="h-4 w-4" />}>Guardar</Button>
      </form>
    </div>
  );
}

type LedgerRow = {
  id: string;
  direction: "IN" | "OUT";
  amount: number;
  entryType: string;
  counterpartyType: string;
  counterpartyName: string | null;
  reference: string | null;
  notes: string | null;
  occurredAt: string;
  runningBalance: number;
  /** prompt-tesoreria-depositos.md Fase 3.4 — solo poblado cuando esta fila está ligada a un BankDeposit (DEPOSIT_CONFIRMED). */
  bankDeposit: { id: string; voidedAt: string | null; voidReason: string | null; confirmedBy: { fullName: string | null; username: string } } | null;
};

const ENTRY_TYPE_LABEL: Record<string, string> = {
  SALE_TRANSFER: "Venta · transferencia",
  SALE_CARD: "Venta · tarjeta",
  CARD_SETTLEMENT: "Liquidación de tarjeta",
  CARD_FEE: "Comisión de tarjeta",
  DEPOSIT_DISPATCH: "Enviado a depositar",
  HANDOVER: "Entregado en persona",
  RETAIN_TO_SAFE: "Retenido en caja fuerte",
  DEPOSIT_CONFIRMED: "Depósito confirmado",
  SUPPLIER_PAYMENT: "Pago a proveedor",
  PAYROLL: "Planilla",
  EXPENSE: "Gasto",
  CUSTOMER_ADVANCE: "Anticipo de cliente",
  RECONCILIATION: "Ajuste de conciliación",
  EMERGENCY_SAVINGS: "Ahorro de emergencia",
};

// Fase 4 (prompt-flujo-velocidad.md): antes esta pantalla traía TODA la
// historia de la cuenta de una vez — con años de movimientos, cada apertura
// del detalle cargaba y renderizaba filas que el usuario nunca iba a ver.
const LEDGER_PAGE_SIZE = 50;

/** 6.3 · Detalle de cuenta — fecha · concepto · movimiento · saldo. */
/**
 * Qué sucursales cobran (y depositan) a esta cuenta: así cada caja ve solo
 * sus cuentas al elegir "Transferencia". Ninguna marcada = la ven todas.
 */
function AccountBranchesEditor({ account, branches, onSaved }: { account: BankAccount; branches: Branch[]; onSaved: () => void }) {
  const initial = account.branchIds?.length ? account.branchIds : account.branchId ? [account.branchId] : [];
  const [selected, setSelected] = useState<string[]>(initial);
  const [saving, setSaving] = useState(false);
  const dirty = [...selected].sort().join() !== [...initial].sort().join();

  async function save() {
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${account.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchIds: selected, branchId: null }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo guardar.");
      toast.success("Sucursales de la cuenta guardadas");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo guardar.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mb-4 rounded-lg border border-[var(--color-border)] p-3" data-testid="account-branches">
      <p className="text-sm font-semibold text-[var(--color-text)]">Sucursales que usan esta cuenta</p>
      <p className="mb-2 text-xs text-[var(--color-text-muted)]">
        Solo esas sucursales la ven al cobrar por transferencia o al depositar. {selected.length === 0 ? "Sin marcar: la ven todas." : ""}
      </p>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {branches.map((b) => (
          <label key={b.id} className="flex min-h-[44px] items-center gap-2 text-sm text-[var(--color-text)]">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={selected.includes(b.id)}
              onChange={(e) => setSelected((cur) => (e.target.checked ? [...cur, b.id] : cur.filter((id) => id !== b.id)))}
            />
            {b.name}
          </label>
        ))}
      </div>
      {dirty ? (
        <Button size="sm" className="mt-2" onClick={() => void save()} disabled={saving}>{saving ? "Guardando…" : "Guardar sucursales"}</Button>
      ) : null}
    </div>
  );
}

function AccountDetailDrawer({ accountId, account, branches, onClose, onChanged, onToggleActive, onToggleCustomerPayments }: {
  accountId: string;
  account: BankAccount | null;
  branches: Branch[];
  onClose: () => void;
  onChanged: () => void;
  onToggleActive: (account: BankAccount) => void;
  onToggleCustomerPayments: (account: BankAccount) => void;
}) {
  const [rows, setRows] = useState<LedgerRow[] | null>(null);
  const [rangeStartBalance, setRangeStartBalance] = useState(0);
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [showOpeningForm, setShowOpeningForm] = useState(false);
  const [voidingRow, setVoidingRow] = useState<LedgerRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${accountId}/ledger?page=${page}&limit=${LEDGER_PAGE_SIZE}`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo cargar el detalle.");
      const data = unwrapApiData(raw) as { rows: LedgerRow[]; rangeStartBalance: number; totalCount: number };
      setRows(data.rows);
      setRangeStartBalance(data.rangeStartBalance);
      setTotalCount(data.totalCount);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo cargar el detalle.");
    } finally {
      setLoading(false);
    }
  }, [accountId, page]);

  useEffect(() => { void load(); }, [load]);
  // La cuenta puede cambiar sin que cambie `page` (ej. reabrir el drawer en
  // otra cuenta) — sin esto quedaría paginado en la página de la cuenta anterior.
  useEffect(() => { setPage(1); }, [accountId]);

  const totalPages = Math.max(1, Math.ceil(totalCount / LEDGER_PAGE_SIZE));

  async function exportCsv() {
    // Exporta el libro COMPLETO, no solo la página visible — antes de
    // paginar, `rows` ya era todo el historial; se mantiene ese alcance acá
    // con un pedido aparte sin límite, en vez de reusar `rows` (que ahora es
    // solo una página).
    setExporting(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${accountId}/ledger`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo exportar.");
      const data = unwrapApiData(raw) as { rows: LedgerRow[] };
      const header = "fecha,concepto,contraparte,referencia,direccion,monto,saldo\n";
      const body = data.rows.map((r) => [
        new Date(r.occurredAt).toISOString().slice(0, 10),
        ENTRY_TYPE_LABEL[r.entryType] ?? r.entryType,
        r.counterpartyName ?? "",
        r.reference ?? "",
        r.direction,
        r.amount.toFixed(2),
        r.runningBalance.toFixed(2),
      ].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
      const blob = new Blob([header + body], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `tesoreria-${account?.accountAlias ?? accountId}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo exportar.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-end bg-black/40">
      <div className="h-full w-full max-w-2xl overflow-y-auto bg-[var(--color-surface)] p-5 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h3 className="text-base font-semibold text-[var(--color-text)]">{account?.bankName ?? "Cuenta"}</h3>
            <p className="text-xs text-[var(--color-text-muted)]">{account?.owner ?? account?.accountAlias} {account?.accountNumber ? `· ${account.accountNumber}` : ""}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={exportCsv} disabled={exporting}>{exporting ? "Exportando…" : "Exportar CSV"}</Button>
            <Button variant="ghost" size="sm" onClick={onClose} icon={<X className="h-4 w-4" />}>Cerrar</Button>
          </div>
        </div>

        {account && (
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => onToggleActive(account)}>{account.isActive ? "Desactivar cuenta" : "Reactivar cuenta"}</Button>
            <Button variant="secondary" size="sm" onClick={() => onToggleCustomerPayments(account)}>
              {account.acceptsCustomerPayments ? "Dejar de recibir pagos de clientes" : "Recibir pagos de clientes"}
            </Button>
          </div>
        )}

        {account?.type === "BANK" && <AccountBranchesEditor key={account.id} account={account} branches={branches} onSaved={onChanged} />}

        {account?.balance.pendingOpening && (
          <div className="mb-4 rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-warning-50)] p-3">
            <p className="text-sm font-semibold text-[var(--color-warning-700)]">Pendiente de apertura</p>
            <p className="mt-0.5 text-xs text-[var(--color-warning-700)]">Sin un saldo de apertura declarado, el número de abajo es solo el movimiento del libro, no el saldo real de la cuenta.</p>
            {!showOpeningForm ? (
              <Button variant="secondary" size="sm" className="mt-2" onClick={() => setShowOpeningForm(true)}>Declarar saldo de apertura</Button>
            ) : (
              <OpeningBalanceForm accountId={accountId} onSaved={() => { setShowOpeningForm(false); onChanged(); void load(); }} onCancel={() => setShowOpeningForm(false)} />
            )}
          </div>
        )}

        <div className="mb-3 flex items-center justify-between rounded-lg bg-[var(--color-surface-alt)] px-3 py-2">
          <span className="text-xs text-[var(--color-text-muted)]">Saldo inicial del rango</span>
          <span className="font-mono text-sm font-semibold tabular-nums">{money(rangeStartBalance)}</span>
        </div>

        {loading ? (
          <p className="py-8 text-center text-sm text-[var(--color-text-muted)]">Cargando…</p>
        ) : !rows || rows.length === 0 ? (
          <p className="py-8 text-center text-sm text-[var(--color-text-muted)]">Sin movimientos todavía.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="hm-table w-full text-xs">
              <thead>
                <tr><th>Fecha</th><th>Concepto</th><th className="text-right">Movimiento</th><th className="text-right">Saldo</th><th></th></tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const voided = r.bankDeposit?.voidedAt != null;
                  return (
                    <tr key={r.id} className={voided ? "opacity-60" : ""}>
                      <td className="whitespace-nowrap">{new Date(r.occurredAt).toLocaleDateString("es-NI", { day: "2-digit", month: "2-digit", year: "numeric" })}</td>
                      <td>
                        <p className={["font-medium text-[var(--color-text)]", voided ? "line-through" : ""].join(" ")}>{ENTRY_TYPE_LABEL[r.entryType] ?? r.entryType}</p>
                        {(r.counterpartyName || r.reference) && (
                          <p className={["text-[0.6875rem] text-[var(--color-text-muted)]", voided ? "line-through" : ""].join(" ")}>{[r.counterpartyName, r.reference].filter(Boolean).join(" · ")}</p>
                        )}
                        {voided && <Badge variant="danger">Anulado</Badge>}
                      </td>
                      <td className={["text-right font-mono tabular-nums", voided ? "line-through" : "", r.direction === "IN" ? "text-[var(--color-success-700)]" : "text-[var(--color-danger-600)]"].join(" ")}>
                        {r.direction === "IN" ? "+" : "−"}{r.amount.toLocaleString("es-NI", { minimumFractionDigits: 2 })}
                      </td>
                      <td className="text-right font-mono tabular-nums text-[var(--color-text)]">{r.runningBalance.toLocaleString("es-NI", { minimumFractionDigits: 2 })}</td>
                      <td className="text-right">
                        {r.bankDeposit && !voided && (
                          <Button variant="ghost" size="sm" onClick={() => setVoidingRow(r)}>Anular</Button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {voidingRow?.bankDeposit && (
          <VoidBankDepositModal
            bankDepositId={voidingRow.bankDeposit.id}
            amount={voidingRow.amount}
            occurredAt={voidingRow.occurredAt}
            accountLabel={account ? formatBankAccountOption({ ...account, accountAlias: account.owner ?? account.accountAlias }) : ""}
            confirmedByName={voidingRow.bankDeposit.confirmedBy.fullName ?? voidingRow.bankDeposit.confirmedBy.username}
            onClose={() => setVoidingRow(null)}
            onVoided={() => { setVoidingRow(null); void load(); onChanged(); }}
          />
        )}

        {rows && rows.length > 0 && totalPages > 1 && (
          <div className="mt-3 flex items-center justify-between text-xs text-[var(--color-text-muted)]">
            <span>Página {page} de {totalPages} · {totalCount} movimientos</span>
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="sm" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))} icon={<ChevronLeft className="h-4 w-4" />}>Anterior</Button>
              <Button variant="ghost" size="sm" disabled={page >= totalPages || loading} onClick={() => setPage((p) => Math.min(totalPages, p + 1))} icon={<ChevronRight className="h-4 w-4" />}>Siguiente</Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * prompt-tesoreria-depositos.md Fase 3.4 — anular corrige lo que el Bug 1
 * ya infló: el monto vuelve del banco a la custodia de origen (RECONCILIATION,
 * el corte no se mueve). Motivo obligatorio (≥10 caracteres, el backend
 * revalida). Si el depósito era fantasma (nunca hubo plata real), el
 * siguiente paso es "Ajustar saldo" sobre esa custodia.
 */
function VoidBankDepositModal({
  bankDepositId, amount, occurredAt, accountLabel, confirmedByName, onClose, onVoided,
}: {
  bankDepositId: string;
  amount: number;
  occurredAt: string;
  accountLabel: string;
  confirmedByName: string;
  onClose: () => void;
  onVoided: () => void;
}) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const canConfirm = reason.trim().length >= 10;

  async function submit() {
    if (!canConfirm) return;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-deposits/${bankDepositId}/void`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: reason.trim() }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo anular el depósito.");
      toast.success("Depósito anulado. El monto volvió a la custodia de origen.");
      onVoided();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo anular el depósito.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md space-y-4 rounded-xl bg-[var(--color-surface)] p-5 shadow-2xl">
        <h3 className="text-sm font-semibold text-[var(--color-text)]">Anular depósito</h3>
        <div className="space-y-1.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-alt)] px-3 py-2 text-sm">
          <div className="flex justify-between"><span className="text-[var(--color-text-secondary)]">Monto</span><span className="font-semibold">{money(amount)}</span></div>
          <div className="flex justify-between"><span className="text-[var(--color-text-secondary)]">Cuenta</span><span className="text-right font-medium">{accountLabel}</span></div>
          <div className="flex justify-between"><span className="text-[var(--color-text-secondary)]">Fecha</span><span>{new Date(occurredAt).toLocaleDateString("es-NI", { day: "2-digit", month: "2-digit", year: "numeric" })}</span></div>
          <div className="flex justify-between"><span className="text-[var(--color-text-secondary)]">Registrado por</span><span>{confirmedByName}</span></div>
        </div>
        <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
          Motivo (obligatorio, mínimo 10 caracteres)
          <textarea
            className="hm-input mt-1 w-full"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ej. Depósito duplicado — el mismo efectivo retenido se despachó dos veces."
          />
        </label>
        <p className="rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-warning-50)] px-3 py-2 text-xs text-[var(--color-warning-700)]">
          El monto vuelve a la custodia de origen de este depósito. Si el depósito nunca existió de verdad, después ajustá el saldo de esa custodia.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>Cancelar</Button>
          <Button variant="danger" size="sm" onClick={() => void submit()} disabled={!canConfirm} loading={saving}>Anular depósito</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * prompt-tesoreria-depositos.md Fase 3.4 — da de baja efectivo que nunca
 * existió de verdad en una custodia (el caso fantasma del Bug 1). Una sola
 * entrada OUT — no hay a dónde transferirlo, el tope es el saldo actual.
 */
function AdjustCustodyBalanceModal({ custody, onClose, onAdjusted }: { custody: CustodyRow; onClose: () => void; onAdjusted: () => void }) {
  const [amount, setAmount] = useState(custody.balance.balance.toFixed(2));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const amountNumber = Number(amount) || 0;
  const overCap = amountNumber > custody.balance.balance + 0.01;
  const canConfirm = amountNumber > 0 && !overCap && reason.trim().length >= 10;

  async function submit() {
    if (!canConfirm) return;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/custody-accounts/${custody.account.id}/adjust`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: amountNumber, reason: reason.trim() }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo ajustar la custodia.");
      toast.success("Custodia ajustada.");
      onAdjusted();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo ajustar la custodia.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md space-y-4 rounded-xl bg-[var(--color-surface)] p-5 shadow-2xl">
        <h3 className="text-sm font-semibold text-[var(--color-text)]">Ajustar saldo de custodia</h3>
        <p className="text-xs text-[var(--color-text-muted)]">{custody.account.holderUser?.fullName ?? custody.account.accountAlias} · Saldo actual {money(custody.balance.balance)}</p>
        <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
          Monto a dar de baja (tope: el saldo)
          <Input type="number" step="0.01" min="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className={overCap ? "border-[var(--color-danger-400)]" : ""} />
          {overCap && <p className="mt-1 text-[0.6875rem] font-semibold text-[var(--color-danger-600)]">No puede superar el saldo ({money(custody.balance.balance)}).</p>}
        </label>
        <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
          Motivo (obligatorio, mínimo 10 caracteres)
          <textarea
            className="hm-input mt-1 w-full"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ej. Efectivo fantasma del depósito directo repetido, ya anulado."
          />
        </label>
        <p className="rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-warning-50)] px-3 py-2 text-xs text-[var(--color-warning-700)]">
          Esto reduce el saldo de la custodia sin moverlo a ningún otro lado — úsalo solo cuando el efectivo nunca existió de verdad.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>Cancelar</Button>
          <Button variant="danger" size="sm" onClick={() => void submit()} disabled={!canConfirm} loading={saving}>Ajustar saldo</Button>
        </div>
      </div>
    </div>
  );
}

/**
 * prompt-tesoreria-sin-transito.md Fase 1.5/2 — limpia un remanente legacy
 * en custodia (de un depósito directo de antes de esta fase): sale de la
 * custodia y vuelve al acumulado retenido de la sucursal elegida. branchId
 * es obligatorio y explícito porque una custodia legacy de Master puede
 * tener plata de varias sucursales mezclada — no se puede inferir de la
 * cuenta.
 */
function ReturnCustodyToRetainedModal({ custody, branches, onClose, onReturned }: { custody: CustodyRow; branches: Branch[]; onClose: () => void; onReturned: () => void }) {
  const [branchId, setBranchId] = useState(custody.account.branch?.id ?? "");
  const [amount, setAmount] = useState(custody.balance.balance.toFixed(2));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const amountNumber = Number(amount) || 0;
  const overCap = amountNumber > custody.balance.balance + 0.01;
  const canConfirm = Boolean(branchId) && amountNumber > 0 && !overCap && reason.trim().length >= 10;

  async function submit() {
    if (!canConfirm) return;
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/custody-accounts/${custody.account.id}/return-to-retained`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId, amount: amountNumber, reason: reason.trim() }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo devolver el remanente al acumulado.");
      toast.success("Devuelto al acumulado de la sucursal.");
      onReturned();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo devolver el remanente al acumulado.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-md space-y-4 rounded-xl bg-[var(--color-surface)] p-5 shadow-2xl">
        <h3 className="text-sm font-semibold text-[var(--color-text)]">Devolver a Tesorería</h3>
        <p className="text-xs text-[var(--color-text-muted)]">{custody.account.holderUser?.fullName ?? custody.account.accountAlias} · Saldo actual {money(custody.balance.balance)}</p>
        <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
          Sucursal a la que vuelve
          <select className="hm-input mt-1 w-full" value={branchId} onChange={(e) => setBranchId(e.target.value)} required>
            <option value="">Selecciona una sucursal…</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </label>
        <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
          Monto a devolver (tope: el saldo)
          <Input type="number" step="0.01" min="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className={overCap ? "border-[var(--color-danger-400)]" : ""} />
          {overCap && <p className="mt-1 text-[0.6875rem] font-semibold text-[var(--color-danger-600)]">No puede superar el saldo ({money(custody.balance.balance)}).</p>}
        </label>
        <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
          Motivo (obligatorio, mínimo 10 caracteres)
          <textarea
            className="hm-input mt-1 w-full"
            rows={3}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Ej. Remanente de un depósito directo de antes de la custodia por sucursal."
          />
        </label>
        <p className="rounded-lg border border-[var(--color-info-200)] bg-[var(--color-info-50)] px-3 py-2 text-xs text-[var(--color-info-700)]">
          Esto no es un depósito — la plata no se mueve a ningún banco. Solo corrige el acumulado retenido de la sucursal elegida.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={onClose} disabled={saving}>Cancelar</Button>
          <Button variant="secondary" size="sm" onClick={() => void submit()} disabled={!canConfirm} loading={saving}>Devolver a Tesorería</Button>
        </div>
      </div>
    </div>
  );
}

function OpeningBalanceForm({ accountId, onSaved, onCancel }: { accountId: string; onSaved: () => void; onCancel: () => void }) {
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(localToday());
  const [saving, setSaving] = useState(false);

  async function submit() {
    const parsed = Number(amount);
    if (!Number.isFinite(parsed)) {
      toast.error("Monto inválido.");
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${accountId}/opening-balance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openingBalance: parsed, openingBalanceAt: date }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo declarar la apertura.");
      toast.success("Saldo de apertura declarado. El libro corre desde acá.");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo declarar la apertura.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mt-3 space-y-2 rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-surface)] p-3">
      <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
        Saldo real, tomado del estado de cuenta
        <Input type="number" step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className="mt-1" />
      </label>
      <label className="block text-xs font-semibold text-[var(--color-text-muted)]">
        A esta fecha de corte
        <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="mt-1" />
      </label>
      <p className="text-[0.6875rem] text-[var(--color-text-soft)]">Nada anterior a esta fecha se reconstruye — el libro corre desde acá.</p>
      <div className="flex gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel}>Cancelar</Button>
        <Button variant="success" size="sm" loading={saving} onClick={() => void submit()} icon={<Check className="h-3.5 w-3.5" />}>Declarar apertura</Button>
      </div>
    </div>
  );
}

type CustodyRow = {
  account: { id: string; accountAlias: string; branch: { id: string; code: string; name: string } | null; holderUser: { id: string; fullName: string } | null };
  balance: TreasuryAccountBalance;
  /** Cuenta declarada por el cajero al despachar (DEPOSIT_DISPATCH más reciente) — prefill de A.6. */
  intendedBankAccountId: string | null;
  /** prompt-tesoreria-sin-transito.md Fase 1.5/2 — solo una custodia legacy (de antes de la custodia por sucursal) puede tener un remanente de un depósito directo viejo. */
  isLegacyCustody: boolean;
};

/**
 * Pantalla 4 · Confirmación — Master resuelve una custodia específica, no
 * "agrega un depósito suelto" (prompt-libro-mayor-tesoreria.md §3, §7
 * pruebas 6-7). Si confirma menos de lo que hay en custodia, el resto se
 * queda ahí — no se ajusta solo.
 */
function DepositConfirmationPanel({ bankAccounts, branches, onConfirmed }: { bankAccounts: BankAccount[]; branches: Branch[]; onConfirmed: () => void }) {
  const [custodies, setCustodies] = useState<CustodyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<CustodyRow | null>(null);
  const [adjusting, setAdjusting] = useState<CustodyRow | null>(null);
  const [returning, setReturning] = useState<CustodyRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch("/api/master/treasury/custody-accounts");
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo cargar custodia.");
      setCustodies(unwrapApiData(raw) as CustodyRow[]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo cargar custodia.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  if (!loading && custodies.length === 0) return null;

  return (
    <Card className="p-4">
      <div className="mb-1 flex items-center gap-2">
        <Users className="h-4 w-4 text-[var(--color-master-700)]" />
        <h2 className="text-sm font-semibold text-[var(--color-text)]">Enviado desde caja, por confirmar</h2>
      </div>
      <p className="mb-3 text-xs text-[var(--color-text-muted)]">Efectivo que un cajero despachó hoy con alguien. Confirmalo cuando llegue al banco.</p>
      {loading ? (
        <p className="py-4 text-center text-sm text-[var(--color-text-muted)]">Cargando…</p>
      ) : (
        <div className="space-y-1.5">
          {custodies.map((row) => (
            <div key={row.account.id} className="rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-warning-50)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold text-[var(--color-text)]">{row.account.holderUser?.fullName ?? row.account.accountAlias}</p>
                  <p className="text-xs text-[var(--color-text-muted)]">{row.account.branch?.name ?? "Central"} · Enviado {money(row.balance.balance)}</p>
                </div>
                <div className="flex w-full shrink-0 items-center justify-end gap-2 sm:w-auto">
                  {row.isLegacyCustody && (
                    <Button variant="ghost" size="sm" onClick={() => setReturning(row)}>Devolver a Tesorería</Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => setAdjusting(row)}>Ajustar saldo</Button>
                  <Button variant="secondary" size="sm" onClick={() => setSelected(row)}>Confirmar</Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {adjusting && (
        <AdjustCustodyBalanceModal
          custody={adjusting}
          onClose={() => setAdjusting(null)}
          onAdjusted={() => { setAdjusting(null); void load(); onConfirmed(); }}
        />
      )}
      {returning && (
        <ReturnCustodyToRetainedModal
          custody={returning}
          branches={branches}
          onClose={() => setReturning(null)}
          onReturned={() => { setReturning(null); void load(); onConfirmed(); }}
        />
      )}
      {selected && (
        <ConfirmDepositForm
          custody={selected}
          bankAccounts={bankAccounts}
          onClose={() => setSelected(null)}
          onConfirmed={() => { setSelected(null); void load(); onConfirmed(); }}
        />
      )}
    </Card>
  );
}

function ConfirmDepositForm({ custody, bankAccounts, onClose, onConfirmed }: { custody: CustodyRow; bankAccounts: BankAccount[]; onClose: () => void; onConfirmed: () => void }) {
  // prompt-tesoreria-depositos.md Fase 2 (Bug 2) — el prefill (lo que
  // declaró quien despachó) nunca puede quedar apuntando a una cuenta
  // deshabilitada (USD): si eso pasó, arranca vacío en vez de una opción
  // que no se puede elegir.
  const [bankAccountId, setBankAccountId] = useState(() => {
    const intended = bankAccounts.find((a) => a.id === custody.intendedBankAccountId);
    return intended && intended.currencyCode === "NIO" ? intended.id : "";
  });
  const [amount, setAmount] = useState(custody.balance.balance.toFixed(2));
  const [referenceNumber, setReferenceNumber] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);

  const amountNumber = Number(amount) || 0;
  const remainder = Math.max(0, Math.round((custody.balance.balance - amountNumber) * 100) / 100);
  const discrepant = remainder > 0.01;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!bankAccountId) {
      toast.error("Elegí a cuál cuenta bancaria entró.");
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${bankAccountId}/deposits`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          custodyAccountId: custody.account.id,
          bankAccountId,
          branchId: custody.account.branch?.id ?? bankAccounts.find((a) => a.id === bankAccountId)?.branchId,
          amount: amountNumber,
          referenceNumber: referenceNumber.trim() || undefined,
          notes: notes.trim() || undefined,
        }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo confirmar el depósito.");
      toast.success(discrepant ? `Depósito confirmado. Quedan ${money(remainder)} en custodia.` : "Depósito confirmado.");
      onConfirmed();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo confirmar el depósito.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <form onSubmit={submit} className="w-full max-w-md space-y-3 rounded-xl bg-[var(--color-surface)] p-5 shadow-2xl">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-sm font-semibold">Confirmar depósito</h3>
            <p className="text-xs text-[var(--color-text-muted)]">{custody.account.holderUser?.fullName ?? custody.account.accountAlias} · Enviado {money(custody.balance.balance)}</p>
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={onClose} icon={<X className="h-4 w-4" />}>Cerrar</Button>
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Cuenta destino</label>
          <select className="hm-input w-full" value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)} required>
            <option value="">Selecciona una cuenta…</option>
            {bankAccounts.map((a) => (
              <option key={a.id} value={a.id} disabled={a.currencyCode !== "NIO"}>
                {formatBankAccountOption({ ...a, accountAlias: a.owner ?? a.accountAlias })}{a.currencyCode !== "NIO" ? " — no admite efectivo en córdobas" : ""}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[0.6875rem] text-[var(--color-text-soft)]">Se acreditará en C$ (córdobas).</p>
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Monto confirmado</label>
          <Input type="number" step="0.01" min="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} required />
        </div>
        {discrepant && (
          <p className="rounded-lg bg-[var(--color-warning-50)] px-3 py-2 text-xs text-[var(--color-warning-700)]">
            Confirmando menos de lo enviado. Quedan {money(remainder)} en la custodia de {custody.account.holderUser?.fullName ?? "esta persona"} — no se ajusta solo.
          </p>
        )}
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Referencia (REF#)</label>
          <Input value={referenceNumber} onChange={(e) => setReferenceNumber(e.target.value)} />
        </div>
        <div>
          <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Nombre en boleta</label>
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Nombre completo de quien depositó" />
        </div>
        <Button type="submit" variant="success" loading={saving} className="w-full" icon={<Check className="h-4 w-4" />}>Confirmar depósito</Button>
      </form>
    </div>
  );
}



/**
 * Tarjetas ligadas a una cuenta + registro de pagos que SALEN de esa cuenta
 * (proveedor, planilla, gasto). Es la contraparte del cobro: el cobro entra
 * por venta, el pago sale por acá y baja el saldo esperado de la MISMA cuenta.
 * "Esperado" porque Hammer no se conecta al banco — refleja lo que el negocio
 * registró, no el extracto bancario.
 */
type OpenPayableOrder = { purchaseOrderId: string; orderNumber: string; balance: number; supplierId: string; supplierName: string };

function AccountPaymentsPanel({ accounts, onChanged }: { accounts: BankAccount[]; onChanged: () => void }) {
  const [accountId, setAccountId] = useState("");
  const [entryType, setEntryType] = useState<"SUPPLIER_PAYMENT" | "PAYROLL" | "EXPENSE">("SUPPLIER_PAYMENT");
  const [cardId, setCardId] = useState("");
  const [amount, setAmount] = useState("");
  const [counterpartyName, setCounterpartyName] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [showAddCard, setShowAddCard] = useState(false);
  // prompt-cxp.md Fase 4 — selector opcional de orden de compra: prellena
  // proveedor y monto con el saldo pendiente, y no deja teclear de más.
  const [openOrders, setOpenOrders] = useState<OpenPayableOrder[] | null>(null);
  const [purchaseOrderId, setPurchaseOrderId] = useState("");

  const account = accounts.find((a) => a.id === accountId) ?? null;
  const cards = account?.cards ?? [];
  const cardType = entryType === "PAYROLL" ? "EMPLOYEE" : "SUPPLIER";
  const selectedOrder = openOrders?.find((o) => o.purchaseOrderId === purchaseOrderId) ?? null;

  async function loadOpenOrders() {
    try {
      const res = await apiFetch("/api/master/treasury/payables?onlyOpen=true");
      const raw = await res.json();
      if (!res.ok) return;
      const bySupplier = unwrapApiData(raw) as Array<{ supplierId: string; supplierName: string; orders: Array<{ purchaseOrderId: string; orderNumber: string; balance: number }> }>;
      setOpenOrders(bySupplier.flatMap((s) => s.orders.map((o) => ({ ...o, supplierId: s.supplierId, supplierName: s.supplierName }))));
    } catch { /* non-critical — el selector queda vacío, el pago sigue funcionando sin ligar */ }
  }

  useEffect(() => { void loadOpenOrders(); }, []);

  function selectOrder(id: string) {
    setPurchaseOrderId(id);
    const order = openOrders?.find((o) => o.purchaseOrderId === id) ?? null;
    if (order) {
      setCounterpartyName(order.supplierName);
      setAmount(String(order.balance));
    }
  }

  async function submitPayment(event: React.FormEvent) {
    event.preventDefault();
    if (!accountId) { toast.error("Selecciona la cuenta de la que sale el pago."); return; }
    const numeric = Number(amount);
    if (!Number.isFinite(numeric) || numeric <= 0) { toast.error("El monto debe ser mayor que 0."); return; }
    if (selectedOrder && numeric > selectedOrder.balance + 0.001) {
      toast.error(`El pago no puede superar el saldo pendiente de la orden (${money(selectedOrder.balance)}).`);
      return;
    }
    setSaving(true);
    try {
      const res = await apiFetch("/api/master/treasury/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId,
          amount: numeric,
          entryType,
          counterpartyType: cardType,
          counterpartyName: counterpartyName.trim() || null,
          cardId: cardId || null,
          reference: reference.trim() || null,
          notes: notes.trim() || null,
          purchaseOrderId: purchaseOrderId || null,
        }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo registrar el pago.");
      toast.success("Pago registrado. El saldo de la cuenta bajó.");
      setAmount(""); setCounterpartyName(""); setReference(""); setNotes(""); setCardId(""); setPurchaseOrderId("");
      void loadOpenOrders();
      onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo registrar el pago.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card className="p-4">
      <div className="mb-3 flex items-center gap-2">
        <Banknote className="h-4 w-4 text-[var(--color-master-700)]" />
        <h2 className="text-sm font-semibold text-[var(--color-text)]">Pagos desde cuentas</h2>
      </div>
      <p className="mb-3 text-xs text-[var(--color-text-muted)]">
        Registra un pago a proveedor, planilla o gasto que sale de una cuenta registrada — baja su saldo esperado. Si se paga con una tarjeta ligada a la cuenta, queda el rastro de con cuál.
      </p>

      {accounts.length === 0 ? (
        <p className="py-4 text-center text-sm text-[var(--color-text-muted)]">Agrega una cuenta bancaria primero.</p>
      ) : (
        <form onSubmit={submitPayment} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Cuenta de origen</label>
              <select className="hm-input w-full" value={accountId} onChange={(e) => { setAccountId(e.target.value); setCardId(""); }} required>
                <option value="">Selecciona una cuenta…</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.balance.pendingOpening
                      ? `${formatBankAccountOption({ ...a, accountAlias: a.owner ?? a.accountAlias })} (pendiente de apertura)`
                      : formatBankAccountOption({ ...a, accountAlias: a.owner ?? a.accountAlias }, { balance: a.balance.balance })}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Tipo de pago</label>
              <select
                className="hm-input w-full"
                value={entryType}
                disabled={Boolean(purchaseOrderId)}
                title={purchaseOrderId ? "Un pago ligado a una orden de compra siempre es a proveedor" : undefined}
                onChange={(e) => setEntryType(e.target.value as typeof entryType)}
              >
                <option value="SUPPLIER_PAYMENT">Proveedor</option>
                <option value="PAYROLL">Planilla</option>
                <option value="EXPENSE">Gasto</option>
              </select>
            </div>
          </div>

          {entryType === "SUPPLIER_PAYMENT" && (
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Orden de compra (opcional)</label>
              <select className="hm-input w-full" value={purchaseOrderId} onChange={(e) => selectOrder(e.target.value)}>
                <option value="">Sin ligar a una orden — pago general</option>
                {(openOrders ?? []).map((o) => (
                  <option key={o.purchaseOrderId} value={o.purchaseOrderId}>{o.orderNumber} · {o.supplierName} · {money(o.balance)}</option>
                ))}
              </select>
              {purchaseOrderId && (
                <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                  Prellenado con el proveedor y el saldo pendiente de la orden — el monto no puede superarlo.
                </p>
              )}
            </div>
          )}

          {account && (
            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3">
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--color-text-muted)]">
                  <CreditCard className="h-3.5 w-3.5" /> Tarjetas de esta cuenta
                </div>
                <Button type="button" variant="ghost" size="sm" onClick={() => setShowAddCard((v) => !v)} icon={<Plus className="h-3.5 w-3.5" />}>
                  {showAddCard ? "Cancelar" : "Agregar tarjeta"}
                </Button>
              </div>
              {cards.length === 0 ? (
                <p className="text-xs text-[var(--color-text-muted)]">Sin tarjetas ligadas. El pago se registra como transferencia/efectivo de la cuenta.</p>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => setCardId("")}
                    className={["rounded-md border px-2.5 py-1 text-xs", cardId === "" ? "border-[var(--color-master-500)] bg-[var(--color-master-50)] font-semibold" : "border-[var(--color-border)]"].join(" ")}>
                    Sin tarjeta
                  </button>
                  {cards.map((c) => (
                    <button key={c.id} type="button" onClick={() => setCardId(c.id)}
                      className={["rounded-md border px-2.5 py-1 text-xs", cardId === c.id ? "border-[var(--color-master-500)] bg-[var(--color-master-50)] font-semibold" : "border-[var(--color-border)]"].join(" ")}>
                      {c.label}{c.last4 ? ` ··${c.last4}` : ""} <Badge variant="neutral">{c.cardType === "CREDIT" ? "Crédito" : "Débito"}</Badge>
                    </button>
                  ))}
                </div>
              )}
              {showAddCard && (
                <AddCardForm accountId={account.id} onSaved={() => { setShowAddCard(false); onChanged(); }} />
              )}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Monto{selectedOrder ? ` (máx. ${money(selectedOrder.balance)})` : ""}</label>
              <Input type="number" step="0.01" min="0.01" max={selectedOrder ? selectedOrder.balance : undefined} value={amount} onChange={(e) => setAmount(e.target.value)} required />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">{entryType === "PAYROLL" ? "Empleado" : "Proveedor / beneficiario"}</label>
              <Input value={counterpartyName} onChange={(e) => setCounterpartyName(e.target.value)} placeholder="Nombre" />
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Referencia</label>
              <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="No. de factura / comprobante" />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-[var(--color-text-muted)]">Notas</label>
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
            </div>
          </div>
          <Button type="submit" variant="success" loading={saving} className="w-full sm:w-auto" icon={<Check className="h-4 w-4" />}>Registrar pago</Button>
        </form>
      )}
    </Card>
  );
}

function AddCardForm({ accountId, onSaved }: { accountId: string; onSaved: () => void }) {
  const [label, setLabel] = useState("");
  const [brand, setBrand] = useState("");
  const [last4, setLast4] = useState("");
  const [cardType, setCardType] = useState<"DEBIT" | "CREDIT">("DEBIT");
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!label.trim()) { toast.error("Ponle un nombre a la tarjeta."); return; }
    if (last4 && !/^\d{4}$/.test(last4)) { toast.error("Los últimos 4 deben ser 4 dígitos."); return; }
    setSaving(true);
    try {
      const res = await apiFetch(`/api/master/treasury/bank-accounts/${accountId}/cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ label: label.trim(), brand: brand.trim() || null, last4: last4 || null, cardType }),
      });
      const raw = await res.json().catch(() => null);
      if (!res.ok) throw new Error(raw?.error?.message ?? "No se pudo agregar la tarjeta.");
      toast.success("Tarjeta agregada.");
      setLabel(""); setBrand(""); setLast4(""); setCardType("DEBIT");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "No se pudo agregar la tarjeta.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="mt-3 grid gap-2 border-t border-[var(--color-border)] pt-3 sm:grid-cols-4">
      <Input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Nombre (ej. BAC Empresarial)" className="sm:col-span-2" />
      <Input value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="Marca (VISA…)" />
      <Input value={last4} onChange={(e) => setLast4(e.target.value)} placeholder="Últimos 4" maxLength={4} inputMode="numeric" />
      <select className="hm-input" value={cardType} onChange={(e) => setCardType(e.target.value as "DEBIT" | "CREDIT")}>
        <option value="DEBIT">Débito</option>
        <option value="CREDIT">Crédito</option>
      </select>
      <Button type="submit" variant="secondary" size="sm" loading={saving} className="sm:col-span-3" icon={<Plus className="h-3.5 w-3.5" />}>Guardar tarjeta</Button>
    </form>
  );
}
