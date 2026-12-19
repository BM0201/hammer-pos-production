"use client";

import Link from "next/link";
import type { Route } from "next";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { UsdSalesLine, type UsdSales } from "@/components/operations/usd-sales-line";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import toast from "react-hot-toast";
import {
  Users,
  Wallet,
  CircleDot,
  RefreshCw,
  ClipboardCheck,
  History,
  AlertTriangle,
  CheckCircle2,
  Settings,
  Activity,
  FileText,
  Ban,
  X,
  Eye,
  User as UserIcon,
  Package,
  CreditCard,
  Receipt,
  Printer,
  ChevronDown,
  type LucideIcon,
} from "lucide-react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { useSession } from "@/lib/client/session";
import { isViewerRole } from "@/modules/rbac/role-routing";
import { fmtDateNumeric, localToday, qty2 } from "@/lib/format";
import { useOperationalPolling } from "@/lib/realtime/use-operational-polling";
import { PayrollSuggestedCard } from "@/components/finance/payroll-suggested-card";
import { AttendanceTodayCard } from "@/components/payroll/attendance-today-card";
import { ApprovalsQueue } from "@/components/approvals/approvals-queue";
import { MasterCreditSummaryCard } from "@/components/credit/credit-panels";

const MANAGEMENT_LINKS: { href: string; label: string; description: string; icon: LucideIcon }[] = [
  { href: "/app/master/cash-closure-reports", label: "Cierres de Caja", description: "Revisar y aprobar cierres", icon: Wallet },
  { href: "/app/master/cash-boxes", label: "Cajas Físicas", description: "Administrar cajas por sucursal", icon: Settings },
  { href: "/app/master/settings/operational-day-auto", label: "Automatización Operativa", description: "Apertura de día, cierre de cajas y cierre operativo", icon: Activity },
  { href: "/app/master/users/activity", label: "Detalle de usuarios", description: "Actividad y sesiones en detalle", icon: Activity },
];

/* ── Types ── */

type ConnectedUser = {
  userId: string;
  username: string;
  globalRole: string;
  status: "ONLINE" | "IDLE" | "OFFLINE";
  currentModule: string | null;
  branch: { code: string; name: string } | null;
  lastSeenAt: string | null;
  activeCashSessions: { id: string }[];
};

type RunningOutItem = { productId: string; name: string; unit: string; onHand: number; perDay: number | null; salesCount: number; daysOfCover: number | null; level: "out" | "short" | "watch" | "ok" };
type RunningOut = { total: number; outCount: number; items: RunningOutItem[]; out?: Array<Pick<RunningOutItem, "productId" | "name" | "unit" | "perDay" | "salesCount">> };

function runningOutLabel(p: RunningOutItem): string {
  if (p.daysOfCover === null) return "Bajo mínimo";
  if (p.daysOfCover < 1) return "Menos de 1 día";
  const days = Math.floor(p.daysOfCover);
  return `${days} ${days === 1 ? "día" : "días"}`;
}

const RUNNING_OUT_TONE = (p: RunningOutItem) =>
  p.level === "watch" ? "bg-[var(--color-warning-50)] text-[var(--color-warning-700)]" : "bg-[var(--color-danger-50)] text-[var(--color-danger-700)]";

const RUNNING_OUT_SHOWN = 8;

function RunningOutList({ data, branchName }: { data: RunningOut; branchName: string }) {
  const [open, setOpen] = useState(false);
  const hasMore = data.items.length > RUNNING_OUT_SHOWN || data.outCount > 0;
  return (
    <div className="border-t border-[var(--color-border)] pt-2 mt-1.5">
      <p className="text-[11px] font-semibold text-[var(--color-text-muted)] mb-1">
        Por acabarse{data.total > 0 ? ` · ${data.total}` : ""}
      </p>
      {data.items.length === 0 ? (
        <p className="text-[11px] text-[var(--color-text-soft)]">Lo que se vende alcanza para más de una semana.</p>
      ) : (
        <ul className="space-y-1">
          {data.items.slice(0, RUNNING_OUT_SHOWN).map((p) => (
            <li key={p.productId} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--color-text-secondary)]" title={p.name}>{p.name}</span>
              <span className="shrink-0 text-[10.5px] text-[var(--color-text-muted)] font-mono">{qty2(Math.max(p.onHand, 0))} {p.unit}</span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${RUNNING_OUT_TONE(p)}`}>{runningOutLabel(p)}</span>
            </li>
          ))}
        </ul>
      )}
      {data.outCount > 0 && (
        <p className="mt-1 text-[11px] font-semibold text-[var(--color-danger-700)]">Ya agotados: {data.outCount}</p>
      )}
      {hasMore && (
        <button type="button" onClick={() => setOpen(true)} className="mt-1.5 min-h-8 text-[11.5px] font-semibold text-[var(--color-master-700)] hover:underline">
          Ver todo →
        </button>
      )}
      {open && (
        <Dialog title={`Por acabarse en ${branchName}`} subtitle="Lo vendido en las últimas 2 semanas. Un pedido grande de una sola vez no cuenta como ritmo." onClose={() => setOpen(false)} size="lg">
          {data.items.length > 0 && (
            <Table>
              <THead><TR><TH>Producto</TH><TH className="text-right">Queda</TH><TH className="text-right">Se vende al día</TH><TH className="text-right">Alcanza</TH></TR></THead>
              <TBody>
                {data.items.map((p) => (
                  <TR key={p.productId}>
                    <TD>{p.name}</TD>
                    <TD className="text-right tabular-nums">{qty2(Math.max(p.onHand, 0))} {p.unit}</TD>
                    <TD className="text-right tabular-nums">{p.perDay === null ? "—" : qty2(p.perDay)} <span className="text-[var(--color-text-muted)]">({p.salesCount} {p.salesCount === 1 ? "venta" : "ventas"})</span></TD>
                    <TD className="text-right"><span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${RUNNING_OUT_TONE(p)}`}>{runningOutLabel(p)}</span></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
          {(data.out?.length ?? 0) > 0 && (
            <>
              <p className="mt-4 mb-1 text-[13px] font-bold text-[var(--color-danger-700)]">Ya agotados ({data.out!.length})</p>
              <ul className="divide-y divide-[var(--color-border)] text-[13px]">
                {data.out!.map((p) => (
                  <li key={p.productId} className="flex justify-between gap-3 py-1.5">
                    <span className="min-w-0">{p.name}</span>
                    <span className="shrink-0 text-[var(--color-text-muted)] tabular-nums">{p.salesCount} {p.salesCount === 1 ? "venta" : "ventas"} en 2 semanas</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Dialog>
      )}
    </div>
  );
}

type BranchBlock = {
  branchId: string;
  branchCode: string;
  branchName: string;
  boxesTotal: number;
  boxesActive: number;
  openSessions: number;
  reconcilingSessions: number;
  pendingReviewSessions: number;
  salesToday: number;
  paidSalesCount: number;
  pendingPaymentTotal: number;
  pendingPaymentCount: number;
  openingCashTotal: number;
  cashTenderNetTotal: number;
  cashMovementsNet: number;
  cashExpensesTotal: number;
  cashOutflowsTotal: number;
  expectedCashOnHand: number;
  cashNetWithoutOpening: number;
  cardTenderTotal: number;
  transferTenderTotal: number;
  otherTenderTotal: number;
  creditTenderTotal?: number;
  retentionTenderTotal?: number;
  estimatedCostOfGoodsSold: number | null;
  estimatedGrossProfit: number | null;
  activeCashSessionIds: string[];
  lastSale: { orderNumber: string; amount: number; paidAt: string; method: string } | null;
  /** Vendido en 2 semanas que alcanza 7 días o menos; lo agotado, solo contado. */
  runningOut?: RunningOut;
  operationalDay: {
    lifecycle: string;
    reviewStatus: string;
    salesTotal: number;
    expectedCashTotal: number | null;
    countedCashTotal: number | null;
    cashDifferenceTotal: number | null;
    openCashSessionsCount: number;
    autoClosedPendingReviewCount: number;
    pendingDispatchCount: number;
  } | null;
};

type CashClosure = {
  id: string;
  status: string;
  branchCode: string;
  branchName: string;
  boxCode: string;
  boxName: string;
  openedBy: string | null;
  closedBy: string | null;
  openedAt: string;
  closedAt: string | null;
  autoClosedBySystem: boolean;
  requiresReview: boolean;
  openingAmount: number;
  expectedCashAmount: number | null;
  expectedUsdAmount?: number | null;
  countedCashAmount: number | null;
  differenceAmount: number | null;
};

type CommandCenter = {
  generatedAt: string;
  totals: {
    salesToday: number;
    openSessions: number;
    pendingReviewSessions: number;
    reconcilingSessions: number;
    closuresCompletedToday: number;
    boxesActive: number;
    boxesTotal: number;
    usersOnline: number;
    usersIdle: number;
    usersOffline: number;
    paidSalesCount: number;
    pendingPaymentTotal: number;
    pendingPaymentCount: number;
    openingCashTotal: number;
    cashTenderNetTotal: number;
    cashMovementsNet: number;
    cashExpensesTotal: number;
    cashOutflowsTotal: number;
    expectedCashOnHand: number;
    cashNetWithoutOpening: number;
    cardTenderTotal: number;
    transferTenderTotal: number;
    otherTenderTotal: number;
    creditTenderTotal?: number;
    retentionTenderTotal?: number;
    usdSales?: UsdSales | null;
  };
  attention: {
    pendingApprovals: number;
    criticalBrainDecisions: number;
    openSecurityAlerts: number;
    pendingReviewDays: number;
    staleActiveDays: number;
    productsMissingPrice: number;
    pendingDispatchTotal: number;
  };
  users: {
    summary: { online: number; idle: number; offline: number; openCashSessions: number };
    list: ConnectedUser[];
  };
  byBranch: BranchBlock[];
  cashClosures: { pending: CashClosure[]; completedToday: CashClosure[]; history: CashClosure[] };
};

type ManagedOrder = {
  id: string;
  orderNumber: string;
  deliveryOrderNumber: string | null;
  deliveryOrderIssuedAt: string | null;
  documentMode: string;
  requiresManualInvoice: boolean;
  manualInvoiceSeries: string | null;
  manualInvoiceNumber: string | null;
  manualInvoiceStatus: string | null;
  manualInvoiceRegisteredAt: string | null;
  manualInvoiceCustomerName: string | null;
  manualInvoiceCustomerRuc: string | null;
  latestPaymentAt: string | null;
  paymentStatus: string | null;
  paymentMethod: string | null;
  commercialDate: string;
  status: string;
  grandTotal: number;
  createdAt: string;
  branch: { id: string; code: string; name: string };
  customerName: string | null;
  createdByName: string | null;
  linesCount: number;
  cancellable: boolean;
};

type OrderDetail = {
  id: string;
  orderNumber: string;
  status: string;
  cancellable: boolean;
  createdAt: string;
  updatedAt: string;
  notes: string | null;
  branch: { id: string; code: string; name: string };
  createdBy: { id: string; name: string; username: string } | null;
  customer: {
    id: string; code: string; name: string; legalName: string;
    taxId: string | null; phone: string | null; email: string | null; address: string | null;
  } | null;
  totals: { subtotal: number; discountTotal: number; taxTotal: number; transportAmount: number; cardPriceAmount?: number; grandTotal: number };
  documentMode: string;
  requiresManualInvoice: boolean;
  manualInvoice: {
    series: string | null; number: string | null; date: string | null;
    customerName: string | null; customerRuc: string | null; status: string;
    registeredBy: string | null; registeredAt: string | null; notes: string | null;
  } | null;
  lines: {
    id: string; productId: string; productName: string; sku: string | null;
    unit: string | null; quantity: number; unitPrice: number;
    discountAmount: number; lineSubtotal: number;
  }[];
  payments: {
    id: string; method: string; status: string; amount: number; currencyCode: string;
    referenceNumber: string | null; paidAt: string; receivedByName: string | null;
    tenders: {
      id: string; method: string; amount: number; receivedAmount: number | null;
      changeAmount: number | null; referenceNumber: string | null;
    }[];
  }[];
  auditTrail: {
    id: string; occurredAt: string; action: string; module: string;
    actorName: string | null; metadata: unknown;
  }[];
};

/* ── Helpers ── */

const money = (n: number) => `C$${n.toFixed(2)}`;

const ORDER_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Borrador", PENDING_PAYMENT: "Pago pendiente", PAID: "Pagada",
  DISPATCH_PENDING: "Despacho pendiente", DISPATCHED: "Despachada", CANCELLED: "Anulada",
  RETURN_REQUESTED: "Devolución solicitada", RETURN_APPROVED: "Devolución aprobada",
  RETURN_REJECTED: "Devolución rechazada", RETURNED: "Devuelta",
};

function orderStatusBadge(status: string) {
  const label = ORDER_STATUS_LABELS[status] ?? status;
  if (status === "CANCELLED") return <Badge variant="danger">{label}</Badge>;
  if (status === "PAID" || status === "DISPATCHED") return <Badge variant="success">{label}</Badge>;
  if (status === "PENDING_PAYMENT" || status === "DISPATCH_PENDING") return <Badge variant="warning">{label}</Badge>;
  if (status.startsWith("RETURN") || status === "RETURNED") return <Badge variant="info">{label}</Badge>;
  return <Badge variant="neutral">{label}</Badge>;
}

function localDateTime(iso: string): string {
  return new Date(iso).toLocaleString("es-NI", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", timeZone: "America/Managua",
  });
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  CASH: "Efectivo", CARD: "Tarjeta", TRANSFER: "Transferencia",
  CREDIT: "Crédito", CHECK: "Cheque", MIXED: "Mixto", RETENTION: "Retención", OTHER: "Otro",
};
const paymentMethodLabel = (m: string) => PAYMENT_METHOD_LABELS[m] ?? m;

const AUDIT_ACTION_LABELS: Record<string, string> = {
  SALE_ORDER_CANCELLED: "Factura anulada",
  SALE_ORDER_CANCEL_DENIED: "Intento de anulación denegado",
};
const auditActionLabel = (a: string) => AUDIT_ACTION_LABELS[a] ?? a;


function timeAgo(iso: string | null): string {
  if (!iso) return "—";
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return "ahora";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `hace ${h} h`;
  return fmtDateNumeric(iso);
}

const STATUS_LABELS: Record<string, string> = {
  OPEN: "Abierta", RECONCILING: "En conciliación",
  AUTO_CLOSED_PENDING_REVIEW: "Pendiente de revisión",
  AUTO_CLOSED: "Cerrada (auto)", CLOSED: "Cerrada", PERMANENTLY_CLOSED: "Cerrada definitiva",
};

const DAY_LIFECYCLE_LABELS: Record<string, string> = {
  ACTIVE: "En curso", AWAITING_REVIEW: "Esperando confirmación", CANCELLED: "Anulado",
};

function statusBadge(status: string) {
  if (status === "OPEN") return <Badge variant="success">{STATUS_LABELS[status]}</Badge>;
  if (status === "RECONCILING") return <Badge variant="warning">{STATUS_LABELS[status]}</Badge>;
  if (status === "AUTO_CLOSED_PENDING_REVIEW") return <Badge variant="danger">{STATUS_LABELS[status]}</Badge>;
  return <Badge variant="neutral">{STATUS_LABELS[status] ?? status}</Badge>;
}

function presenceDot(status: ConnectedUser["status"]) {
  const color =
    status === "ONLINE" ? "var(--color-success-500)" :
    status === "IDLE"   ? "var(--color-warning-500)" :
    "var(--color-text-soft)";
  return <CircleDot className="h-3.5 w-3.5" style={{ color }} />;
}

/* ── v7 primitives ── */

/**
 * Título de sección quieto: texto normal (no eyebrow uppercase), conteo
 * opcional al lado, sin la línea horizontal de ancho completo. Reemplaza a
 * SectionHeader en las secciones que no son un panel con tabla (Sucursales,
 * Gestión rápida) — ver PanelHeader para los paneles con tabla.
 */
function SectionTitle({
  title,
  count,
  action,
}: {
  title: string;
  count?: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-baseline gap-2 mb-2.5">
      <h2 className="text-[13.5px] font-bold text-[var(--color-text)]">{title}</h2>
      {count && <span className="font-mono text-[11px] text-[var(--color-text-soft)]">{count}</span>}
      <div className="flex-1" />
      {action}
    </div>
  );
}

/**
 * Header de panel unificado (Cierres de Caja, Usuarios conectados, Gestión
 * de Facturas): icono + título + subtítulo opcional a la izquierda,
 * controles (tabs, filtros, acciones) a la derecha en una sola fila que
 * envuelve en pantallas chicas.
 */
function PanelHeader({
  icon: Icon,
  title,
  subtitle,
  children,
}: {
  icon: LucideIcon;
  title: string;
  subtitle?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-[var(--color-border)] flex-wrap">
      <div className="flex items-center gap-2">
        <Icon className="h-4 w-4 text-[var(--color-text-muted)] flex-shrink-0" />
        <div>
          <span className="text-[12.5px] font-bold text-[var(--color-text)]">{title}</span>
          {subtitle && <p className="text-[10px] text-[var(--color-text-muted)]">{subtitle}</p>}
        </div>
      </div>
      {children && <div className="flex items-center gap-2 flex-wrap">{children}</div>}
    </div>
  );
}

/**
 * Tabs segmentados reutilizables (píldora con fondo alterno, activo =
 * superficie + sombra) — mismo lenguaje visual en Cierres de Caja y
 * Gestión de Facturas en vez de que cada panel invente su propio estilo.
 */
function SegmentedTabs<T extends string>({
  options,
  value,
  onChange,
}: {
  options: { key: T; label: string; count?: number }[];
  value: T;
  onChange: (key: T) => void;
}) {
  return (
    <div
      className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--color-border)] p-0.5"
      style={{ background: "var(--color-surface-alt)" }}
    >
      {options.map((opt) => {
        const active = opt.key === value;
        return (
          <button
            key={opt.key}
            type="button"
            onClick={() => onChange(opt.key)}
            className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-bold transition-colors"
            style={active
              ? { background: "var(--color-surface)", color: "var(--color-text)", boxShadow: "var(--shadow-card)" }
              : { color: "var(--color-text-muted)" }}
          >
            {opt.label}
            {opt.count !== undefined && (
              <span
                className="rounded-full px-1.5 font-mono text-[9.5px]"
                style={{
                  background: active ? "var(--color-surface-alt)" : "var(--color-border)",
                  color: active ? "var(--color-text)" : "var(--color-text-muted)",
                }}
              >
                {opt.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function KpiV7({
  label,
  value,
  helper,
  tone = "neutral",
  icon: Icon,
}: {
  label: string;
  value: string | number;
  helper?: string;
  tone?: "ok" | "alert" | "neutral";
  icon: LucideIcon;
}) {
  const dotColor = tone === "ok" ? "var(--v7-success)" : tone === "alert" ? "var(--v7-warning)" : "var(--v7-inactive)";
  return (
    <div
      className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-4"
      style={{ boxShadow: "var(--shadow-card)" }}
    >
      <div className="flex items-center justify-between mb-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--color-text-secondary)]">
          {label}
        </span>
        <Icon className="h-4 w-4 text-[var(--color-text-soft)] opacity-70" />
      </div>
      <div className="font-mono text-[26px] font-bold leading-none text-[var(--color-text)] mb-2.5">
        {value}
      </div>
      {helper && (
        <div className="flex items-center gap-1.5">
          <div className="h-1.5 w-1.5 rounded-full flex-shrink-0" style={{ background: dotColor }} />
          <span className="text-[11px] font-medium text-[var(--color-text-muted)]">{helper}</span>
        </div>
      )}
    </div>
  );
}

/* ── Franja "Requiere atención" ── */

type AttentionTone = "danger" | "warning" | "info";

type AttentionItem = {
  key: string;
  count: number;
  label: string;
  href: string;
  tone: AttentionTone;
};

const ATTENTION_TONE_STYLES: Record<AttentionTone, { bg: string; border: string; text: string }> = {
  danger: { bg: "color-mix(in srgb, var(--color-danger-500) 10%, transparent)", border: "color-mix(in srgb, var(--color-danger-500) 35%, transparent)", text: "var(--color-danger-600)" },
  warning: { bg: "color-mix(in srgb, var(--color-warning-500) 12%, transparent)", border: "color-mix(in srgb, var(--color-warning-500) 40%, transparent)", text: "var(--color-warning-700)" },
  info: { bg: "color-mix(in srgb, var(--color-info-500) 10%, transparent)", border: "color-mix(in srgb, var(--color-info-500) 35%, transparent)", text: "var(--color-info-700)" },
};


/**
 * Arriba de todo, las dos preguntas del dueño: ¿cuánto vendimos hoy? (un
 * solo número grande) y ¿hay algo esperando mi decisión? (lleva a "Por decidir").
 */
function TodayHero({
  totals,
  branches,
  decisions,
  generatedAt,
  refreshing,
  onRefresh,
}: {
  totals: CommandCenter["totals"];
  branches: BranchBlock[];
  decisions: number;
  generatedAt?: string;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const profits = branches.map((b) => b.estimatedGrossProfit).filter((p): p is number => p !== null);
  const profit = profits.length ? profits.reduce((a, b) => a + b, 0) : null;
  const tone = decisions > 0 ? "var(--color-warning-700)" : "var(--color-success-700)";
  return (
    <div
      className="grid gap-4 rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-4 sm:p-5 md:grid-cols-[1fr_auto] md:items-center"
      style={{ boxShadow: "var(--shadow-card)" }}
    >
      <div className="min-w-0">
        <p className="text-[12px] font-semibold text-[var(--color-text-muted)]">Ventas de hoy · {branches.length} sucursales</p>
        <p className="text-[34px] font-bold leading-tight tabular-nums text-[var(--color-text)]" style={{ fontFamily: "'DM Mono', monospace", letterSpacing: "-0.02em" }}>
          {money(totals.salesToday)}
        </p>
        <p className="text-[12.5px] text-[var(--color-text-secondary)]">
          {totals.paidSalesCount} venta(s) cobrada(s)
          {(totals.creditTenderTotal ?? 0) > 0 ? <> · <strong className="tabular-nums text-[var(--color-warning-700)]">{money(totals.creditTenderTotal ?? 0)}</strong> al crédito, aún no entra a caja</> : null}
          {profit !== null ? <> · utilidad estimada <strong className="tabular-nums">{money(profit)}</strong></> : null}
          {totals.pendingPaymentCount > 0 ? <> · {totals.pendingPaymentCount} por cobrar</> : null}
        </p>
      </div>
      <div className="flex flex-col items-start gap-2 md:items-end">
        <a
          href="#por-decidir"
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-3.5 py-2 text-[13px] font-semibold"
          style={{ color: tone, borderColor: `color-mix(in srgb, ${tone} 35%, transparent)`, background: `color-mix(in srgb, ${tone} 8%, transparent)` }}
        >
          {decisions > 0 ? <AlertTriangle className="h-4 w-4" aria-hidden /> : <CheckCircle2 className="h-4 w-4" aria-hidden />}
          {decisions > 0 ? `${decisions} cosa(s) esperan tu decisión` : "Sin alertas pendientes"}
        </a>
        <div className="flex items-center gap-2 text-[11px] text-[var(--color-text-soft)]">
          <span className="relative flex h-[7px] w-[7px]" aria-hidden>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 motion-reduce:animate-none" style={{ background: "var(--color-success-600)" }} />
            <span className="relative inline-flex h-[7px] w-[7px] rounded-full" style={{ background: "var(--color-success-600)" }} />
          </span>
          <span>En vivo{generatedAt ? ` · ${localDateTime(generatedAt)}` : ""}</span>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-[var(--color-border)] px-2.5 text-[11.5px] font-semibold text-[var(--color-text)] hover:bg-[var(--color-surface-alt)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden />
            Actualizar
          </button>
        </div>
      </div>
    </div>
  );
}

/** Bloque plegado: lo secundario no compite con lo que espera decisión; se monta solo al abrir. */
function Fold({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-[44px] w-full items-center justify-between gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-2 text-left hover:bg-[var(--color-surface-alt)]"
      >
        <span>
          <span className="text-[13px] font-semibold text-[var(--color-text)]">{title}</span>
          {hint ? <span className="ml-2 text-[11.5px] text-[var(--color-text-muted)]">{hint}</span> : null}
        </span>
        <ChevronDown className={`h-4 w-4 text-[var(--color-text-muted)] transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {open ? <div className="mt-2">{children}</div> : null}
    </div>
  );
}

function AttentionStrip({ items }: { items: AttentionItem[] }) {
  const visible = items.filter((item) => item.count > 0);
  if (visible.length === 0) return null;
  return (
    <div
      className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-3"
      style={{ boxShadow: "var(--shadow-card)" }}
    >
      <div className="flex items-center gap-2 mb-2">
        <AlertTriangle className="h-3.5 w-3.5 text-[var(--color-warning-700)]" />
        <span className="text-[10px] font-bold uppercase tracking-[0.08em] text-[var(--color-text-secondary)]">
          Requiere tu atención
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        {visible.map((item) => {
          const tone = ATTENTION_TONE_STYLES[item.tone];
          return (
            <Link
              key={item.key}
              href={item.href as Route}
              className="flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[12px] font-medium transition-transform hover:scale-[1.02]"
              style={{ background: tone.bg, borderColor: tone.border, color: tone.text }}
            >
              <span className="font-mono font-bold">{item.count}</span>
              <span>{item.label}</span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

/* ── Desglose global de cobros del día por método ── */

function PaymentMethodsStrip({ totals }: { totals: CommandCenter["totals"] }) {
  const segments: Array<{ label: string; value: number; color: string; warn?: boolean }> = [
    { label: "Efectivo", value: totals.cashTenderNetTotal, color: "var(--color-success-600)" },
    { label: "Tarjeta", value: totals.cardTenderTotal, color: "var(--color-master-600)" },
    { label: "Transferencia", value: totals.transferTenderTotal, color: "var(--color-info-600)" },
    ...(totals.otherTenderTotal > 0 ? [{ label: "Otros", value: totals.otherTenderTotal, color: "var(--color-text-soft)" }] : []),
    { label: "Pendiente", value: totals.pendingPaymentTotal, color: "var(--color-warning-600)", warn: true },
    // Crédito y retención: la mercadería salió pero el dinero no entró a caja ni banco.
    ...((totals.creditTenderTotal ?? 0) > 0 ? [{ label: "Al crédito · no ha entrado", value: totals.creditTenderTotal ?? 0, color: "var(--color-danger-500)", warn: true }] : []),
    ...((totals.retentionTenderTotal ?? 0) > 0 ? [{ label: "Retención · constancia", value: totals.retentionTenderTotal ?? 0, color: "var(--color-text-soft)" }] : []),
  ];
  const notCollected = (totals.creditTenderTotal ?? 0) + (totals.retentionTenderTotal ?? 0);
  const collectedTotal = totals.cashTenderNetTotal + totals.cardTenderTotal + totals.transferTenderTotal + totals.otherTenderTotal;
  const barTotal = collectedTotal + totals.pendingPaymentTotal + notCollected;

  return (
    <div
      className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] px-4 py-3"
      style={{ boxShadow: "var(--shadow-card)" }}
    >
      <div className="flex items-center gap-2 mb-2.5">
        <CreditCard className="h-3.5 w-3.5 text-[var(--color-text-muted)]" />
        <span className="text-[11.5px] font-semibold text-[var(--color-text)]">Cobros del día</span>
        <span className="font-mono text-[11px] text-[var(--color-text-soft)]">· {money(collectedTotal)}</span>
      </div>

      {/* Barra de composición — la proporción es el dato, la dice mejor que una lista de números */}
      <div className="h-[9px] rounded-full overflow-hidden flex mb-2.5" style={{ background: "var(--color-surface-alt)" }}>
        {barTotal > 0 ? (
          segments
            .filter((s) => s.value > 0)
            .map((s) => (
              <div
                key={s.label}
                title={`${s.label}: ${money(s.value)}`}
                style={{ width: `${(s.value / barTotal) * 100}%`, background: s.color }}
              />
            ))
        ) : null}
      </div>

      {/* Leyenda compacta */}
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        {segments.map((s) => (
          <div key={s.label} className="flex items-center gap-1.5">
            <span className="h-2 w-2 flex-shrink-0 rounded-[2px]" style={{ background: s.color }} />
            <span className="text-[11px] text-[var(--color-text-muted)]">{s.label}</span>
            <span
              className="font-mono text-[11.5px] font-bold"
              style={{ color: s.warn && s.value > 0 ? "var(--color-warning-700)" : "var(--color-text)" }}
            >
              {money(s.value)}
            </span>
          </div>
        ))}
      </div>
      {totals.usdSales ? <div className="mt-2.5"><UsdSalesLine usdSales={totals.usdSales} /></div> : null}
    </div>
  );
}

/* ── Cash closures table ── */

function ClosuresTable({
  rows,
  showDifference,
  onRegisterDifference,
  reviewingId,
}: {
  rows: CashClosure[];
  showDifference: boolean;
  onRegisterDifference?: (row: CashClosure) => void;
  reviewingId?: string | null;
}) {
  if (rows.length === 0) {
    return (
      <div className="py-8 text-center font-mono text-xs text-[var(--color-text-muted)]">
        Sin registros.
      </div>
    );
  }
  return (
    <Table>
      <THead>
        <TR>
          <TH>Sucursal / Caja</TH>
          <TH>Estado</TH>
          <TH>Responsable</TH>
          <TH className="text-right">Esperado</TH>
          <TH className="text-right">Contado</TH>
          {showDifference && <TH className="text-right">Diferencia</TH>}
          <TH className="text-right">Hora</TH>
          {onRegisterDifference && <TH className="text-right">Acciones</TH>}
        </TR>
      </THead>
      <TBody>
        {rows.map((r) => (
          <TR key={r.id}>
            <TD>
              <div className="flex flex-col">
                <span className="font-medium text-[var(--color-text)]">{r.branchCode} · {r.boxName}</span>
                <span className="text-xs text-[var(--color-text-muted)]">{r.branchName}</span>
              </div>
            </TD>
            <TD>
              <div className="flex items-center gap-1.5">
                {statusBadge(r.status)}
                {r.autoClosedBySystem && (
                  <span className="text-[0.625rem] text-[var(--color-text-soft)] uppercase tracking-wide">auto</span>
                )}
              </div>
            </TD>
            <TD className="text-sm text-[var(--color-text-secondary)]">{r.closedBy ?? r.openedBy ?? "—"}</TD>
            <TD className="text-right font-mono text-xs">{r.expectedCashAmount === null ? "—" : money(r.expectedCashAmount)}</TD>
            <TD className="text-right font-mono text-xs">{r.countedCashAmount === null ? "—" : money(r.countedCashAmount)}</TD>
            {showDifference && (
              <TD className="text-right font-mono text-xs">
                {r.differenceAmount === null ? "—" : (
                  <span className={Math.abs(r.differenceAmount) < 0.01 ? "text-[var(--color-success-700)]" : "text-[var(--color-danger-600)] font-semibold"}>
                    {money(r.differenceAmount)}
                  </span>
                )}
              </TD>
            )}
            <TD className="text-right text-xs text-[var(--color-text-muted)]">{timeAgo(r.closedAt ?? r.openedAt)}</TD>
            {onRegisterDifference && (
              <TD className="text-right">
                {r.status === "AUTO_CLOSED_PENDING_REVIEW" ? (
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" variant="secondary" loading={reviewingId === r.id} disabled={Boolean(reviewingId)}
                      icon={<Receipt className="h-3.5 w-3.5" />} onClick={() => onRegisterDifference?.(r)}>
                      Contar
                    </Button>
                  </div>
                ) : (
                  <span className="text-[var(--color-text-soft)]">-</span>
                )}
              </TD>
            )}
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

/* ── Modal helpers ── */

function InfoTile({ label, value, icon }: { label: string; value: string; icon?: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-1 text-[0.625rem] uppercase tracking-wide text-[var(--color-text-muted)]">
        {icon}{label}
      </div>
      <div className="text-sm text-[var(--color-text)] truncate" title={value}>{value}</div>
    </div>
  );
}

function ModalSectionTitle({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <h4 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--color-text-secondary)] mb-2">
      {icon}{children}
    </h4>
  );
}

function TotalRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center justify-between text-[var(--color-text-secondary)]">
      <span>{label}</span>
      <span className="font-mono">{money(value)}</span>
    </div>
  );
}

/* ── Print ── */

function printOrderDetail(d: OrderDetail) {
  const esc = (s: unknown) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
  const rows = d.lines.map((l) =>
    `<tr><td>${esc(l.productName)}</td><td>${esc(l.sku ?? "—")}</td><td style="text-align:right">${esc(l.quantity)} ${esc(l.unit ?? "")}</td><td style="text-align:right">${money(l.unitPrice)}</td><td style="text-align:right">${money(l.lineSubtotal)}</td></tr>`
  ).join("");
  const pays = d.payments.map((p) =>
    `<li>${esc(paymentMethodLabel(p.method))} — ${p.currencyCode === "USD" ? "US$" : "C$"}${p.amount.toFixed(2)}${p.status === "VOIDED" ? " (ANULADO)" : ""}${p.referenceNumber ? ` · Ref. ${esc(p.referenceNumber)}` : ""}</li>`
  ).join("");
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Factura ${esc(d.orderNumber)}</title>
<style>body{font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;padding:24px;font-size:13px}h1{font-size:18px;margin:0 0 4px}h2{font-size:13px;margin:18px 0 6px;text-transform:uppercase;color:#555;border-bottom:1px solid #ddd;padding-bottom:3px}table{width:100%;border-collapse:collapse;margin-top:6px}th,td{border:1px solid #ddd;padding:6px 8px;text-align:left}th{background:#f3f4f6}.muted{color:#666}.right{text-align:right}.totals{margin-top:8px;float:right;width:260px}.totals div{display:flex;justify-content:space-between;padding:2px 0}.grand{font-weight:bold;border-top:1px solid #333;margin-top:4px;padding-top:4px}ul{margin:4px 0;padding-left:18px}</style></head><body>
  <h1>Factura / Orden ${esc(d.orderNumber)}</h1>
  <div class="muted">Estado: ${esc(d.status)} · ${esc(localDateTime(d.createdAt))} · Sucursal ${esc(d.branch.code)} - ${esc(d.branch.name)}</div>
  <div class="muted">Vendedor: ${esc(d.createdBy?.name ?? "—")}</div>
  <h2>Cliente</h2><div>${esc(d.customer?.name ?? "Consumidor final")}${d.customer?.taxId ? ` · RUC ${esc(d.customer.taxId)}` : ""}${d.customer?.phone ? ` · Tel. ${esc(d.customer.phone)}` : ""}</div>
  <h2>Productos</h2><table><thead><tr><th>Producto</th><th>SKU</th><th class="right">Cant.</th><th class="right">Precio</th><th class="right">Subtotal</th></tr></thead><tbody>${rows}</tbody></table>
  <div class="totals"><div><span>Subtotal</span><span>${money(d.totals.subtotal)}</span></div>${d.totals.discountTotal > 0 ? `<div><span>Descuento</span><span>-${money(d.totals.discountTotal)}</span></div>` : ""}${d.totals.taxTotal > 0 ? `<div><span>Impuestos</span><span>${money(d.totals.taxTotal)}</span></div>` : ""}${d.totals.transportAmount > 0 ? `<div><span>Transporte</span><span>${money(d.totals.transportAmount)}</span></div>` : ""}${(d.totals.cardPriceAmount ?? 0) > 0 ? `<div><span>Con tarjeta (sin desc. contado 6%)</span><span>${money(d.totals.cardPriceAmount ?? 0)}</span></div>` : ""}<div class="grand"><span>Total</span><span>${money(d.totals.grandTotal)}</span></div></div>
  <div style="clear:both"></div><h2>Pagos</h2><ul>${pays || "<li>Sin pagos</li>"}</ul>${d.notes ? `<h2>Notas</h2><pre style="white-space:pre-wrap;font-family:inherit">${esc(d.notes)}</pre>` : ""}
</body></html>`;
  const w = window.open("", "_blank", "width=820,height=900");
  if (!w) { toast.error("No se pudo abrir la ventana de impresión (¿bloqueador de pop-ups?)."); return; }
  w.document.open(); w.document.write(html); w.document.close();
  w.focus(); setTimeout(() => w.print(), 300);
}

/* ── Invoices management ── */

type InvoiceBranchOption = { branchId: string; branchCode: string; branchName: string };
type DocTypeFilter = "ALL" | "INVOICES" | "SALES";

function InvoicesManagementCard({
  onChanged, refreshKey, branches,
}: { onChanged: () => void; refreshKey?: string; branches: InvoiceBranchOption[] }) {
  const [orders, setOrders] = useState<ManagedOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [totalOnServer, setTotalOnServer] = useState(0);
  const [date, setDate] = useState<string>(() => localToday());
  const [branchId, setBranchId] = useState<string>("");
  const [docType, setDocType] = useState<DocTypeFilter>("ALL");
  const [showCancelled, setShowCancelled] = useState(false);
  const [target, setTarget] = useState<ManagedOrder | null>(null);
  const [reason, setReason] = useState("");
  // Declaración del operador sobre el efectivo (obligatoria en el backend si
  // el pago tiene tenders CASH y la caja sigue abierta): "Sí" registra la
  // salida física (REFUND_OUT); "No" solo anula el pago.
  const [cashRefundHandling, setCashRefundHandling] = useState<"REFUNDED_FROM_DRAWER" | "NO_CASH_MOVEMENT">("REFUNDED_FROM_DRAWER");
  const [submitting, setSubmitting] = useState(false);
  const mounted = useRef(true);
  const requestId = useRef(0);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const loadOrders = useCallback(async (targetPage: number, append: boolean) => {
    const currentRequest = ++requestId.current;
    if (append) setLoadingMore(true); else setLoading(true);
    try {
      const query = new URLSearchParams({ date, page: String(targetPage) });
      if (branchId) query.set("branchId", branchId);
      const res = await apiFetch(`/api/master/sales-orders?${query.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const data = unwrapApiData(json) as { orders: ManagedOrder[]; hasMore?: boolean; total?: number };
      if (mounted.current && currentRequest === requestId.current) {
        setOrders((prev) => (append ? [...prev, ...(data.orders ?? [])] : (data.orders ?? [])));
        setHasMore(Boolean(data.hasMore));
        setTotalOnServer(data.total ?? 0);
        setPage(targetPage);
        setError(null);
      }
    } catch (e) {
      if (mounted.current && currentRequest === requestId.current)
        setError(e instanceof Error ? e.message : "Error al cargar facturas");
    } finally {
      if (mounted.current && currentRequest === requestId.current) { setLoading(false); setLoadingMore(false); }
    }
  }, [date, branchId]);

  useEffect(() => {
    mounted.current = true;
    loadOrders(1, false);
    return () => { mounted.current = false; };
  }, [loadOrders, refreshKey]);

  const loadMore = () => { if (!loadingMore && hasMore) loadOrders(page + 1, true); };

  const openCancelModal = (order: ManagedOrder) => { setTarget(order); setReason(""); setCashRefundHandling("REFUNDED_FROM_DRAWER"); };
  const closeModal = () => { if (submitting) return; setTarget(null); setReason(""); };

  const confirmCancel = async () => {
    if (!target) return;
    const trimmed = reason.trim();
    if (trimmed.length < 3) { toast.error("Debe indicar un motivo de anulación (mínimo 3 caracteres)."); return; }
    setSubmitting(true);
    try {
      const res = await apiFetch(`/api/master/sales-orders/${target.id}/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: trimmed, cashRefundHandling }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.message ?? json?.message ?? `Error al anular (HTTP ${res.status})`);
      const result = json?.data ?? {};
      toast.success(
        `Factura ${target.orderNumber} anulada.` +
        (result.inventoryReversalsCount ? ` Inventario revertido: ${result.inventoryReversalsCount} producto(s).` : "") +
        (result.voidedPaymentsCount ? ` Pagos anulados: ${result.voidedPaymentsCount}.` : "")
      );
      setTarget(null); setReason(""); await loadOrders(1, false); onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo anular la factura");
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  };

  const openDetail = useCallback(async (orderId: string) => {
    setDetailId(orderId); setDetail(null); setDetailError(null); setDetailLoading(true);
    try {
      const res = await apiFetch(`/api/master/sales-orders/${orderId}`);
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error?.message ?? json?.message ?? `No se pudo cargar el detalle (HTTP ${res.status})`);
      const data = unwrapApiData(json) as { order: OrderDetail };
      if (mounted.current) setDetail(data.order);
    } catch (e) {
      if (mounted.current) setDetailError(e instanceof Error ? e.message : "Error al cargar el detalle");
    } finally {
      if (mounted.current) setDetailLoading(false);
    }
  }, []);

  const closeDetail = () => { setDetailId(null); setDetail(null); setDetailError(null); };

  const cancelFromDetail = () => {
    if (!detail) return;
    const managed: ManagedOrder = {
      id: detail.id, orderNumber: detail.orderNumber, deliveryOrderNumber: null,
      deliveryOrderIssuedAt: null, documentMode: detail.documentMode,
      requiresManualInvoice: detail.requiresManualInvoice,
      manualInvoiceSeries: detail.manualInvoice?.series ?? null,
      manualInvoiceNumber: detail.manualInvoice?.number ?? null,
      manualInvoiceStatus: detail.manualInvoice?.status ?? null,
      manualInvoiceRegisteredAt: detail.manualInvoice?.registeredAt ?? null,
      manualInvoiceCustomerName: detail.manualInvoice?.customerName ?? null,
      manualInvoiceCustomerRuc: detail.manualInvoice?.customerRuc ?? null,
      latestPaymentAt: detail.payments[0]?.paidAt ?? null,
      paymentStatus: detail.payments[0]?.status ?? null,
      paymentMethod: detail.payments[0]?.method ?? null,
      commercialDate: detail.payments[0]?.paidAt ?? detail.manualInvoice?.registeredAt ?? detail.updatedAt ?? detail.createdAt,
      status: detail.status, grandTotal: detail.totals.grandTotal, createdAt: detail.createdAt,
      branch: detail.branch, customerName: detail.customer?.name ?? null,
      createdByName: detail.createdBy?.name ?? null, linesCount: detail.lines.length,
      cancellable: detail.cancellable,
    };
    closeDetail(); setTarget(managed); setReason("");
  };

  const docFilteredOrders = orders.filter((o) => {
    if (docType === "INVOICES") return o.requiresManualInvoice;
    if (docType === "SALES") return !o.requiresManualInvoice;
    return true;
  });
  const visibleOrders = showCancelled ? docFilteredOrders : docFilteredOrders.filter((o) => o.status !== "CANCELLED");
  const activeOrders = docFilteredOrders.filter((o) => o.status !== "CANCELLED");
  const cancelledCount = docFilteredOrders.length - activeOrders.length;
  const totalActive = activeOrders.reduce((acc, o) => acc + o.grandTotal, 0);

  return (
    <div
      className="rounded-lg border border-[var(--color-border-strong)] overflow-hidden bg-[var(--color-surface)]"
      style={{ boxShadow: "var(--shadow-card)" }}
    >
      <PanelHeader
        icon={FileText}
        title="Gestión de Facturas"
        subtitle={
          <>
            {activeOrders.length} activas
            {branchId ? ` · ${branches.find((b) => b.branchId === branchId)?.branchCode ?? ""}` : ""}
            {" "}· total {money(totalActive)}
          </>
        }
      >
        <select
          value={branchId}
          onChange={(e) => setBranchId(e.target.value)}
          className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1 text-xs text-[var(--color-text)]"
          style={{ borderRadius: 4 }}
        >
          <option value="">Todas las sucursales</option>
          {branches.map((b) => (
            <option key={b.branchId} value={b.branchId}>{b.branchCode} — {b.branchName}</option>
          ))}
        </select>
        <SegmentedTabs
          options={[
            { key: "ALL" as DocTypeFilter, label: "Todas" },
            { key: "INVOICES" as DocTypeFilter, label: "Facturas" },
            { key: "SALES" as DocTypeFilter, label: "Ventas" },
          ]}
          value={docType}
          onChange={setDocType}
        />
        <input
          type="date" value={date} max={localToday()}
          onChange={(e) => setDate(e.target.value)}
          className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1 text-xs text-[var(--color-text)]"
          style={{ borderRadius: 4 }}
        />
        <button
          onClick={() => setShowCancelled((v) => !v)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border transition-colors"
          style={{
            borderRadius: 4,
            borderColor: showCancelled ? "var(--color-border-mid)" : "var(--color-border)",
            background: showCancelled ? "var(--color-surface)" : "transparent",
            color: "var(--color-text-secondary)",
          }}
        >
          {showCancelled ? "Ocultar anuladas" : `Mostrar anuladas (${cancelledCount})`}
        </button>
        <button
          onClick={() => loadOrders(1, false)}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border border-[var(--color-border)] hover:bg-[var(--color-surface)] transition-colors text-[var(--color-text-secondary)]"
          style={{ borderRadius: 4 }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Actualizar
        </button>
      </PanelHeader>

      {error ? (
        <div className="px-5 py-8 text-center text-sm text-[var(--color-danger-600)]">{error}</div>
      ) : loading ? (
        <div className="px-5 py-8 text-center font-mono text-xs text-[var(--color-text-muted)] animate-pulse">Cargando facturas…</div>
      ) : visibleOrders.length === 0 ? (
        <div className="py-8 text-center font-mono text-xs text-[var(--color-text-muted)]">
          {orders.length === 0
            ? "Sin facturas para la fecha seleccionada."
            : "Sin resultados con los filtros seleccionados."}
        </div>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>Factura / Orden</TH>
              <TH>Sucursal</TH>
              <TH>Cliente / Vendedor</TH>
              <TH>Estado</TH>
              <TH>Documento</TH>
              <TH>Pago</TH>
              <TH className="text-right">Total</TH>
              <TH className="text-right">Fecha</TH>
              <TH className="text-right">Acciones</TH>
            </TR>
          </THead>
          <TBody>
            {visibleOrders.map((o) => (
              <TR key={o.id}>
                <TD>
                  <div className="flex flex-col">
                    <span className="font-medium text-[var(--color-text)]">{o.orderNumber}</span>
                    <span className="text-xs text-[var(--color-text-muted)]">{o.linesCount} línea(s)</span>
                  </div>
                </TD>
                <TD className="text-xs font-mono text-[var(--color-text-secondary)]">{o.branch.code}</TD>
                <TD>
                  <div className="flex flex-col">
                    <span className="text-sm text-[var(--color-text-secondary)]">{o.customerName ?? "—"}</span>
                    <span className="text-xs text-[var(--color-text-muted)]">{o.createdByName ?? "—"}</span>
                  </div>
                </TD>
                <TD>{orderStatusBadge(o.status)}</TD>
                <TD className="text-xs text-[var(--color-text-secondary)]">{o.manualInvoiceStatus ?? o.documentMode}</TD>
                <TD className="text-xs text-[var(--color-text-secondary)]">{o.paymentMethod ?? o.paymentStatus ?? "—"}</TD>
                <TD className="text-right font-mono text-xs font-semibold text-[var(--color-text)]">{money(o.grandTotal)}</TD>
                <TD className="text-right text-xs text-[var(--color-text-muted)]">{localDateTime(o.commercialDate)}</TD>
                <TD className="text-right">
                  <div className="inline-flex items-center justify-end gap-2">
                    <Button variant="secondary" size="sm" icon={<Eye className="h-3.5 w-3.5" />} onClick={() => openDetail(o.id)}>
                      Ver
                    </Button>
                    {o.cancellable && (
                      <Button variant="danger" size="sm" icon={<Ban className="h-3.5 w-3.5" />} onClick={() => openCancelModal(o)}>
                        Anular
                      </Button>
                    )}
                  </div>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}

      {!error && !loading && hasMore ? (
        <div className="flex items-center justify-center border-t border-[var(--color-border)] py-3">
          <button
            onClick={loadMore}
            disabled={loadingMore}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-alt)] disabled:opacity-60"
            style={{ borderRadius: 4 }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingMore ? "animate-spin" : ""}`} />
            {loadingMore ? "Cargando…" : `Cargar más (${orders.length} de ${totalOnServer})`}
          </button>
        </div>
      ) : null}

      {/* Detail modal */}
      {detailId && (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 sm:p-6"
          role="dialog" aria-modal="true" onClick={closeDetail}>
          <div className="my-4 w-full max-w-4xl rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)]"
            style={{ boxShadow: "0 4px 24px rgba(46,45,42,0.18)" }}
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-[var(--color-border)] sticky top-0 bg-[var(--color-surface)] rounded-t-lg z-10">
              <div className="flex items-center gap-2.5 min-w-0">
                <Receipt className="h-5 w-5 text-[var(--color-text-muted)] flex-shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="text-sm font-semibold text-[var(--color-text)] truncate">
                      {detail ? detail.orderNumber : "Detalle de factura"}
                    </h3>
                    {detail && orderStatusBadge(detail.status)}
                  </div>
                  {detail && <p className="text-[0.6875rem] text-[var(--color-text-muted)]">{localDateTime(detail.createdAt)}</p>}
                </div>
              </div>
              <button onClick={closeDetail} className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] flex-shrink-0" aria-label="Cerrar">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="px-5 py-4 max-h-[70vh] overflow-y-auto space-y-5">
              {detailLoading ? (
                <div className="py-12 text-center font-mono text-xs text-[var(--color-text-muted)] animate-pulse">Cargando detalle…</div>
              ) : detailError ? (
                <div className="py-12 text-center">
                  <AlertTriangle className="h-6 w-6 text-[var(--color-danger-500)] mx-auto mb-2" />
                  <p className="text-sm text-[var(--color-danger-600)]">{detailError}</p>
                  <Button variant="secondary" size="sm" className="mt-3" onClick={() => openDetail(detailId)}>Reintentar</Button>
                </div>
              ) : detail ? (
                <>
                  <section className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <InfoTile label="Sucursal" value={`${detail.branch.code} · ${detail.branch.name}`} />
                    <InfoTile label="Vendedor" value={detail.createdBy?.name ?? "—"} icon={<UserIcon className="h-3.5 w-3.5" />} />
                    <InfoTile label="Fecha y hora" value={localDateTime(detail.createdAt)} />
                    <InfoTile label="Líneas" value={`${detail.lines.length} producto(s)`} />
                  </section>
                  <section>
                    <ModalSectionTitle icon={<UserIcon className="h-3.5 w-3.5" />}>Cliente</ModalSectionTitle>
                    {detail.customer ? (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                        <InfoTile label="Nombre" value={detail.customer.name} />
                        <InfoTile label="RUC" value={detail.customer.taxId ?? "—"} />
                        <InfoTile label="Teléfono" value={detail.customer.phone ?? "—"} />
                        <InfoTile label="Correo" value={detail.customer.email ?? "—"} />
                        {detail.customer.address && (
                          <div className="col-span-2 sm:col-span-4"><InfoTile label="Dirección" value={detail.customer.address} /></div>
                        )}
                      </div>
                    ) : (
                      <p className="text-sm text-[var(--color-text-muted)]">Venta sin cliente asignado (consumidor final).</p>
                    )}
                  </section>
                  <section>
                    <ModalSectionTitle icon={<Package className="h-3.5 w-3.5" />}>Productos</ModalSectionTitle>
                    <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="bg-[var(--color-surface-alt)] text-[var(--color-text-secondary)] text-xs">
                            <th className="text-left font-medium px-3 py-2">Producto</th>
                            <th className="text-left font-medium px-3 py-2">SKU</th>
                            <th className="text-right font-medium px-3 py-2">Cant.</th>
                            <th className="text-right font-medium px-3 py-2">Precio</th>
                            <th className="text-right font-medium px-3 py-2">Desc.</th>
                            <th className="text-right font-medium px-3 py-2">Subtotal</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.lines.map((l) => (
                            <tr key={l.id} className="border-t border-[var(--color-border)]">
                              <td className="px-3 py-2 text-[var(--color-text)]">{l.productName}</td>
                              <td className="px-3 py-2 text-xs text-[var(--color-text-muted)] font-mono">{l.sku ?? "—"}</td>
                              <td className="px-3 py-2 text-right font-mono">{l.quantity}{l.unit ? <span className="text-[var(--color-text-muted)]"> {l.unit}</span> : null}</td>
                              <td className="px-3 py-2 text-right font-mono">{money(l.unitPrice)}</td>
                              <td className="px-3 py-2 text-right font-mono text-[var(--color-text-muted)]">{l.discountAmount > 0 ? `-${money(l.discountAmount)}` : "—"}</td>
                              <td className="px-3 py-2 text-right font-mono font-semibold text-[var(--color-text)]">{money(l.lineSubtotal)}</td>
                            </tr>
                          ))}
                          {detail.lines.length === 0 && (
                            <tr><td colSpan={6} className="px-3 py-6 text-center text-sm text-[var(--color-text-muted)]">Sin productos registrados.</td></tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                    <div className="mt-3 flex justify-end">
                      <div className="w-full sm:w-72 space-y-1 text-sm">
                        <TotalRow label="Subtotal" value={detail.totals.subtotal} />
                        {detail.totals.discountTotal > 0 && <TotalRow label="Descuento" value={-detail.totals.discountTotal} />}
                        {detail.totals.taxTotal > 0 && <TotalRow label="Impuestos" value={detail.totals.taxTotal} />}
                        {detail.totals.transportAmount > 0 && <TotalRow label="Transporte" value={detail.totals.transportAmount} />}
                        {(detail.totals.cardPriceAmount ?? 0) > 0 && <TotalRow label="Con tarjeta (sin desc. contado 6%)" value={detail.totals.cardPriceAmount ?? 0} />}
                        <div className="flex items-center justify-between border-t border-[var(--color-border)] pt-1.5 mt-1.5">
                          <span className="font-semibold text-[var(--color-text)]">Total</span>
                          <span className="font-mono font-bold text-base text-[var(--color-text)]">{money(detail.totals.grandTotal)}</span>
                        </div>
                      </div>
                    </div>
                  </section>
                  <section>
                    <ModalSectionTitle icon={<CreditCard className="h-3.5 w-3.5" />}>Pagos</ModalSectionTitle>
                    {detail.payments.length === 0 ? (
                      <p className="text-sm text-[var(--color-text-muted)]">Sin pagos registrados.</p>
                    ) : (
                      <div className="space-y-2">
                        {detail.payments.map((p) => (
                          <div key={p.id} className="rounded-lg border border-[var(--color-border)] px-3 py-2.5 flex items-center justify-between gap-3 flex-wrap">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-medium text-sm text-[var(--color-text)]">{paymentMethodLabel(p.method)}</span>
                              {p.status === "VOIDED" ? <Badge variant="danger">Anulado</Badge> : <Badge variant="success">Registrado</Badge>}
                              {p.referenceNumber && <span className="text-xs text-[var(--color-text-muted)]">Ref.: {p.referenceNumber}</span>}
                            </div>
                            <div className="flex items-center gap-3">
                              <span className="text-xs text-[var(--color-text-muted)]">{localDateTime(p.paidAt)}</span>
                              {p.receivedByName && <span className="text-xs text-[var(--color-text-muted)]">por {p.receivedByName}</span>}
                              <span className="font-mono font-semibold text-sm text-[var(--color-text)]">
                                {p.currencyCode === "USD" ? "US$" : "C$"}{p.amount.toFixed(2)}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                  {detail.manualInvoice && (
                    <section>
                      <ModalSectionTitle icon={<FileText className="h-3.5 w-3.5" />}>Factura manual</ModalSectionTitle>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                        <InfoTile label="Serie / Número" value={`${detail.manualInvoice.series ?? "—"} ${detail.manualInvoice.number ?? ""}`.trim()} />
                        <InfoTile label="Estado" value={detail.manualInvoice.status} />
                        <InfoTile label="Cliente" value={detail.manualInvoice.customerName ?? "—"} />
                        <InfoTile label="RUC" value={detail.manualInvoice.customerRuc ?? "—"} />
                      </div>
                    </section>
                  )}
                  {detail.notes && (
                    <section>
                      <ModalSectionTitle icon={<FileText className="h-3.5 w-3.5" />}>Notas</ModalSectionTitle>
                      <pre className="whitespace-pre-wrap text-sm text-[var(--color-text-secondary)] bg-[var(--color-surface-alt)] rounded-lg px-3 py-2 border border-[var(--color-border)]">
                        {detail.notes}
                      </pre>
                    </section>
                  )}
                  <section>
                    <ModalSectionTitle icon={<History className="h-3.5 w-3.5" />}>Historial y auditoría</ModalSectionTitle>
                    {detail.auditTrail.length === 0 ? (
                      <p className="text-sm text-[var(--color-text-muted)]">Sin eventos de auditoría registrados.</p>
                    ) : (
                      <ul className="space-y-2">
                        {detail.auditTrail.map((a) => {
                          const meta = (a.metadata ?? {}) as Record<string, unknown>;
                          const reasonTxt = typeof meta.reason === "string" ? meta.reason : null;
                          return (
                            <li key={a.id} className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-sm flex items-start gap-2">
                              <span className="mt-1 h-1.5 w-1.5 rounded-full bg-[var(--color-text-muted)] flex-shrink-0" />
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-medium text-[var(--color-text)]">{auditActionLabel(a.action)}</span>
                                  <span className="text-xs text-[var(--color-text-muted)]">{localDateTime(a.occurredAt)}</span>
                                  {a.actorName && <span className="text-xs text-[var(--color-text-muted)]">· {a.actorName}</span>}
                                </div>
                                {reasonTxt && <p className="text-xs text-[var(--color-text-secondary)] mt-0.5">Motivo: {reasonTxt}</p>}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                </>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2 px-5 py-4 border-t border-[var(--color-border)] flex-wrap">
              <div>
                {detail && (
                  <Button variant="ghost" size="sm" icon={<Printer className="h-3.5 w-3.5" />} onClick={() => printOrderDetail(detail)}>
                    Imprimir
                  </Button>
                )}
              </div>
              <div className="flex items-center gap-2">
                {detail?.cancellable && (
                  <Button variant="danger" size="sm" icon={<Ban className="h-3.5 w-3.5" />} onClick={cancelFromDetail}>
                    Anular factura
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={closeDetail}>Cerrar</Button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Cancel confirm modal */}
      {target && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog" aria-modal="true" onClick={closeModal}>
          <div className="w-full max-w-md rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)]"
            style={{ boxShadow: "0 4px 24px rgba(46,45,42,0.18)" }}
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--color-border)]">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="h-5 w-5 text-[var(--color-danger-500)] flex-shrink-0" />
                <h3 className="text-sm font-semibold text-[var(--color-text)]">Anular factura</h3>
              </div>
              <button onClick={closeModal} className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]" aria-label="Cerrar">
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="px-5 py-4 space-y-3">
              <p className="text-sm text-[var(--color-text-secondary)]">
                ¿Está seguro que desea anular la factura{" "}
                <span className="font-semibold text-[var(--color-text)]">{target.orderNumber}</span>{" "}
                por <span className="font-semibold text-[var(--color-text)]">{money(target.grandTotal)}</span>?
              </p>
              <div className="rounded-lg bg-[var(--color-warning-50)] border border-[var(--color-warning-200)] px-3 py-2 text-xs text-[var(--color-warning-700)] flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                <span>Esta acción revertirá el inventario, anulará los pagos y actualizará los totales del día. No se puede deshacer.</span>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--color-text-secondary)] mb-1">
                  Motivo de la anulación <span className="text-[var(--color-danger-600)]">*</span>
                </label>
                <Input value={reason} onChange={(e) => setReason(e.target.value)}
                  placeholder="Ej.: Error en el cobro, devolución del cliente…"
                  autoFocus disabled={submitting} />
              </div>
              <fieldset className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-alt)] px-3 py-2">
                <legend className="px-1 text-xs font-medium text-[var(--color-text-secondary)]">
                  ¿Se devolvió el efectivo de la gaveta?
                </legend>
                <label className="flex cursor-pointer items-start gap-2 py-0.5 text-xs text-[var(--color-text-secondary)]">
                  <input type="radio" name="cc-cash-refund" className="mt-0.5" disabled={submitting}
                    checked={cashRefundHandling === "REFUNDED_FROM_DRAWER"}
                    onChange={() => setCashRefundHandling("REFUNDED_FROM_DRAWER")} />
                  <span><strong>Sí</strong> — se entregó el efectivo al cliente (se registra la salida de caja)</span>
                </label>
                <label className="flex cursor-pointer items-start gap-2 py-0.5 text-xs text-[var(--color-text-secondary)]">
                  <input type="radio" name="cc-cash-refund" className="mt-0.5" disabled={submitting}
                    checked={cashRefundHandling === "NO_CASH_MOVEMENT"}
                    onChange={() => setCashRefundHandling("NO_CASH_MOVEMENT")} />
                  <span><strong>No</strong> — el dinero nunca entró a la gaveta / error antes de cobrar</span>
                </label>
                <p className="mt-1 text-[0.6875rem] text-[var(--color-text-soft)]">Solo aplica si el pago incluyó efectivo y la caja sigue abierta.</p>
              </fieldset>
            </div>
            <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-[var(--color-border)]">
              <Button variant="secondary" size="sm" onClick={closeModal} disabled={submitting}>Cancelar</Button>
              <Button variant="danger" size="sm" loading={submitting} icon={<Ban className="h-3.5 w-3.5" />} onClick={confirmCancel}>
                Confirmar anulación
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ── Branch card (fila horizontal, jerarquía real: Ventas hoy es la métrica
 * hero, el resto es soporte compacto; Caja del día es un detalle plegable
 * sin borde propio en vez de una tarjeta anidada) ── */

function BranchCard({ branch: b, pct }: { branch: BranchBlock; pct: number }) {
  const [cajaOpen, setCajaOpen] = useState(b.activeCashSessionIds.length > 0);
  const dayOpen = b.operationalDay?.lifecycle === "ACTIVE";
  const hasDiff = b.operationalDay?.cashDifferenceTotal !== null && b.operationalDay?.cashDifferenceTotal !== undefined;

  return (
    <div
      className="min-w-0 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-3.5"
      style={{ boxShadow: "var(--shadow-card)" }}
    >
      {/* Header row */}
      <div className="flex items-center justify-between mb-2.5">
        <span
          className="text-[10px] font-bold tracking-[0.12em] px-1.5 py-0.5 border"
          style={{
            fontFamily: "'DM Mono', monospace",
            borderRadius: 3,
            color: "var(--color-text)",
            background: "var(--color-surface)",
            borderColor: "var(--color-border-mid)",
          }}
        >
          {b.branchCode}
        </span>
        {b.pendingReviewSessions > 0 ? (
          <Badge
            variant="danger"
            title="Cajas auto-cerradas por horario que esperan que Master revise/confirme el efectivo."
          >
            {b.pendingReviewSessions} por revisar
          </Badge>
        ) : b.reconcilingSessions > 0 ? (
          <Badge
            variant="warning"
            title="Cierre a medias: el cajero presionó “Solicitar cierre” y está contando el efectivo, pero falta confirmar el monto final. Bloquea el cierre del día hasta completarlo."
          >
            {b.reconcilingSessions} en conciliación
          </Badge>
        ) : dayOpen ? (
          <Badge variant="success">Activa</Badge>
        ) : (
          <Badge variant="neutral">Inactiva</Badge>
        )}
      </div>

      <div className="text-[15px] font-bold text-[var(--color-text)] mb-0.5">{b.branchName}</div>
      <div className="text-[11px] text-[var(--color-text-muted)] mb-3">
        {b.boxesTotal} {b.boxesTotal === 1 ? "caja" : "cajas"} ·{" "}
        {b.operationalDay
          ? `Día ${DAY_LIFECYCLE_LABELS[b.operationalDay.lifecycle] ?? b.operationalDay.lifecycle}`
          : "Sin día operativo"}
      </div>

      {/* Hero metric — Ventas hoy */}
      <div className="mb-2">
        <p className="text-[10px] font-semibold text-[var(--color-text-muted)]">Ventas hoy</p>
        <p
          className="text-[22px] font-bold leading-tight text-[var(--color-text)]"
          style={{ fontFamily: "'DM Mono', monospace", letterSpacing: "-0.01em" }}
        >
          {money(b.salesToday)}
        </p>
      </div>

      {/* Progress bar */}
      <div className="h-[3px] rounded-sm overflow-hidden mb-2.5" style={{ background: "var(--color-border)" }}>
        <div
          className="h-full transition-all duration-500"
          style={{
            width: `${pct}%`,
            background: b.salesToday > 0 ? "linear-gradient(90deg, color-mix(in srgb, var(--color-master-600) 65%, transparent), var(--color-master-500))" : "transparent",
            borderRadius: 2,
          }}
        />
      </div>

      {/* Support rows — soporte compacto, menos peso que el hero */}
      <div className="space-y-1.5 mb-1">
        {([
          ["Cajas abiertas", `${b.openSessions} / ${b.boxesTotal}`],
          ["Efectivo esperado", money(b.expectedCashOnHand)],
          ["Utilidad est.", b.estimatedGrossProfit === null ? "N/D" : money(b.estimatedGrossProfit)],
        ] as [string, string][]).map(([label, value]) => (
          <div key={label} className="flex items-center justify-between">
            <span className="text-[11px] text-[var(--color-text-soft)]">{label}</span>
            <span
              className="text-[11.5px] font-semibold text-[var(--color-text-secondary)]"
              style={{ fontFamily: "'DM Mono', monospace" }}
            >
              {value}
            </span>
          </div>
        ))}
        {hasDiff && (
          <div className="flex items-center justify-between pt-1.5 mt-1 border-t border-[var(--color-border)]">
            <span className="text-[11px] font-medium text-[var(--color-text-muted)]">Diferencia de caja</span>
            <span
              className="text-[12px] font-semibold"
              style={{
                fontFamily: "'DM Mono', monospace",
                color: Math.abs(b.operationalDay!.cashDifferenceTotal!) < 0.01 ? "var(--color-success-700)" : "var(--color-danger-600)",
              }}
            >
              {money(b.operationalDay!.cashDifferenceTotal!)}
            </span>
          </div>
        )}
      </div>

      {b.runningOut && <RunningOutList data={b.runningOut} branchName={b.branchName} />}

      {/* Caja del día — detalle plegable, sin borde propio (de-anidado) */}
      <button
        type="button"
        onClick={() => setCajaOpen((v) => !v)}
        className="w-full flex items-center justify-between border-t border-[var(--color-border)] pt-2 mt-1.5 text-[11px] font-semibold text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text-secondary)]"
        aria-expanded={cajaOpen}
      >
        <span>Caja del día · {b.activeCashSessionIds.length} activa(s)</span>
        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${cajaOpen ? "rotate-180" : ""}`} />
      </button>
      {cajaOpen && (
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 mt-2">
          {([
            ["Apertura", money(b.openingCashTotal)],
            ["Efectivo", money(b.cashTenderNetTotal)],
            ["Movimientos", money(b.cashMovementsNet)],
            ["Egresos", b.cashOutflowsTotal > 0 ? `- ${money(b.cashOutflowsTotal)}` : money(0)],
            ["Tarjeta", money(b.cardTenderTotal)],
            ["Transferencia", money(b.transferTenderTotal)],
          ] as [string, string][]).map(([label, value]) => (
            <div key={label} className="flex items-center justify-between gap-1">
              <span className="text-[10px] text-[var(--color-text-soft)] truncate">{label}</span>
              <span className="text-[10px] text-[var(--color-text-secondary)] flex-shrink-0 font-mono">{value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Page ── */

type ClosureTab = "pending" | "completedToday" | "history";

export default function MasterCommandCenterPage() {
  // Perfil Consulta: solo ver. Se ocultan decisiones, acciones y administración.
  const { session } = useSession();
  const readOnly = Boolean(session && isViewerRole(session.roleCode, session.globalRoles));
  const [data, setData] = useState<CommandCenter | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<ClosureTab>("pending");
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [differenceTarget, setDifferenceTarget] = useState<CashClosure | null>(null);
  const [differenceAmount, setDifferenceAmount] = useState("");
  const [differenceUsd, setDifferenceUsd] = useState("");
  const [differenceNote, setDifferenceNote] = useState("");
  const mounted = useRef(true);

  const load = useCallback(async (isRefresh: boolean) => {
    if (isRefresh) setRefreshing(true);
    try {
      const res = await apiFetch("/api/master/command-center");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (mounted.current) { setData(unwrapApiData(json) as CommandCenter); setError(null); }
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : "Error al cargar");
    } finally {
      if (mounted.current) { setLoading(false); setRefreshing(false); }
    }
  }, []);

  const pollLoad = useCallback(async () => { await load(true); }, [load]);

  useEffect(() => {
    mounted.current = true;
    void load(false);
    return () => { mounted.current = false; };
  }, [load]);

  useOperationalPolling({ task: pollLoad, intervalMs: 30_000, immediate: false, deps: [pollLoad] });

  const reviewAutoClose = useCallback(async (cashSessionId: string, payload: Record<string, unknown>) => {
    setReviewingId(cashSessionId);
    try {
      const res = await apiFetch(`/api/master/cash-sessions/${cashSessionId}/review-auto-close`, {
        method: "POST", body: JSON.stringify(payload),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await load(true);
      toast.success("Cierre automatico revisado");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "No se pudo revisar el cierre");
    } finally {
      setReviewingId(null);
    }
  }, [load]);

  // Sin "OK" ni monto ya puesto: lo esperado copiado como contado hacía salir cuadrada una caja que nadie contó.
  const openDifferenceModal = useCallback((row: CashClosure) => {
    setDifferenceTarget(row);
    setDifferenceAmount("");
    setDifferenceUsd("");
    setDifferenceNote("");
  }, []);

  const submitDifference = useCallback(async () => {
    if (!differenceTarget) return;
    const countedCashAmount = Number(differenceAmount);
    if (differenceAmount.trim() === "" || !Number.isFinite(countedCashAmount) || countedCashAmount < 0) { toast.error("Escribe cuánto dinero se contó"); return; }
    if (differenceNote.trim().length < 5) { toast.error("Escribe una nota de quién contó y cuándo"); return; }
    const hasUsd = (differenceTarget.expectedUsdAmount ?? 0) > 0;
    const countedUsdAmount = hasUsd ? Number(differenceUsd) : null;
    if (hasUsd && (differenceUsd.trim() === "" || !Number.isFinite(countedUsdAmount) || (countedUsdAmount as number) < 0)) { toast.error("Escribe cuántos dólares se contaron"); return; }
    await reviewAutoClose(differenceTarget.id, { countedCashAmount, note: differenceNote.trim(), ...(hasUsd ? { countedUsdAmount } : {}) });
    setDifferenceTarget(null); setDifferenceAmount(""); setDifferenceUsd(""); setDifferenceNote("");
  }, [differenceAmount, differenceUsd, differenceNote, differenceTarget, reviewAutoClose]);

  if (loading) {
    return <p className="font-mono text-xs text-[var(--color-text-muted)] animate-pulse">Cargando Centro de Comando…</p>;
  }
  if (error && !data) {
    return <p className="text-sm text-[var(--color-danger-600)]">No se pudo cargar el Centro de Comando: {error}</p>;
  }
  if (!data) return null;

  const { totals, users, byBranch, cashClosures, attention } = data;

  // Señales accionables — orden por severidad (bloqueantes primero). La cola
  // de confirmación pendiente (pendingReviewDays) NO es una alarma — un día
  // puede esperar ahí indefinidamente sin que nadie tenga que actuar; solo
  // los días ACTIVE realmente atascados de fecha pasada (staleActiveDays,
  // transitorio — el barrido los saca en minutos) son un genuino bloqueante.
  const attentionItems: AttentionItem[] = [
    { key: "closures", count: totals.pendingReviewSessions, label: "cierre(s) de caja por revisar", href: "#cierres", tone: "danger" },
    { key: "stale", count: attention?.staleActiveDays ?? 0, label: "día(s) anterior(es) aún en curso (atascados)", href: "/app/master/operations", tone: "danger" },
    { key: "security", count: attention?.openSecurityAlerts ?? 0, label: "alerta(s) de seguridad abiertas", href: "/app/master/security", tone: "danger" },
    { key: "brain", count: attention?.criticalBrainDecisions ?? 0, label: "decisión(es) críticas en Brain", href: "/app/master/brain", tone: "danger" },
    { key: "days", count: attention?.pendingReviewDays ?? 0, label: "día(s) esperando tu confirmación", href: "/app/master/operations", tone: "warning" },
    { key: "approvals", count: attention?.pendingApprovals ?? 0, label: "aprobación(es) pendientes", href: "/app/master/approvals", tone: "warning" },
    { key: "pendingPay", count: totals.pendingPaymentCount, label: `cobro(s) pendientes · ${money(totals.pendingPaymentTotal)}`, href: "/app/master/sales/orders", tone: "warning" },
    { key: "noPrice", count: attention?.productsMissingPrice ?? 0, label: "producto(s) sin precio de venta", href: "/app/master/catalog-inventory?tab=products&filter=NO_PRICE", tone: "warning" },
    { key: "dispatch", count: attention?.pendingDispatchTotal ?? 0, label: "despacho(s) pendientes", href: "/app/master/sales/orders", tone: "info" },
  ];
  // Lo que espera a Master; los despachos (info) son de la sucursal, no suyos.
  const decisionCount = attentionItems.filter((i) => i.tone !== "info").reduce((s, i) => s + i.count, 0);
  const closureRows =
    tab === "pending" ? cashClosures.pending :
    tab === "completedToday" ? cashClosures.completedToday :
    cashClosures.history;
  const maxSales = Math.max(1, ...byBranch.map((b) => b.salesToday));

  const CLOSURE_TABS = [
    { key: "pending" as ClosureTab, label: "Pendientes", icon: ClipboardCheck, count: cashClosures.pending.length },
    { key: "completedToday" as ClosureTab, label: "Hoy", icon: CheckCircle2, count: cashClosures.completedToday.length },
    { key: "history" as ClosureTab, label: "Historial", icon: History, count: cashClosures.history.length },
  ];

  return (
    <section className="space-y-6 animate-fade-in-up">

      {/* ══ Hoy: cuánto vendimos y si hay algo esperando decisión ══ */}
      <TodayHero
        totals={totals}
        branches={byBranch}
        decisions={readOnly ? 0 : decisionCount}
        generatedAt={data.generatedAt}
        refreshing={refreshing}
        onRefresh={() => load(true)}
      />

      {readOnly && (
        <AttendanceTodayCard readOnly branches={byBranch.map((b) => ({ id: b.branchId, code: b.branchCode, name: b.branchName }))} />
      )}

      {/* ══ 1. Por decidir — lo que espera a Master va primero ══ */}
      {!readOnly && (
      <div id="por-decidir" className="scroll-mt-4 space-y-3">
        <SectionTitle title="Por decidir" count={decisionCount > 0 ? `${decisionCount} pendiente(s)` : "sin alertas"} />
      {/* ── Requiere atención — señales accionables de todo el sistema ── */}
      {/* Las solicitudes ya se ven abajo con Aprobar/Rechazar; no repetirlas aquí. */}
      <AttentionStrip items={attentionItems.filter((i) => i.key !== "approvals")} />
      {/* ── Solicitudes de las sucursales (préstamos, precios, ajustes…): aprobar o rechazar aquí ── */}
      <ApprovalsQueue compact />
      {/* ── Crédito de clientes y facturas que retiran después: resumen con enlace ── */}
      <MasterCreditSummaryCard />
      {/* ── Planilla sugerida del mes + próximo pago (15 y 30): aprobar aquí, corregir en Planilla ── */}
      <PayrollSuggestedCard />
      {/* ── Asistencia de hoy: confirmar los pases sin ir a RRHH ── */}
      <AttendanceTodayCard branches={byBranch.map((b) => ({ id: b.branchId, code: b.branchCode, name: b.branchName }))} />
      </div>
      )}

      {/* ══ 2. Hoy en las sucursales — datos del día ══ */}
      {/* ── Sucursales — fila horizontal con scroll, escala a N sin romper el layout ── */}
      <div>
        <SectionTitle title="Sucursales" count={`${byBranch.length} registradas`} action={readOnly ? undefined : <Link href={"/app/master/branches" as Route} className="text-[12px] font-semibold text-[var(--color-master-700)] hover:underline">Administrar sucursales →</Link>} />
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 stagger-children">
          {byBranch.map((b) => (
            <BranchCard key={b.branchId} branch={b} pct={Math.round((b.salesToday / maxSales) * 100)} />
          ))}
        </div>
      </div>

      <div>
        <SectionTitle title="Números de hoy" />
        <div className="space-y-3">
      {/* ── KPI grid ── */}
      <div className="grid gap-3 sm:grid-cols-3">
        <KpiV7
          label="Cajas abiertas"
          value={`${totals.openSessions}/${totals.boxesActive}`}
          helper={
            totals.reconcilingSessions > 0
              ? `${totals.reconcilingSessions} en conciliación · ${totals.openSessions} abiertas`
              : "sesiones abiertas / cajas activas"
          }
          tone={totals.reconcilingSessions > 0 ? "alert" : totals.openSessions > 0 ? "neutral" : "ok"}
          icon={Wallet}
        />
        <KpiV7
          label="Cierres por revisar"
          value={totals.pendingReviewSessions}
          helper={totals.pendingReviewSessions > 0 ? "requieren atención" : "sin diferencias"}
          tone={totals.pendingReviewSessions > 0 ? "alert" : "ok"}
          icon={ClipboardCheck}
        />
        <KpiV7
          label="Usuarios en línea"
          value={totals.usersOnline}
          helper={`${totals.usersIdle} inactivos · ${totals.usersOffline} desconectados`}
          tone="neutral"
          icon={Users}
        />
      </div>
      {/* ── Cobros del día por método (datos globales ya calculados) ── */}
      <PaymentMethodsStrip totals={totals} />
        </div>
      </div>

      <div id="cierres" className="scroll-mt-4">
        {/* Cierres de caja */}
        <div
          className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] overflow-hidden"
          style={{ boxShadow: "var(--shadow-card)" }}
        >
          <PanelHeader icon={Wallet} title="Cierres de Caja">
            <SegmentedTabs options={CLOSURE_TABS} value={tab} onChange={setTab} />
          </PanelHeader>
          <ClosuresTable
            rows={closureRows}
            showDifference={tab !== "pending"}
            onRegisterDifference={tab === "pending" && !readOnly ? openDifferenceModal : undefined}
            reviewingId={reviewingId}
          />
        </div>
      </div>

      {/* ══ 3. Administración — plegado: se abre cuando se necesita ══ */}
      {!readOnly && (
      <div className="space-y-2">
      {/* ── Gestión rápida — fila de accesos compactos, no tarjetas idénticas ── */}
      <div>
        <SectionTitle title="Gestión rápida" />
        <div className="flex flex-wrap gap-2">
          {MANAGEMENT_LINKS.map((item) => {
            const Icon = item.icon;
            return (
              <Link
                key={item.href}
                href={item.href as Route}
                title={item.description}
                className="inline-flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-2 text-[12.5px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-border-strong)] hover:text-[var(--color-text)]"
              >
                <Icon className="h-[14px] w-[14px] text-[var(--color-text-muted)]" />
                {item.label}
              </Link>
            );
          })}
        </div>
      </div>
        <Fold title="Gestión de facturas" hint="buscar, anular o registrar factura manual">
      {/* ── Gestión de facturas ── */}
      <InvoicesManagementCard
        onChanged={() => load(true)}
        refreshKey={data.generatedAt}
        branches={data.byBranch.map((b) => ({ branchId: b.branchId, branchCode: b.branchCode, branchName: b.branchName }))}
      />
        </Fold>
        <Fold title="Usuarios conectados" hint={`${users.summary.online} en línea`}>
        {/* Usuarios conectados */}
        <div
          className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] overflow-hidden"
          style={{ boxShadow: "var(--shadow-card)" }}
        >
          <PanelHeader icon={Users} title="Usuarios conectados">
            <Badge variant="success">{users.summary.online} en línea</Badge>
            <Badge variant="warning">{users.summary.idle} inactivos</Badge>
            <Badge variant="neutral">{users.summary.offline} desconectados</Badge>
          </PanelHeader>
          <Table>
            <THead>
              <TR>
                <TH>Usuario</TH>
                <TH>Rol</TH>
                <TH>Sucursal</TH>
                <TH>Módulo</TH>
                <TH className="text-center">Cajas</TH>
                <TH className="text-right">Actividad</TH>
              </TR>
            </THead>
            <TBody>
              {[...users.list]
                .sort((a, b) => ({ ONLINE: 0, IDLE: 1, OFFLINE: 2 } as const)[a.status] - ({ ONLINE: 0, IDLE: 1, OFFLINE: 2 } as const)[b.status])
                .map((u) => (
                  <TR key={u.userId}>
                    <TD>
                      <div className="flex items-center gap-2">
                        {presenceDot(u.status)}
                        <span className="font-medium text-[var(--color-text)]">{u.username}</span>
                      </div>
                    </TD>
                    <TD className="text-xs text-[var(--color-text-secondary)]">{u.globalRole}</TD>
                    <TD className="text-xs font-mono text-[var(--color-text-muted)]">{u.branch ? u.branch.code : "—"}</TD>
                    <TD className="text-xs text-[var(--color-text-muted)]">{u.currentModule ?? "—"}</TD>
                    <TD className="text-center">
                      {u.activeCashSessions.length > 0 ? (
                        <Badge variant="info">{u.activeCashSessions.length}</Badge>
                      ) : (
                        <span className="text-[var(--color-text-soft)]">—</span>
                      )}
                    </TD>
                    <TD className="text-right text-xs text-[var(--color-text-muted)]">{timeAgo(u.lastSeenAt)}</TD>
                  </TR>
                ))}
            </TBody>
          </Table>
        </div>
        </Fold>
      </div>
      )}

      {/* ── Difference modal ── */}
      {differenceTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div
            className="w-full max-w-md rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]"
            style={{ boxShadow: "0 4px 24px rgba(46,45,42,0.18)" }}
          >
            <div className="flex items-center justify-between border-b border-[var(--color-border)] px-5 py-4">
              <div>
                <h3 className="text-sm font-semibold text-[var(--color-text)]">Contar caja cerrada sola</h3>
                <p className="text-xs text-[var(--color-text-muted)]">
                  {differenceTarget.branchCode} · {differenceTarget.boxName}
                </p>
              </div>
              <button
                onClick={() => setDifferenceTarget(null)}
                className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]"
                aria-label="Cerrar"
                disabled={reviewingId === differenceTarget.id}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 px-5 py-4">
              <div className="grid grid-cols-2 gap-3 rounded-lg bg-[var(--color-surface-alt)] p-3 text-xs">
                <div>
                  <p className="text-[var(--color-text-muted)]">Esperado</p>
                  <p className="font-mono font-semibold text-[var(--color-text)]">
                    {differenceTarget.expectedCashAmount == null ? "-" : money(differenceTarget.expectedCashAmount)}
                  </p>
                </div>
                <div>
                  <p className="text-[var(--color-text-muted)]">Diferencia</p>
                  <p className="font-mono font-semibold text-[var(--color-text)]">
                    {differenceAmount.trim() !== "" && Number.isFinite(Number(differenceAmount)) && differenceTarget.expectedCashAmount != null
                      ? money(Number(differenceAmount) - differenceTarget.expectedCashAmount)
                      : "-"}
                  </p>
                </div>
              </div>
              <label className="block text-xs font-medium text-[var(--color-text-secondary)]">
                Monto contado
                <Input
                  className="mt-1" type="number" min="0" step="0.01"
                  value={differenceAmount}
                  onChange={(event) => setDifferenceAmount(event.target.value)}
                  disabled={reviewingId === differenceTarget.id}
                />
              </label>
              {(differenceTarget.expectedUsdAmount ?? 0) > 0 && (
                <label className="block text-xs font-medium text-[var(--color-text-secondary)]">
                  Dólares contados (debía haber US$ {differenceTarget.expectedUsdAmount})
                  <Input
                    className="mt-1" type="number" min="0" step="0.01"
                    value={differenceUsd}
                    onChange={(event) => setDifferenceUsd(event.target.value)}
                    disabled={reviewingId === differenceTarget.id}
                  />
                </label>
              )}
              <label className="block text-xs font-medium text-[var(--color-text-secondary)]">
                Nota
                <textarea
                  className="hm-input mt-1 min-h-20 w-full rounded-lg px-3 py-2"
                  value={differenceNote}
                  onChange={(event) => setDifferenceNote(event.target.value)}
                  placeholder="Quién contó y cuándo, y por qué no cuadra si hay diferencia"
                  disabled={reviewingId === differenceTarget.id}
                />
              </label>
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--color-border)] px-5 py-4">
              <Button variant="secondary" size="sm" onClick={() => setDifferenceTarget(null)} disabled={reviewingId === differenceTarget.id}>
                Cancelar
              </Button>
              <Button size="sm" loading={reviewingId === differenceTarget.id} onClick={submitDifference}>
                Guardar revision
              </Button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
