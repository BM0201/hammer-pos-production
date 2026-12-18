"use client";

import { useState, useEffect, useCallback, useMemo } from "react";
import toast from "react-hot-toast";
import dynamic from "next/dynamic";
import {
  Plus,
  CheckCircle,
  Loader2,
  FileText,
  AlertTriangle,
  X,
  ShoppingCart,
  Building2,
  Eye,
  Ban,
  PackageCheck,
  Truck,
  DollarSign,
  ReceiptText,
  Search,
  Printer,
  Landmark,
} from "lucide-react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { openPrintableDocument, recordPrintAudit } from "@/lib/printing";
import { money, qty, fmtDate, fmtDateTime, formatBankAccountOption } from "@/lib/format";
import { PayableStatusPanel, useNioPayAccounts, recordPurchaseOrderPayment } from "@/components/purchase-orders/payable-status-panel";
import { ProductCombobox } from "@/components/catalog-inventory/product-combobox";
import { useSubmitting } from "@/lib/client/use-submitting";
import { BranchMatrix } from "@/components/multi-branch/branch-matrix";
import { type MatrixLine, buildMatrixPayloadLines, buildBranchPreviews } from "@/lib/multi-branch-matrix";

const PayablesPanel = dynamic(() => import("@/components/treasury/payables-panel").then((m) => m.PayablesPanel), { ssr: false });

/* ── Types ── */
type Product = { id: string; sku: string; name: string; unit: string };
type Supplier = {
  id: string;
  name: string;
  commercialName?: string | null;
  ruc?: string | null;
  phone?: string | null;
  email?: string | null;
  contactName?: string | null;
  bankName?: string | null;
  bankAccountNumber?: string | null;
  accountHolder?: string | null;
  paymentTerms?: string | null;
  /** prompt-cxp.md Fase 4 — días de crédito; el que manda para PurchaseOrder.dueDate. */
  paymentTermDays?: number | null;
};
type POLine = {
  id?: string;
  productId: string;
  product?: Product;
  quantity: number;
  unitCost: number;
  unitCostBeforeTax?: number;
  taxRate?: number;
  unitTaxAmount?: number;
  costWithTax?: number;
  allocatedFreightPerUnit?: number;
  allocatedOtherChargesPerUnit?: number;
  allocatedDiscountPerUnit?: number;
  finalUnitCost?: number;
  subtotal: number;
  receivedQuantity?: number;
  pendingQuantity?: number;
};
type PurchaseOrderPayable = {
  purchaseOrderId: string;
  debt: number;
  paid: number;
  balance: number;
  dueDate: string | null;
  daysOverdue: number | null;
};
type OrderView = "" | "OWE" | "OVERDUE" | "PAID" | "TO_RECEIVE" | "DRAFT" | "RECEIVED" | "CANCELLED" | "SUPPLIERS";
const VIEW_TABS: [OrderView, string][] = [
  ["", "Todos"], ["OWE", "Debo"], ["OVERDUE", "Vencidos"], ["PAID", "Pagados"], ["TO_RECEIVE", "Por recibir"],
  ["DRAFT", "Borradores"], ["RECEIVED", "Recibidos"], ["CANCELLED", "Cancelados"], ["SUPPLIERS", "Por proveedor"],
];
type PurchaseOrder = {
  id: string;
  orderNumber: string;
  date: string;
  supplierId?: string | null;
  supplier: string | null;
  supplierRef?: Supplier | null;
  supplierNameSnapshot?: string | null;
  status: string;
  total: number;
  subtotalBeforeTax: number;
  taxAmount: number;
  freightAmount: number;
  otherChargesAmount: number;
  globalDiscountAmount: number;
  purchaseTaxTreatment: "INCLUDE_IN_COST" | "SEPARATE_CREDIT" | string;
  notes: string | null;
  branch: { id: string; code: string; name: string };
  createdBy: { username: string; fullName: string };
  lines: (POLine & { product: Product })[];
  createdAt: string;
  receptionState?: "NONE" | "PARTIAL" | "FULL";
  /** prompt-cxp.md Fase 4 — null en DRAFT (sin recepciones todavía). */
  payable?: PurchaseOrderPayable | null;
  /** Días de crédito (del proveedor, o los que se pusieron al recibir). */
  paymentTermDaysSnapshot?: number | null;
  /** Se fija en la primera recepción: si ya tiene, el pago ya se decidió. */
  dueDate?: string | null;
};
type Branch = { id: string; code: string; name: string };
type PurchaseOrderLineForm = { productId: string; quantity: string; unitCostBeforeTax: string; taxRate: string };
type DateRange = "" | "today" | "7d" | "30d";

/* ── Parte B.3 — pedido multisucursal ── */
type OrderTemplate = {
  id: string;
  name: string;
  supplierId: string | null;
  branchIds: string[];
  lines: Array<{ productId: string; quantity: number; overrides?: Record<string, number>; unitCost?: number }>;
};
type ResolvedOrderTemplate = {
  supplierId: string | null;
  branchIds: string[];
  lines: Array<{ productId: string; quantity: number; overrides?: Record<string, number>; unitCost?: number; sku: string; name: string }>;
  removedProducts: Array<{ productId: string; reason: string }>;
};
type PurchaseOrderGroupSummary = {
  id: string;
  code: string;
  createdAt: string;
  supplier: { id: string; name: string } | null;
  orders: Array<{ id: string; status: string; branch?: { code: string } }>;
};
type PurchaseOrderGroupDetail = {
  id: string;
  code: string;
  createdAt: string;
  supplier: { id: string; name: string } | null;
  notes: string | null;
  orders: Array<{
    id: string; orderNumber: string; status: string; total: number;
    branch: { id: string; code: string; name: string };
    lines: Array<{ productId: string; quantity: number; receivedQuantity?: number; pendingQuantity?: number; product: Product }>;
  }>;
};

function getErrorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

function withinDateRange(dateIso: string, range: DateRange): boolean {
  if (!range) return true;
  const date = new Date(dateIso);
  const now = new Date();
  if (range === "today") return date.toDateString() === now.toDateString();
  const days = range === "7d" ? 7 : 30;
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return date >= cutoff;
}

/** Espejo cliente de la prorrata de costo final que hace createPurchaseOrder — solo para previsualizar, no autoritativo. */
function estimateFinalUnitCosts(
  lines: PurchaseOrderLineForm[],
  freightAmount: number,
  otherChargesAmount: number,
  globalDiscountAmount: number,
  taxTreatment: "INCLUDE_IN_COST" | "SEPARATE_CREDIT",
): number[] {
  const parsed = lines.map((l) => {
    const quantity = parseFloat(l.quantity) || 0;
    const unitCostBeforeTax = parseFloat(l.unitCostBeforeTax) || 0;
    const taxRate = parseFloat(l.taxRate) || 0;
    const unitTaxAmount = unitCostBeforeTax * (taxRate / 100);
    const subtotalBeforeTax = quantity * unitCostBeforeTax;
    return { quantity, unitCostBeforeTax, unitTaxAmount, subtotalBeforeTax };
  });
  const subtotalBeforeTaxTotal = parsed.reduce((acc, l) => acc + l.subtotalBeforeTax, 0);
  const totalAllocationBase = subtotalBeforeTaxTotal > 0 ? subtotalBeforeTaxTotal : parsed.reduce((acc, l) => acc + l.quantity, 0);
  return parsed.map((l) => {
    if (l.quantity <= 0) return 0;
    const weight = totalAllocationBase > 0 ? (subtotalBeforeTaxTotal > 0 ? l.subtotalBeforeTax : l.quantity) / totalAllocationBase : 0;
    const allocFreight = (freightAmount * weight) / l.quantity;
    const allocOther = (otherChargesAmount * weight) / l.quantity;
    const allocDiscount = (globalDiscountAmount * weight) / l.quantity;
    return Math.max(0, l.unitCostBeforeTax + (taxTreatment === "INCLUDE_IN_COST" ? l.unitTaxAmount : 0) + allocFreight + allocOther - allocDiscount);
  });
}

/* ── Status Badge ── */
function StatusBadge({ status, receptionState }: { status: string; receptionState?: string }) {
  if (status === "APPROVED" && receptionState === "PARTIAL") {
    return <span className="hm-badge hm-badge-warning">Recibido parcial</span>;
  }
  const cfg: Record<string, { className: string; label: string }> = {
    DRAFT: { className: "hm-badge hm-badge-warning", label: "Borrador" },
    APPROVED: { className: "hm-badge hm-badge-success", label: "Aprobado" },
    RECEIVED: { className: "hm-badge hm-badge-info", label: "Recibido" },
    CANCELLED: { className: "hm-badge hm-badge-danger", label: "Cancelado" },
  };
  const c = cfg[status] ?? { className: "hm-badge hm-badge-neutral", label: status };
  return <span className={c.className}>{c.label}</span>;
}

/* ── Modal de recepción parcial (Fase B1) ── */
function ReceivePurchaseOrderModal({
  order,
  branches,
  onClose,
  onSubmitted,
}: {
  order: PurchaseOrder;
  branches: Branch[];
  onClose: () => void;
  onSubmitted: () => Promise<void> | void;
}) {
  // Dónde entró la mercadería: a la sucursal del pedido, o a otra (bodega) y se manda después.
  const otherBranches = branches.filter((b) => b.id !== order.branch.id);
  const [receivedAtBranchId, setReceivedAtBranchId] = useState(order.branch.id);
  const [quantities, setQuantities] = useState<Record<string, string>>(() =>
    Object.fromEntries(order.lines.map((l) => [l.id as string, String(l.pendingQuantity ?? 0)])),
  );
  const [allowOverReceive, setAllowOverReceive] = useState(false);
  const [freightAmount, setFreightAmount] = useState("0");
  const [otherChargesAmount, setOtherChargesAmount] = useState("0");
  const [notes, setNotes] = useState("");
  const [updateGlobalCost, setUpdateGlobalCost] = useState(true);
  const [createPriceReviewAlerts, setCreatePriceReviewAlerts] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  // El pago se decide al recibir la primera vez: a crédito (N días) o ya pagado de contado.
  const firstReceipt = !order.dueDate;
  // CASHBOX: se pagó con la gaveta abierta de la sucursal (compra con caja ligada al pedido), no desde un banco.
  const [payMode, setPayMode] = useState<"CREDIT" | "PAID" | "CASHBOX">(order.paymentTermDaysSnapshot ? "CREDIT" : "PAID");
  const [creditDays, setCreditDays] = useState(String(order.paymentTermDaysSnapshot || 30));
  const [payAccountId, setPayAccountId] = useState("");
  const [payReference, setPayReference] = useState("");
  const payAccounts = useNioPayAccounts(firstReceipt && payMode === "PAID");
  const supplierName = (order.supplierRef?.name ?? order.supplierNameSnapshot ?? order.supplier) || "";

  const totalToReceive = order.lines.reduce((acc, line) => acc + (parseFloat(quantities[line.id as string] ?? "0") || 0), 0);
  const linesWithQty = order.lines.filter((line) => (parseFloat(quantities[line.id as string] ?? "0") || 0) > 0).length;

  async function handleSubmit() {
    const items = order.lines
      .map((line) => ({
        purchaseOrderLineId: line.id as string,
        productId: line.productId,
        quantityReceived: parseFloat(quantities[line.id as string] ?? "0") || 0,
      }))
      .filter((item) => item.quantityReceived > 0);

    if (items.length === 0) {
      setLocalError("Ingrese al menos una cantidad a recibir.");
      return;
    }

    if (!allowOverReceive) {
      const overLine = order.lines.find((line) => {
        const requested = parseFloat(quantities[line.id as string] ?? "0") || 0;
        return requested > (line.pendingQuantity ?? 0) + 1e-6;
      });
      if (overLine) {
        setLocalError(`La cantidad a recibir de "${overLine.product.name}" supera lo pendiente. Active "Permitir sobre-recepción" o ajuste la cantidad.`);
        return;
      }
    }

    const days = Number(creditDays);
    if (firstReceipt && payMode === "CREDIT" && (!Number.isInteger(days) || days < 1 || days > 365)) {
      setLocalError("Pon los días de crédito (1 a 365).");
      return;
    }
    if (firstReceipt && payMode === "PAID" && !payAccountId) {
      setLocalError("Elige de qué cuenta salió el pago.");
      return;
    }

    try {
      setSubmitting(true);
      setLocalError(null);
      const res = await apiFetch(`/api/master/purchase-orders/${order.id}/receive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branchId: order.branch.id,
          items,
          freightAmount: parseFloat(freightAmount) || 0,
          otherChargesAmount: parseFloat(otherChargesAmount) || 0,
          updateBranchCost: updateGlobalCost,
          updateGlobalCost,
          createPriceReviewAlerts,
          allowOverReceive,
          notes: notes || undefined,
          paymentTermDays: firstReceipt ? (payMode === "CREDIT" ? days : 0) : undefined,
          receivedAtBranchId: receivedAtBranchId !== order.branch.id ? receivedAtBranchId : undefined,
        }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al recibir inventario");
      const data = unwrapApiData(raw);
      if (firstReceipt && payMode !== "CREDIT") {
        // Lo que se debe sale de lo recibido (flete incluido): se paga ese saldo.
        try {
          const detailRes = await apiFetch(`/api/master/purchase-orders/${order.id}`);
          const detail = unwrapApiData(await detailRes.json()) as PurchaseOrder;
          const balance = detail.payable?.balance ?? 0;
          if (balance > 0.001 && payMode === "PAID") await recordPurchaseOrderPayment({ purchaseOrderId: order.id, accountId: payAccountId, amount: balance, supplierName, reference: payReference, notes: "Pagado de contado al recibir" });
          if (balance > 0.001 && payMode === "CASHBOX") {
            const cashRes = await apiFetch("/api/branch/cash-purchases", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ branchId: order.branch.id, amount: balance, description: `Pedido ${order.orderNumber}${supplierName ? ` · ${supplierName}` : ""}`, supplierName: supplierName || undefined, kind: "GOODS", purchaseOrderId: order.id }),
            });
            const cashRaw = await cashRes.json();
            if (!cashRes.ok) throw new Error(cashRaw.error?.message ?? cashRaw.message ?? "No se pudo sacar el pago de la caja");
          }
        } catch (payError) {
          toast.error(`Se recibió la mercadería, pero el pago no se anotó: ${getErrorMessage(payError, "error")}. Anótalo en el detalle del pedido.`, { duration: 8000 });
        }
      }
      const warningCount = Array.isArray(data?.warnings) ? data.warnings.length : 0;
      const transfer = (data as { transfer?: { transferNumber: string } | null })?.transfer;
      toast.success(
        `Recibidas ${items.length} línea${items.length === 1 ? "" : "s"}${warningCount ? ` · ${warningCount} alerta${warningCount === 1 ? "" : "s"} de precio` : ""}${transfer ? ` · envío ${transfer.transferNumber} a ${order.branch.name} listo para mandar (Reposición › Envíos)` : ""}`,
        transfer ? { duration: 8000 } : undefined,
      );
      await onSubmitted();
      onClose();
    } catch (error) {
      setLocalError(getErrorMessage(error, "Error al recibir inventario"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-[rgb(28_25_23/0.45)] p-4" onClick={onClose}>
      <div
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] shadow-[var(--shadow-modal)]"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Recibir pedido ${order.orderNumber}`}
      >
        <div className="flex items-center justify-between border-b border-[var(--color-border)] px-5 py-4">
          <div>
            <h2 className="text-[1.0625rem] font-bold tracking-tight text-[var(--color-text)]">Recepción de mercadería</h2>
            <p className="text-[0.78rem] text-[var(--color-text-soft)]">
              Pedido {order.orderNumber} · {(order.supplierRef?.name ?? order.supplierNameSnapshot ?? order.supplier) || "sin proveedor"}
            </p>
          </div>
          <button onClick={onClose} className="hm-icon-btn" aria-label="Cerrar"><X className="h-4 w-4" /></button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {localError && (
            <div className="hm-alert hm-alert-danger text-[0.8125rem]">
              <AlertTriangle className="h-4 w-4 flex-shrink-0" />
              {localError}
            </div>
          )}

          <table className="hm-sheet-table">
            <thead>
              <tr>
                <th>Producto</th>
                <th className="hm-num">Pedida</th>
                <th className="hm-num">Recibida</th>
                <th className="hm-num">Pendiente</th>
                <th className="hm-num">A recibir</th>
              </tr>
            </thead>
            <tbody>
              {order.lines.map((line) => (
                <tr key={line.id}>
                  <td>
                    <span className="font-medium text-[var(--color-text)]">{line.product.name}</span>
                    <span className="ml-1.5 font-mono text-[0.68rem] text-[var(--color-text-muted)]">{line.product.sku}</span>
                  </td>
                  <td className="hm-num">{qty(line.quantity)}</td>
                  <td className="hm-num">{qty(line.receivedQuantity ?? 0)}</td>
                  <td className={`hm-num ${(line.pendingQuantity ?? 0) > 0 ? "text-[var(--color-warning-700)]" : ""}`}>{qty(line.pendingQuantity ?? 0)}</td>
                  <td className="hm-num">
                    <input
                      type="number"
                      min="0"
                      step="0.0001"
                      max={allowOverReceive ? undefined : (line.pendingQuantity ?? 0)}
                      value={quantities[line.id as string] ?? "0"}
                      onChange={(e) => setQuantities((current) => ({ ...current, [line.id as string]: e.target.value }))}
                      className="hm-input w-24 rounded-lg text-right text-sm"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <label className="flex items-start gap-2 text-[0.8125rem] text-[var(--color-text-secondary)]">
            <input type="checkbox" checked={allowOverReceive} onChange={(e) => setAllowOverReceive(e.target.checked)} className="mt-0.5 h-4 w-4" />
            <span>
              Permitir sobre-recepción
              <span className="block text-[0.72rem] text-[var(--color-text-muted)]">
                Permite recibir más cantidad de la pendiente (ajustes o mercadería adicional del proveedor).
              </span>
            </span>
          </label>

          {otherBranches.length > 0 && (
            <fieldset className="rounded-lg border border-[var(--color-border)] px-3 py-3">
              <legend className="px-1 text-[0.8125rem] font-semibold text-[var(--color-text)]">¿Dónde llegó la mercadería?</legend>
              <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Sucursal donde llegó la mercadería">
                {([[order.branch.id, `A ${order.branch.name}`, "Entra a su existencia ahora"], [otherBranches[0].id, "A otra sucursal, se manda después", `Entra allá y queda un envío a ${order.branch.name} listo para mandar`]] as const).map(([value, label, hint]) => {
                  const checked = value === order.branch.id ? receivedAtBranchId === order.branch.id : receivedAtBranchId !== order.branch.id;
                  return (
                    <button key={value} type="button" role="radio" aria-checked={checked} onClick={() => setReceivedAtBranchId(value)}
                      className={`min-h-[44px] rounded-lg border px-3 py-2 text-left text-[0.8125rem] transition-colors ${checked ? "border-[var(--color-master-600)] bg-[var(--color-master-50)] text-[var(--color-master-700)]" : "border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]"}`}>
                      <span className="block font-semibold">{label}</span>
                      <span className="block text-[0.72rem] text-[var(--color-text-muted)]">{hint}</span>
                    </button>
                  );
                })}
              </div>
              {receivedAtBranchId !== order.branch.id && (
                <label className="mt-2 flex items-center gap-2 text-[0.8125rem] text-[var(--color-text-secondary)]">
                  Llegó a
                  <select value={receivedAtBranchId} onChange={(e) => setReceivedAtBranchId(e.target.value)} className="hm-input rounded-lg text-sm">
                    {otherBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </select>
                </label>
              )}
            </fieldset>
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="text-[0.8125rem] font-medium text-[var(--color-text-secondary)]">
              Flete de esta recepción
              <input type="number" min="0" step="0.01" value={freightAmount} onChange={(e) => setFreightAmount(e.target.value)} className="hm-input mt-1 w-full rounded-lg text-sm" />
            </label>
            <label className="text-[0.8125rem] font-medium text-[var(--color-text-secondary)]">
              Otros cargos de esta recepción
              <input type="number" min="0" step="0.01" value={otherChargesAmount} onChange={(e) => setOtherChargesAmount(e.target.value)} className="hm-input mt-1 w-full rounded-lg text-sm" />
            </label>
          </div>

          <fieldset className="rounded-lg border border-[var(--color-border)] px-3 py-3">
            <legend className="px-1 text-[0.8125rem] font-semibold text-[var(--color-text)]">¿Cómo se paga este pedido?</legend>
            {firstReceipt ? (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Forma de pago del pedido">
                  {([["CREDIT", "A crédito", "Queda en Por pagar hasta que se pague"], ["PAID", "Ya se pagó (banco)", "Se anota el pago desde una cuenta"], ["CASHBOX", `De la gaveta de ${order.branch.name}`, "Sale de la caja abierta de hoy"]] as const).map(([value, label, hint]) => (
                    <button key={value} type="button" role="radio" aria-checked={payMode === value} onClick={() => setPayMode(value)}
                      className={`min-h-[44px] rounded-lg border px-3 py-2 text-left text-[0.8125rem] transition-colors ${payMode === value ? "border-[var(--color-master-600)] bg-[var(--color-master-50)] text-[var(--color-master-700)]" : "border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]"}`}>
                      <span className="block font-semibold">{label}</span>
                      <span className="block text-[0.72rem] text-[var(--color-text-muted)]">{hint}</span>
                    </button>
                  ))}
                </div>
                {payMode === "CREDIT" ? (
                  <label className="flex items-center gap-2 text-[0.8125rem] text-[var(--color-text-secondary)]">
                    Días de crédito
                    <input type="number" min="1" max="365" step="1" value={creditDays} onChange={(e) => setCreditDays(e.target.value)} style={{ width: "5.5rem" }} className="hm-input rounded-lg text-right text-sm" />
                    {Number(creditDays) > 0 && <span className="text-[0.72rem] text-[var(--color-text-muted)]">vence el {fmtDate(new Date(Date.now() + Number(creditDays) * 86400000).toISOString())}</span>}
                  </label>
                ) : payMode === "CASHBOX" ? (
                  <p className="text-[0.8125rem] text-[var(--color-text-secondary)]">Lo que se debe por lo recibido sale de la caja abierta de {order.branch.name} como compra con caja, y el pedido queda pagado. Si no hay caja abierta ahí, la recepción se guarda igual y el pago no.</p>
                ) : (
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                    <label className="text-[0.8125rem] font-medium text-[var(--color-text-secondary)]">
                      Cuenta de la que salió el pago
                      {payAccounts === null ? (
                        <p className="mt-1 text-xs text-[var(--color-text-muted)]">Cargando cuentas…</p>
                      ) : payAccounts.length === 0 ? (
                        <p className="mt-1 text-xs text-[var(--color-warning-700)]">No hay cuentas de banco en córdobas. Elige “A crédito” y anota el pago después.</p>
                      ) : (
                        <select value={payAccountId} onChange={(e) => setPayAccountId(e.target.value)} className="hm-input mt-1 w-full rounded-lg text-sm">
                          <option value="">Elige la cuenta…</option>
                          {payAccounts.map((a) => <option key={a.id} value={a.id}>{formatBankAccountOption({ ...a, accountAlias: a.owner ?? a.accountAlias }, { balance: a.balance.balance })}</option>)}
                        </select>
                      )}
                    </label>
                    <label className="text-[0.8125rem] font-medium text-[var(--color-text-secondary)]">
                      Referencia (opcional)
                      <input value={payReference} onChange={(e) => setPayReference(e.target.value)} placeholder="No. de transferencia o cheque" className="hm-input mt-1 w-full rounded-lg text-sm" />
                    </label>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-[0.8125rem] text-[var(--color-text-secondary)]">
                Ya se decidió en la primera recepción{order.payable?.dueDate ? ` · vence el ${fmtDate(order.payable.dueDate)}` : ""}. Los pagos se anotan en el detalle del pedido.
              </p>
            )}
          </fieldset>

          <label className="block text-[0.8125rem] font-medium text-[var(--color-text-secondary)]">
            Notas de esta recepción
            <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className="hm-input mt-1 w-full rounded-lg text-sm" />
          </label>

          <div className="flex flex-wrap gap-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] px-3 py-2.5 text-[0.8125rem] text-[var(--color-text-secondary)]">
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={updateGlobalCost} onChange={(e) => setUpdateGlobalCost(e.target.checked)} className="h-4 w-4" />
              Actualizar costo global con la recepción
            </label>
            <label className="inline-flex items-center gap-2">
              <input type="checkbox" checked={createPriceReviewAlerts} onChange={(e) => setCreatePriceReviewAlerts(e.target.checked)} className="h-4 w-4" />
              Revisar precio vs costo al recibir
            </label>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--color-border)] px-5 py-4">
          <p className="text-[0.78rem] text-[var(--color-text-soft)]">
            {linesWithQty} línea{linesWithQty === 1 ? "" : "s"} · {qty(totalToReceive)} unidades a recibir
          </p>
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg border border-[var(--color-border)] px-4 py-2 text-sm font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">
              Cancelar
            </button>
            <button
              onClick={handleSubmit}
              disabled={submitting}
              className="flex items-center gap-2 rounded-lg bg-[var(--btn-master-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)] disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageCheck className="h-4 w-4" />}
              Confirmar recepción
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Main Page ── */
export default function PurchaseOrdersPage() {
  const [orders, setOrders] = useState<PurchaseOrder[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  // Productos elegidos en las líneas, por id: el buscador trae resultados del servidor, no una lista completa.
  const [selectedProducts, setSelectedProducts] = useState<Record<string, Product>>({});
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showModal, setShowModal] = useState(false);

  // Lista operable (Fase B4): filtrado 100% cliente — ver nota en resumen final
  // Una sola vista: por pago (Debo/Vencidos/Pagados), por estado, o la deuda agrupada por proveedor.
  const [view, setView] = useState<OrderView>("");
  // Deuda por pedido (mismo cálculo que Por pagar).
  const [payByOrder, setPayByOrder] = useState<Record<string, PurchaseOrderPayable>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [branchFilter, setBranchFilter] = useState("");
  const [dateRange, setDateRange] = useState<DateRange>("");

  // Detalle como drawer (Fase C4)
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [selectedOrderDetail, setSelectedOrderDetail] = useState<PurchaseOrder | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [confirmApproveId, setConfirmApproveId] = useState<string | null>(null);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);

  // Modal de recepción parcial (Fase B1)
  const [receiveOrder, setReceiveOrder] = useState<PurchaseOrder | null>(null);

  const [supplierQuery, setSupplierQuery] = useState("");
  const [showSupplierQuickCreate, setShowSupplierQuickCreate] = useState(false);
  const [supplierDraft, setSupplierDraft] = useState({
    name: "",
    ruc: "",
    phone: "",
    email: "",
    contactName: "",
    bankName: "",
    bankAccountNumber: "",
    accountHolder: "",
    paymentTerms: "",
    // prompt-cxp.md Fase 4 — string en el draft (mismo patrón que el resto
    // de los campos), se convierte a número al enviar (ver handleQuickCreateSupplier).
    paymentTermDays: "",
  });

  // Form state
  const [formBranchId, setFormBranchId] = useState("");
  const [formSupplierId, setFormSupplierId] = useState("");
  const [formSupplier, setFormSupplier] = useState("");
  const [formNotes, setFormNotes] = useState("");
  const [formLines, setFormLines] = useState<PurchaseOrderLineForm[]>([]);
  const [purchaseTaxTreatment, setPurchaseTaxTreatment] = useState<"INCLUDE_IN_COST" | "SEPARATE_CREDIT">("INCLUDE_IN_COST");
  const [freightAmount, setFreightAmount] = useState("0");
  const [otherChargesAmount, setOtherChargesAmount] = useState("0");
  const [globalDiscountAmount, setGlobalDiscountAmount] = useState("0");

  // Parte B.3 — "Una sucursal" (arriba) vs "Varias sucursales" (matriz).
  const [createMode, setCreateMode] = useState<"SINGLE" | "MULTI">("SINGLE");
  const [multiBranchIds, setMultiBranchIds] = useState<string[]>([]);
  const [multiLines, setMultiLines] = useState<MatrixLine[]>([]);
  const [multiExpectedDate, setMultiExpectedDate] = useState("");
  const [multiClientRequestId, setMultiClientRequestId] = useState("");
  const [multiPreviewOpen, setMultiPreviewOpen] = useState(false);
  const [multiSubmitting, runMultiSubmit] = useSubmitting();
  const [templates, setTemplates] = useState<OrderTemplate[]>([]);
  const [showTemplateMenu, setShowTemplateMenu] = useState(false);
  const [showRepeatMenu, setShowRepeatMenu] = useState(false);
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [saveTemplateName, setSaveTemplateName] = useState("");
  const [groups, setGroups] = useState<PurchaseOrderGroupSummary[]>([]);
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [selectedGroupDetail, setSelectedGroupDetail] = useState<PurchaseOrderGroupDetail | null>(null);
  const [groupDetailLoading, setGroupDetailLoading] = useState(false);
  const [groupActionLoading, setGroupActionLoading] = useState(false);

  const fetchOrders = useCallback(async () => {
    try {
      setLoading(true);
      const [res, payRes] = await Promise.all([
        apiFetch("/api/master/purchase-orders"),
        apiFetch("/api/master/treasury/payables?onlyOpen=false"),
      ]);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al cargar pedidos");
      const data = unwrapApiData(raw);
      setOrders(Array.isArray(data) ? data : []);
      if (payRes.ok) {
        const suppliers = unwrapApiData(await payRes.json()) as { orders: PurchaseOrderPayable[] }[] | null;
        setPayByOrder(Object.fromEntries((suppliers ?? []).flatMap((s) => s.orders).map((o) => [o.purchaseOrderId, o])));
      }
    } catch (error) {
      setError(getErrorMessage(error, "Error al cargar pedidos"));
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchMeta = useCallback(async () => {
    try {
      const [branchRes, supplierRes] = await Promise.all([
        fetch("/api/master/users"),
        fetch("/api/suppliers"),
      ]);
      const branchJson = unwrapApiData(await branchRes.json());
      const supplierJson = unwrapApiData(await supplierRes.json());
      if (branchJson?.branches) setBranches(branchJson.branches);
      setSuppliers(Array.isArray(supplierJson) ? supplierJson : []);
    } catch { /* non-critical */ }
  }, []);

  const fetchGroups = useCallback(async () => {
    try {
      const res = await apiFetch("/api/master/purchase-orders/groups?limit=10");
      const raw = await res.json();
      if (!res.ok) return;
      const data = unwrapApiData(raw);
      setGroups(Array.isArray(data?.groups) ? data.groups : []);
    } catch { /* no-critical */ }
  }, []);

  useEffect(() => { fetchOrders(); }, [fetchOrders]);
  useEffect(() => { fetchMeta(); }, [fetchMeta]);
  useEffect(() => { fetchGroups(); }, [fetchGroups]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      setDetailLoading(true);
      const res = await apiFetch(`/api/master/purchase-orders/${id}`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al cargar el pedido");
      setSelectedOrderDetail(unwrapApiData(raw) as PurchaseOrder);
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al cargar el pedido"));
      setSelectedOrderId(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!selectedOrderId) { setSelectedOrderDetail(null); return; }
    loadDetail(selectedOrderId);
  }, [selectedOrderId, loadDetail]);

  async function openReceiveModal(id: string) {
    try {
      setActionLoading(id);
      const res = await apiFetch(`/api/master/purchase-orders/${id}`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al cargar el pedido");
      setReceiveOrder(unwrapApiData(raw) as PurchaseOrder);
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al cargar el pedido"));
    } finally {
      setActionLoading(null);
    }
  }

  async function handlePrint(id: string) {
    try {
      await openPrintableDocument(`/api/printing/purchase-orders/${id}/receipt?format=HTML`);
      await recordPrintAudit({ entityType: "PurchaseOrder", entityId: id, documentType: "PURCHASE_RECEIPT" });
    } catch (error) {
      toast.error(getErrorMessage(error, "No se pudo imprimir el pedido"));
    }
  }

  const openCreate = () => {
    setFormBranchId(branches[0]?.id || "");
    setFormSupplierId("");
    setFormSupplier("");
    setSupplierQuery("");
    setShowSupplierQuickCreate(false);
    setSupplierDraft({ name: "", ruc: "", phone: "", email: "", contactName: "", bankName: "", bankAccountNumber: "", accountHolder: "", paymentTerms: "", paymentTermDays: "" });
    setFormNotes("");
    setPurchaseTaxTreatment("INCLUDE_IN_COST");
    setFreightAmount("0");
    setOtherChargesAmount("0");
    setGlobalDiscountAmount("0");
    setFormLines([{ productId: "", quantity: "1", unitCostBeforeTax: "0", taxRate: "15" }]);
    setCreateMode("SINGLE");
    setMultiBranchIds([]);
    setMultiLines([]);
    setMultiExpectedDate("");
    setMultiClientRequestId(crypto.randomUUID());
    setMultiPreviewOpen(false);
    setShowModal(true);
  };

  async function fetchTemplates() {
    try {
      const res = await apiFetch("/api/master/order-templates?kind=PURCHASE");
      const raw = await res.json();
      if (!res.ok) return;
      setTemplates(Array.isArray(unwrapApiData(raw)) ? unwrapApiData(raw) : []);
    } catch { /* no-critical */ }
  }

  async function applyTemplate(templateId: string) {
    try {
      const res = await apiFetch(`/api/master/order-templates/${templateId}/resolve`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? "Error al usar la plantilla");
      const resolved = unwrapApiData(raw) as ResolvedOrderTemplate;
      setMultiBranchIds(resolved.branchIds);
      setFormSupplierId(resolved.supplierId ?? "");
      setMultiLines(resolved.lines.map((l) => ({ productId: l.productId, sku: l.sku, name: l.name, cost: l.unitCost ?? null, forAll: l.quantity, overrides: l.overrides ?? {} })));
      if (resolved.removedProducts.length > 0) toast.error(`${resolved.removedProducts.length} producto(s) de la plantilla ya no están disponibles y se omitieron.`);
      setShowTemplateMenu(false);
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al usar la plantilla"));
    }
  }

  async function applyRepeatGroup(groupId: string) {
    try {
      const res = await apiFetch(`/api/master/purchase-orders/groups/${groupId}`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? "Error al repetir el pedido");
      const detail = unwrapApiData(raw) as PurchaseOrderGroupDetail;
      setMultiBranchIds(detail.orders.map((o) => o.branch.id));
      setFormSupplierId(detail.supplier?.id ?? "");
      const merged = new Map<string, MatrixLine>();
      for (const order of detail.orders) {
        for (const line of order.lines) {
          const existing = merged.get(line.productId);
          if (existing) {
            existing.overrides[order.branch.id] = line.quantity;
          } else {
            merged.set(line.productId, { productId: line.productId, sku: line.product.sku, name: line.product.name, cost: null, forAll: line.quantity, overrides: {} });
          }
        }
      }
      setMultiLines(Array.from(merged.values()));
      setShowRepeatMenu(false);
      toast.success("Pedido anterior cargado — revisá cantidades antes de confirmar.");
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al repetir el pedido"));
    }
  }

  async function saveAsTemplate() {
    try {
      if (!saveTemplateName.trim()) throw new Error("Ponle un nombre a la plantilla");
      const res = await apiFetch("/api/master/order-templates", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: saveTemplateName.trim(),
          kind: "PURCHASE",
          supplierId: formSupplierId || undefined,
          branchIds: multiBranchIds,
          lines: buildMatrixPayloadLines(multiLines, multiBranchIds),
        }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? "Error al guardar la plantilla");
      toast.success("Plantilla guardada");
      setSaveTemplateOpen(false);
      setSaveTemplateName("");
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al guardar la plantilla"));
    }
  }

  async function handleMultiCreate() {
    await runMultiSubmit(async () => {
      try {
        if (multiBranchIds.length < 2) throw new Error("Elegí al menos 2 sucursales");
        const lines = buildMatrixPayloadLines(multiLines, multiBranchIds);
        if (lines.length === 0) throw new Error("Agregá al menos un producto con cantidad");
        const invalidCost = lines.find((l) => l.unitCost === undefined || l.unitCost < 0);
        if (invalidCost) throw new Error("Revisá el costo de todos los productos");
        const res = await apiFetch("/api/master/purchase-orders/groups", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientRequestId: multiClientRequestId,
            branchIds: multiBranchIds,
            supplierId: formSupplierId || undefined,
            expectedDate: multiExpectedDate || undefined,
            notes: formNotes || undefined,
            lines: lines.map((l) => ({ productId: l.productId, unitCostBeforeTax: l.unitCost ?? 0, quantity: l.quantity, overrides: l.overrides })),
          }),
        });
        const raw = await res.json();
        if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al crear el pedido multisucursal");
        const data = unwrapApiData(raw);
        toast.success(`Grupo ${data.group.code} creado: ${data.orders.length} pedido(s)${data.skipped.length ? ` · ${data.skipped.length} sucursal(es) sin productos` : ""}`);
        setShowModal(false);
        setMultiPreviewOpen(false);
        fetchGroups();
      } catch (error) {
        toast.error(getErrorMessage(error, "Error al crear el pedido multisucursal"));
      }
    });
  }

  async function openGroupDetail(id: string) {
    setSelectedGroupId(id);
    setGroupDetailLoading(true);
    try {
      const res = await apiFetch(`/api/master/purchase-orders/groups/${id}`);
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? "Error al cargar el grupo");
      setSelectedGroupDetail(unwrapApiData(raw) as PurchaseOrderGroupDetail);
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al cargar el grupo"));
      setSelectedGroupId(null);
    } finally {
      setGroupDetailLoading(false);
    }
  }

  async function handleGroupApproveAll() {
    if (!selectedGroupId) return;
    setGroupActionLoading(true);
    try {
      const res = await apiFetch(`/api/master/purchase-orders/groups/${selectedGroupId}/approve`, { method: "POST" });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? "Error al aprobar");
      const data = unwrapApiData(raw);
      toast.success(`${data.approved.length} aprobado(s)${data.failed.length ? ` · ${data.failed.length} con error` : ""}`);
      await openGroupDetail(selectedGroupId);
      fetchOrders();
      fetchGroups();
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al aprobar"));
    } finally {
      setGroupActionLoading(false);
    }
  }

  async function handleGroupCancelPending() {
    if (!selectedGroupId) return;
    setGroupActionLoading(true);
    try {
      const res = await apiFetch(`/api/master/purchase-orders/groups/${selectedGroupId}/cancel`, { method: "POST" });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? "Error al cancelar");
      const data = unwrapApiData(raw);
      toast.success(`${data.cancelled.length} cancelado(s)${data.failed.length ? ` · ${data.failed.length} con error` : ""}`);
      await openGroupDetail(selectedGroupId);
      fetchOrders();
      fetchGroups();
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al cancelar"));
    } finally {
      setGroupActionLoading(false);
    }
  }

  const handleCreate = async () => {
    try {
      setActionLoading("create");
      setError(null);
      const lines = formLines
        .filter((l) => l.productId)
        .map((l) => ({
          productId: l.productId,
          quantity: parseFloat(l.quantity) || 0,
          unitCostBeforeTax: parseFloat(l.unitCostBeforeTax) || 0,
          taxRate: parseFloat(l.taxRate) || 0,
        }));

      if (!formBranchId) throw new Error("Seleccione una sucursal");
      if (!lines.length) throw new Error("Agregue al menos una línea");

      const invalidLineIndex = lines.findIndex((line) => line.quantity <= 0 || line.unitCostBeforeTax < 0);
      if (invalidLineIndex >= 0) throw new Error(`Revise cantidad y costo de la linea ${invalidLineIndex + 1}.`);

      const res = await apiFetch("/api/master/purchase-orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branchId: formBranchId,
          supplierId: formSupplierId || undefined,
          supplier: formSupplier || undefined,
          notes: formNotes || undefined,
          purchaseTaxTreatment,
          freightAmount: parseFloat(freightAmount) || 0,
          otherChargesAmount: parseFloat(otherChargesAmount) || 0,
          globalDiscountAmount: parseFloat(globalDiscountAmount) || 0,
          lines,
        }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al crear pedido");

      toast.success("Pedido creado exitosamente");
      setShowModal(false);
      fetchOrders();
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al crear pedido"));
    } finally {
      setActionLoading(null);
    }
  };

  const handleQuickCreateSupplier = async () => {
    try {
      if (!supplierDraft.name.trim()) throw new Error("Nombre del proveedor requerido");
      setActionLoading("supplier");
      // paymentTermDays viaja como string en el draft (mismo patrón que el resto de
      // los campos del formulario); la API espera number|null.
      const trimmedDays = supplierDraft.paymentTermDays.trim();
      const paymentTermDays = trimmedDays ? Number(trimmedDays) : null;
      if (paymentTermDays !== null && (!Number.isFinite(paymentTermDays) || paymentTermDays < 0)) {
        throw new Error("Días de crédito inválidos");
      }
      const res = await apiFetch("/api/suppliers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...supplierDraft, paymentTermDays }),
      });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al crear proveedor");
      const supplier = unwrapApiData(raw) as Supplier;
      setSuppliers((current) => [supplier, ...current.filter((item) => item.id !== supplier.id)]);
      setFormSupplierId(supplier.id);
      setFormSupplier(supplier.name);
      setSupplierQuery("");
      setShowSupplierQuickCreate(false);
      setSupplierDraft({ name: "", ruc: "", phone: "", email: "", contactName: "", bankName: "", bankAccountNumber: "", accountHolder: "", paymentTerms: "", paymentTermDays: "" });
      toast.success("Proveedor creado");
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al crear proveedor"));
    } finally {
      setActionLoading(null);
    }
  };

  const handleApprove = async (id: string) => {
    try {
      setActionLoading(id);
      setError(null);
      const res = await apiFetch(`/api/master/purchase-orders/${id}/approve`, { method: "POST" });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al aprobar");
      toast.success("Pedido aprobado");
      setConfirmApproveId(null);
      await fetchOrders();
      if (selectedOrderId === id) await loadDetail(id);
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al aprobar"));
    } finally {
      setActionLoading(null);
    }
  };

  const handleCancel = async (id: string) => {
    try {
      setActionLoading(id);
      const res = await apiFetch(`/api/master/purchase-orders/${id}/cancel`, { method: "POST" });
      const raw = await res.json();
      if (!res.ok) throw new Error(raw.error?.message ?? raw.message ?? "Error al cancelar");
      toast.success("Pedido cancelado");
      setConfirmCancelId(null);
      if (selectedOrderId === id) setSelectedOrderId(null);
      await fetchOrders();
    } catch (error) {
      toast.error(getErrorMessage(error, "Error al cancelar"));
    } finally {
      setActionLoading(null);
    }
  };

  const addLine = () => setFormLines([...formLines, { productId: "", quantity: "1", unitCostBeforeTax: "0", taxRate: "15" }]);
  const removeLine = (idx: number) => setFormLines(formLines.filter((_, i) => i !== idx));
  const updateLine = (idx: number, field: keyof PurchaseOrderLineForm, value: string) => {
    const updated = [...formLines];
    updated[idx] = { ...updated[idx], [field]: value };
    setFormLines(updated);
  };

  const formSubtotalBeforeTax = formLines.reduce((acc, l) => acc + (parseFloat(l.quantity) || 0) * (parseFloat(l.unitCostBeforeTax) || 0), 0);
  const formTaxAmount = formLines.reduce((acc, l) => {
    const unitCostBeforeTax = parseFloat(l.unitCostBeforeTax) || 0;
    const taxRate = parseFloat(l.taxRate) || 0;
    return acc + (parseFloat(l.quantity) || 0) * unitCostBeforeTax * (taxRate / 100);
  }, 0);
  const formTotalPaid = formSubtotalBeforeTax + formTaxAmount + (parseFloat(freightAmount) || 0) + (parseFloat(otherChargesAmount) || 0) - (parseFloat(globalDiscountAmount) || 0);
  const filteredSuppliers = suppliers.filter((supplier) => {
    const q = supplierQuery.trim().toLowerCase();
    if (!q) return true;
    return [supplier.name, supplier.commercialName, supplier.ruc, supplier.phone, supplier.contactName]
      .some((value) => value?.toLowerCase().includes(q));
  });
  const selectedSupplier = suppliers.find((supplier) => supplier.id === formSupplierId) ?? null;
  const estimatedFinalUnitCosts = useMemo(
    () => estimateFinalUnitCosts(formLines, parseFloat(freightAmount) || 0, parseFloat(otherChargesAmount) || 0, parseFloat(globalDiscountAmount) || 0, purchaseTaxTreatment),
    [formLines, freightAmount, otherChargesAmount, globalDiscountAmount, purchaseTaxTreatment],
  );

  // Fase B4: filtros de lista — todo client-side (el endpoint de lista no soporta querystring adicional)
  const scopedOrders = useMemo(() => {
    return orders.filter((o) => {
      if (branchFilter && o.branch.id !== branchFilter) return false;
      if (!withinDateRange(o.date, dateRange)) return false;
      const q = searchQuery.trim().toLowerCase();
      if (q) {
        const matchesNumber = o.orderNumber.toLowerCase().includes(q);
        const matchesSupplier = ((o.supplierRef?.name ?? o.supplierNameSnapshot ?? o.supplier) || "").toLowerCase().includes(q);
        if (!matchesNumber && !matchesSupplier) return false;
      }
      return true;
    });
  }, [orders, branchFilter, dateRange, searchQuery]);

  const inView = useCallback((o: PurchaseOrder, v: OrderView) => {
    const pay = payByOrder[o.id];
    const owes = (pay?.balance ?? 0) > 0.001;
    switch (v) {
      case "": case "SUPPLIERS": return true;
      case "OWE": return owes;
      case "OVERDUE": return owes && !!pay?.daysOverdue;
      case "PAID": return (pay?.debt ?? 0) > 0 && !owes;
      case "TO_RECEIVE": return o.status === "APPROVED";
      default: return o.status === v;
    }
  }, [payByOrder]);

  const summary = useMemo(() => {
    const sum = (v: OrderView, pick: (p: PurchaseOrderPayable) => number) =>
      scopedOrders.filter((o) => inView(o, v)).reduce((s, o) => s + (payByOrder[o.id] ? pick(payByOrder[o.id]) : 0), 0);
    const count = (v: OrderView) => scopedOrders.filter((o) => inView(o, v)).length;
    return {
      counts: Object.fromEntries(VIEW_TABS.map(([v]) => [v, count(v)])) as Record<OrderView, number>,
      owed: sum("OWE", (p) => p.balance),
      overdue: sum("OVERDUE", (p) => p.balance),
      paid: sum("PAID", (p) => p.paid),
    };
  }, [scopedOrders, payByOrder, inView]);

  const filteredOrders = useMemo(() => scopedOrders.filter((o) => inView(o, view)), [scopedOrders, view, inView]);

  return (
    <section className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[1.1875rem] font-bold tracking-[-0.02em] text-[var(--color-text)]">Pedidos de Compra</h1>
          <p className="text-[0.78rem] text-[var(--color-text-muted)]">Crear, aprobar pedidos y recibir mercadería al inventario.</p>
        </div>
        <button
          onClick={openCreate}
          className="flex items-center gap-2 rounded-lg bg-[var(--btn-master-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)] transition-colors"
        >
          <Plus className="h-4 w-4" />
          Nuevo pedido
        </button>
      </div>

      {/* Error Banner */}
      {error && (
        <div className="rounded-lg border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] px-4 py-3 text-sm text-[var(--color-danger-700)] flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 flex-shrink-0" /> {error}
          <button onClick={() => setError(null)} className="ml-auto text-[var(--color-danger-600)] hover:text-[var(--color-danger-700)]"><X className="h-4 w-4" /></button>
        </div>
      )}

      {/* Lo que debo, de un vistazo: cada cuadro abre su lista. */}
      <div className="hm-kpi-grid">
        <button type="button" onClick={() => setView("OWE")} className={`hm-kpi-tile text-left ${summary.owed > 0 ? "hm-kpi-tile-alert" : ""}`}>
          <span className="text-xs font-semibold text-[var(--color-text-muted)]">Debo a proveedores</span>
          <b className="hm-num-lg block text-[var(--color-warning-700)]">{money(summary.owed)}</b>
          <span className="text-xs text-[var(--color-text-muted)]">{summary.counts.OWE} pedidos sin pagar</span>
        </button>
        <button type="button" onClick={() => setView("OVERDUE")} className="hm-kpi-tile text-left" style={summary.overdue > 0 ? { borderColor: "var(--color-danger-300)" } : undefined}>
          <span className="text-xs font-semibold text-[var(--color-text-muted)]">Vencido</span>
          <b className={`hm-num-lg block ${summary.overdue > 0 ? "text-[var(--color-danger-700)]" : "text-[var(--color-text)]"}`}>{money(summary.overdue)}</b>
          <span className="text-xs text-[var(--color-text-muted)]">{summary.counts.OVERDUE ? `${summary.counts.OVERDUE} pasados del plazo` : "Nada vencido"}</span>
        </button>
        <button type="button" onClick={() => setView("PAID")} className="hm-kpi-tile hm-kpi-tile-ok text-left">
          <span className="text-xs font-semibold text-[var(--color-text-muted)]">Pagados y entregados</span>
          <b className="hm-num-lg block text-[var(--color-success-700)]">{summary.counts.PAID}</b>
          <span className="text-xs text-[var(--color-text-muted)]">{money(summary.paid)} pagado</span>
        </button>
        <button type="button" onClick={() => setView("TO_RECEIVE")} className="hm-kpi-tile text-left">
          <span className="text-xs font-semibold text-[var(--color-text-muted)]">Por recibir</span>
          <b className="hm-num-lg block text-[var(--color-text)]">{summary.counts.TO_RECEIVE}</b>
          <span className="text-xs text-[var(--color-text-muted)]">aprobados, falta que lleguen</span>
        </button>
      </div>

      {/* Vistas y filtros: búsqueda, sucursal, rango de fecha */}
      <div className="flex flex-wrap items-center gap-2">
        {VIEW_TABS.map(([v, label]) => (
          <button key={v} type="button" className="hm-kpi-filter" data-active={view === v} onClick={() => setView(v)}>
            {v === "SUPPLIERS" ? <Landmark className="h-3.5 w-3.5" /> : <b>{summary.counts[v]}</b>} {label}
          </button>
        ))}

        <div className="relative min-w-[200px] flex-1">
          <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--color-text-soft)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar por número o proveedor..."
            className="hm-input w-full rounded-lg pl-8 text-sm"
          />
        </div>

        <select value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)} className="hm-input rounded-lg text-sm" aria-label="Filtrar por sucursal">
          <option value="">Todas las sucursales</option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>{b.code} · {b.name}</option>
          ))}
        </select>

        <div className="flex gap-1">
          {([["", "Todo"], ["today", "Hoy"], ["7d", "7 días"], ["30d", "30 días"]] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              onClick={() => setDateRange(value)}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                dateRange === value
                  ? "border-[var(--color-master-600)] bg-[var(--color-master-50)] text-[var(--color-master-700)]"
                  : "border-[var(--color-border)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {view === "SUPPLIERS" && <PayablesPanel />}

      {/* Orders Table */}
      {view === "SUPPLIERS" ? null : loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-6 w-6 animate-spin text-[var(--color-master-500)]" />
          <span className="ml-2 text-sm text-[var(--color-text-muted)]">Cargando pedidos...</span>
        </div>
      ) : filteredOrders.length === 0 ? (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-8 text-center">
          <FileText className="h-12 w-12 mx-auto text-[var(--color-text-muted)] mb-3" />
          <p className="text-[var(--color-text-muted)]">{orders.length === 0 ? "No hay pedidos de compra." : "No hay pedidos que coincidan con los filtros."}</p>
        </div>
      ) : (
        <div className="rounded-xl border border-[var(--color-border-strong)] overflow-hidden shadow-sm">
          <div className="flex items-center justify-between border-b border-[var(--color-border)] bg-[var(--color-surface-muted)] px-4 py-2.5">
            <span className="text-sm font-semibold text-[var(--color-text)]">Pedidos</span>
            <span className="text-xs text-[var(--color-text-muted)]">{filteredOrders.length} de {orders.length}</span>
          </div>
          <table className="hm-sheet-table">
            <thead>
              <tr>
                <th>Pedido</th>
                <th>Fecha</th>
                <th>Proveedor</th>
                <th>Sucursal</th>
                <th>Estado</th>
                <th className="hm-num">Total</th>
                <th>Pago</th>
                <th className="text-center">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {filteredOrders.map((order) => (
                <tr
                  key={order.id}
                  className={`cursor-pointer ${selectedOrderId === order.id ? "bg-[var(--color-master-50)]" : ""}`}
                  onClick={() => setSelectedOrderId(order.id)}
                >
                  <td className="font-mono text-xs font-bold text-[var(--color-text)]">
                    {order.orderNumber}
                  </td>
                  <td className="hm-num">{fmtDate(order.date)}</td>
                  <td className="text-[var(--color-text)]">{(order.supplierRef?.name ?? order.supplierNameSnapshot ?? order.supplier) || <span className="text-[var(--color-text-muted)]">—</span>}</td>
                  <td>
                    <span className="inline-flex items-center justify-center rounded-lg bg-[var(--color-master-50)] px-2 py-0.5 text-xs font-bold text-[var(--color-master-700)]">
                      {order.branch.code}
                    </span>
                  </td>
                  <td><StatusBadge status={order.status} receptionState={order.receptionState} /></td>
                  <td className="hm-num font-semibold text-[var(--color-text)]">
                    {money(order.total)}
                  </td>
                  <td className="text-xs">
                    {(payByOrder[order.id]?.balance ?? 0) > 0.001 ? (
                      <span className={payByOrder[order.id].daysOverdue ? "font-semibold text-[var(--color-danger-700)]" : "font-semibold text-[var(--color-warning-700)]"}>
                        Debo {money(payByOrder[order.id].balance)}
                        <span className="block font-normal text-[var(--color-text-muted)]">
                          {payByOrder[order.id].daysOverdue ? `vencido hace ${payByOrder[order.id].daysOverdue} d` : payByOrder[order.id].dueDate ? `vence ${fmtDate(payByOrder[order.id].dueDate!)}` : "sin fecha"}
                        </span>
                      </span>
                    ) : (payByOrder[order.id]?.debt ?? 0) > 0 ? (
                      <span className="hm-badge hm-badge-success">Pagado</span>
                    ) : (
                      <span className="text-[var(--color-text-muted)]">—</span>
                    )}
                  </td>
                  <td className="text-center" onClick={(e) => e.stopPropagation()}>
                    {confirmApproveId === order.id ? (
                      <div className="flex items-center justify-center gap-1">
                        <button onClick={() => handleApprove(order.id)} disabled={actionLoading === order.id} className="hm-icon-btn text-[var(--color-success-700)]" title="Confirmar aprobación">
                          {actionLoading === order.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle className="h-4 w-4" />}
                        </button>
                        <button onClick={() => setConfirmApproveId(null)} className="hm-icon-btn" title="Cancelar"><X className="h-4 w-4" /></button>
                      </div>
                    ) : confirmCancelId === order.id ? (
                      <div className="flex items-center justify-center gap-1">
                        <button onClick={() => handleCancel(order.id)} disabled={actionLoading === order.id} className="hm-icon-btn hm-icon-btn-danger" title="Confirmar cancelación">
                          {actionLoading === order.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <Ban className="h-4 w-4" />}
                        </button>
                        <button onClick={() => setConfirmCancelId(null)} className="hm-icon-btn" title="Volver"><X className="h-4 w-4" /></button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-center gap-1">
                        <button onClick={() => setSelectedOrderId(order.id)} className="hm-icon-btn" title="Ver detalle">
                          <Eye className="h-4 w-4" />
                        </button>
                        {order.status === "DRAFT" && (
                          <>
                            <button onClick={() => setConfirmApproveId(order.id)} className="hm-icon-btn text-[var(--color-success-700)]" title="Aprobar">
                              <CheckCircle className="h-4 w-4" />
                            </button>
                            <button onClick={() => setConfirmCancelId(order.id)} className="hm-icon-btn hm-icon-btn-danger" title="Cancelar">
                              <Ban className="h-4 w-4" />
                            </button>
                          </>
                        )}
                        {order.status === "APPROVED" && (
                          <button onClick={() => openReceiveModal(order.id)} disabled={actionLoading === order.id} className="hm-icon-btn text-[var(--color-info-700)]" title="Recibir inventario">
                            {actionLoading === order.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageCheck className="h-4 w-4" />}
                          </button>
                        )}
                        {(order.status === "APPROVED" || order.status === "RECEIVED") && (
                          <button onClick={() => handlePrint(order.id)} className="hm-icon-btn" title="Imprimir recepción">
                            <Printer className="h-4 w-4" />
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Detail Drawer (Fase C4) */}
      {selectedOrderId && (
        <>
          <div className="fixed inset-0 z-40 bg-[rgb(28_25_23/0.45)] transition-opacity duration-200" onClick={() => setSelectedOrderId(null)} aria-hidden="true" />
          <aside
            className="fixed bottom-0 right-0 top-0 z-50 flex w-[min(720px,100vw)] flex-col border-l border-[var(--color-border-strong)] bg-[var(--color-surface)] shadow-[var(--shadow-modal)] transition-transform duration-300 motion-reduce:transition-none"
            style={{ transitionTimingFunction: "var(--ease-drawer)" }}
            role="dialog"
            aria-modal="true"
            aria-label={selectedOrderDetail ? `Pedido ${selectedOrderDetail.orderNumber}` : "Detalle de pedido"}
          >
            <div className="flex items-center gap-3 border-b border-[var(--color-border)] px-5 pb-4 pt-5">
              <ReceiptText className="h-5 w-5 text-[var(--color-text-muted)]" />
              <div className="min-w-0">
                <h2 className="truncate text-[1.0625rem] font-bold tracking-tight text-[var(--color-text)]">
                  Pedido {selectedOrderDetail?.orderNumber ?? "…"}
                </h2>
                {selectedOrderDetail && <StatusBadge status={selectedOrderDetail.status} receptionState={selectedOrderDetail.receptionState} />}
              </div>
              <button onClick={() => setSelectedOrderId(null)} className="hm-icon-btn ml-auto" aria-label="Cerrar detalle"><X className="h-4 w-4" /></button>
            </div>

            <div className="flex-1 overflow-y-auto px-5 py-5">
              {detailLoading && !selectedOrderDetail ? (
                <div className="flex items-center justify-center py-12">
                  <Loader2 className="h-5 w-5 animate-spin text-[var(--color-master-500)]" />
                </div>
              ) : selectedOrderDetail ? (
                <>
                  {/* Resumen */}
                  <section className="mb-6">
                    <h4 className="hm-section-rule mb-2.5">Resumen</h4>
                    <div className="space-y-1.5 text-[0.8125rem]">
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-[var(--color-text-secondary)]"><Truck className="h-3.5 w-3.5" />Proveedor</span>
                        <span className="font-medium text-[var(--color-text)]">{(selectedOrderDetail.supplierRef?.name ?? selectedOrderDetail.supplierNameSnapshot ?? selectedOrderDetail.supplier) || "—"}</span>
                      </div>
                      {selectedOrderDetail.supplierRef?.phone && (
                        <div className="flex items-center justify-between">
                          <span className="text-[var(--color-text-secondary)]">Teléfono</span>
                          <span className="text-[var(--color-text)]">{selectedOrderDetail.supplierRef.phone}</span>
                        </div>
                      )}
                      {selectedOrderDetail.supplierRef?.ruc && (
                        <div className="flex items-center justify-between">
                          <span className="text-[var(--color-text-secondary)]">RUC</span>
                          <span className="text-[var(--color-text)]">{selectedOrderDetail.supplierRef.ruc}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1.5 text-[var(--color-text-secondary)]"><Building2 className="h-3.5 w-3.5" />Sucursal</span>
                        <span className="font-medium text-[var(--color-text)]">{selectedOrderDetail.branch.code} — {selectedOrderDetail.branch.name}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--color-text-secondary)]">Creado por</span>
                        <span className="text-[var(--color-text)]">{selectedOrderDetail.createdBy.fullName || selectedOrderDetail.createdBy.username} · {fmtDateTime(selectedOrderDetail.createdAt)}</span>
                      </div>
                    </div>

                    <div className="mt-3 rounded-lg bg-[var(--color-surface-muted)] p-3 text-[0.8125rem]">
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--color-text-secondary)]">Modo IVA</span>
                        <span className="text-[var(--color-text)]">{selectedOrderDetail.purchaseTaxTreatment === "SEPARATE_CREDIT" ? "Crédito fiscal" : "Incluido en costo"}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--color-text-secondary)]">Subtotal sin IVA</span>
                        <span className="hm-num text-[var(--color-text)]">{money(selectedOrderDetail.subtotalBeforeTax ?? 0)}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--color-text-secondary)]">IVA</span>
                        <span className="hm-num text-[var(--color-text)]">{money(selectedOrderDetail.taxAmount ?? 0)}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--color-text-secondary)]">Flete / otros</span>
                        <span className="hm-num text-[var(--color-text)]">{money(Number(selectedOrderDetail.freightAmount ?? 0) + Number(selectedOrderDetail.otherChargesAmount ?? 0))}</span>
                      </div>
                      <div className="flex items-center justify-between">
                        <span className="text-[var(--color-text-secondary)]">Descuento</span>
                        <span className="hm-num text-[var(--color-danger-600)]">{money(selectedOrderDetail.globalDiscountAmount ?? 0)}</span>
                      </div>
                      <div className="mt-2 flex items-center justify-between border-t border-[var(--color-border)] pt-2">
                        <span className="font-semibold text-[var(--color-text-secondary)]">Total</span>
                        <span className="hm-num text-[1.125rem] font-extrabold text-[var(--color-text)]">{money(selectedOrderDetail.total)}</span>
                      </div>
                    </div>
                  </section>

                  <PayableStatusPanel
                    purchaseOrderId={selectedOrderDetail.id}
                    payable={selectedOrderDetail.payable}
                    supplierName={(selectedOrderDetail.supplierRef?.name ?? selectedOrderDetail.supplierNameSnapshot ?? selectedOrderDetail.supplier) || ""}
                    onPaymentRecorded={() => loadDetail(selectedOrderDetail.id)}
                  />

                  {/* Líneas */}
                  <section className="mb-6">
                    <h4 className="hm-section-rule mb-2.5">Líneas</h4>
                    <table className="hm-sheet-table">
                      <thead>
                        <tr>
                          <th>Producto</th>
                          <th className="hm-num">Cant.</th>
                          <th className="hm-num">Recibida</th>
                          <th className="hm-num">Pendiente</th>
                          <th className="hm-num">Costo final</th>
                          <th className="hm-num">Subtotal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedOrderDetail.lines.map((line, i) => (
                          <tr key={line.id ?? i}>
                            <td>
                              <span className="font-medium text-[var(--color-text)]">{line.product.name}</span>
                              <span className="ml-1.5 font-mono text-[0.68rem] text-[var(--color-text-muted)]">{line.product.sku}</span>
                            </td>
                            <td className="hm-num">{qty(line.quantity)}</td>
                            <td className="hm-num">{qty(line.receivedQuantity ?? 0)}</td>
                            <td className={`hm-num ${(line.pendingQuantity ?? 0) > 0 ? "text-[var(--color-warning-700)]" : ""}`}>{qty(line.pendingQuantity ?? 0)}</td>
                            <td className="hm-num">{money(line.finalUnitCost ?? line.unitCost)}</td>
                            <td className="hm-num font-semibold text-[var(--color-text)]">{money(line.subtotal)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </section>

                  {/* Notas */}
                  {selectedOrderDetail.notes && (
                    <section className="mb-6">
                      <h4 className="hm-section-rule mb-2.5">Notas</h4>
                      <p className="rounded-lg bg-[var(--color-surface-muted)] p-3 text-[0.8125rem] text-[var(--color-text-secondary)]">{selectedOrderDetail.notes}</p>
                    </section>
                  )}

                  {/* Acciones */}
                  <section>
                    <h4 className="hm-section-rule mb-2.5">Acciones</h4>

                    {confirmApproveId === selectedOrderDetail.id ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-info-200)] bg-[var(--color-info-50)] px-3 py-2 text-sm">
                        <AlertTriangle className="h-4 w-4 flex-shrink-0 text-[var(--color-info-700)]" />
                        <span className="text-[var(--color-info-700)]">¿Aprobar este pedido? El inventario se recibirá en un paso separado.</span>
                        <button onClick={() => handleApprove(selectedOrderDetail.id)} disabled={actionLoading === selectedOrderDetail.id} className="ml-auto rounded-lg bg-[var(--btn-success-bg)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--btn-success-hover)] disabled:opacity-50">
                          Confirmar
                        </button>
                        <button onClick={() => setConfirmApproveId(null)} className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">
                          Cancelar
                        </button>
                      </div>
                    ) : confirmCancelId === selectedOrderDetail.id ? (
                      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] px-3 py-2 text-sm">
                        <AlertTriangle className="h-4 w-4 flex-shrink-0 text-[var(--color-danger-700)]" />
                        <span className="text-[var(--color-danger-700)]">¿Cancelar este pedido? Esta acción no se puede deshacer.</span>
                        <button onClick={() => handleCancel(selectedOrderDetail.id)} disabled={actionLoading === selectedOrderDetail.id} className="ml-auto rounded-lg bg-[var(--btn-danger-bg)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--btn-danger-hover)] disabled:opacity-50">
                          Confirmar
                        </button>
                        <button onClick={() => setConfirmCancelId(null)} className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">
                          Cancelar
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {selectedOrderDetail.status === "DRAFT" && (
                          <button onClick={() => setConfirmApproveId(selectedOrderDetail.id)} className="flex items-center gap-2 rounded-lg bg-[var(--btn-success-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-success-hover)]">
                            <CheckCircle className="h-4 w-4" /> Aprobar
                          </button>
                        )}
                        {selectedOrderDetail.status === "APPROVED" && (
                          <button
                            onClick={() => openReceiveModal(selectedOrderDetail.id)}
                            disabled={actionLoading === selectedOrderDetail.id}
                            className="flex items-center gap-2 rounded-lg bg-[var(--btn-primary-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-primary-hover)] disabled:opacity-50"
                          >
                            {actionLoading === selectedOrderDetail.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <PackageCheck className="h-4 w-4" />} Recibir
                          </button>
                        )}
                        {(selectedOrderDetail.status === "APPROVED" || selectedOrderDetail.status === "RECEIVED") && (
                          <button onClick={() => handlePrint(selectedOrderDetail.id)} className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] px-4 py-2 text-sm font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">
                            <Printer className="h-4 w-4" /> Imprimir
                          </button>
                        )}
                        {selectedOrderDetail.status === "DRAFT" && (
                          <button onClick={() => setConfirmCancelId(selectedOrderDetail.id)} className="ml-auto flex items-center gap-2 rounded-lg border border-[var(--color-danger-200)] px-4 py-2 text-sm font-semibold text-[var(--color-danger-600)] hover:bg-[var(--color-danger-50)]">
                            <Ban className="h-4 w-4" /> Cancelar
                          </button>
                        )}
                      </div>
                    )}
                  </section>
                </>
              ) : null}
            </div>
          </aside>
        </>
      )}

      {/* Receive Modal (Fase B1) */}
      {receiveOrder && (
        <ReceivePurchaseOrderModal
          order={receiveOrder}
          branches={branches}
          onClose={() => setReceiveOrder(null)}
          onSubmitted={async () => {
            await fetchOrders();
            if (selectedOrderId === receiveOrder.id) await loadDetail(receiveOrder.id);
          }}
        />
      )}

      {/* Create Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgb(28_25_23/0.45)] p-4">
          <div className="w-full max-w-6xl max-h-[92vh] overflow-y-auto rounded-xl bg-[var(--color-surface)] border border-[var(--color-border-strong)] shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between border-b border-[var(--color-border)] px-6 py-4">
              <div>
                <h2 className="flex items-center gap-2 text-lg font-bold text-[var(--color-text)]"><ShoppingCart className="h-5 w-5" /> Crear pedido de compra</h2>
                <p className="text-xs text-[var(--color-text-muted)]">Compra a proveedor para recepcion futura de inventario.</p>
              </div>
              <button onClick={() => setShowModal(false)} className="hm-icon-btn"><X className="h-5 w-5" /></button>
            </div>
            <div className="p-6 space-y-5">
            <div className="hm-alert hm-alert-warning">
              <AlertTriangle className="h-4 w-4 flex-shrink-0" />
              Para inventario existente inicial, usa Existencias / Carga inicial. No crees pedidos falsos.
            </div>

            <div className="flex gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-muted)] p-1 text-sm font-semibold">
              <button type="button" onClick={() => setCreateMode("SINGLE")} className={`flex-1 rounded-lg px-3 py-2 ${createMode === "SINGLE" ? "bg-[var(--btn-master-bg)] text-white" : "text-[var(--color-text-secondary)]"}`}>Una sucursal</button>
              <button type="button" onClick={() => setCreateMode("MULTI")} className={`flex-1 rounded-lg px-3 py-2 ${createMode === "MULTI" ? "bg-[var(--btn-master-bg)] text-white" : "text-[var(--color-text-secondary)]"}`}>Varias sucursales</button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {createMode === "SINGLE" && (
                <div>
                  <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">Sucursal Destino</label>
                  <select
                    value={formBranchId}
                    onChange={(e) => setFormBranchId(e.target.value)}
                    className="hm-input w-full rounded-lg text-sm"
                  >
                    <option value="">Seleccionar...</option>
                    {branches.map((b) => (
                      <option key={b.id} value={b.id}>{b.code} — {b.name}</option>
                    ))}
                  </select>
                </div>
              )}
              {createMode === "MULTI" && (
                <div>
                  <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">Fecha esperada (opcional)</label>
                  <input type="date" value={multiExpectedDate} onChange={(e) => setMultiExpectedDate(e.target.value)} className="hm-input w-full rounded-lg text-sm" />
                </div>
              )}
              <div>
                <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">Proveedor</label>
                <div className="flex gap-2">
                  <select
                    value={formSupplierId}
                    onChange={(e) => {
                      const supplier = suppliers.find((item) => item.id === e.target.value) ?? null;
                      setFormSupplierId(e.target.value);
                      setFormSupplier(supplier?.name ?? "");
                    }}
                    className="hm-input min-w-0 flex-1 rounded-lg text-sm"
                  >
                    <option value="">Sin proveedor registrado</option>
                    {filteredSuppliers.map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>{supplier.name}{supplier.ruc ? ` · ${supplier.ruc}` : ""}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setShowSupplierQuickCreate((value) => !value)}
                    className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-sm font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]"
                    title="Registrar proveedor"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>
                <input
                  type="search"
                  value={supplierQuery}
                  onChange={(e) => setSupplierQuery(e.target.value)}
                  placeholder="Buscar proveedor por nombre, RUC o teléfono"
                  className="hm-input mt-2 w-full rounded-lg text-sm"
                />
              </div>
            </div>

            {selectedSupplier && (
              <div className="grid grid-cols-1 gap-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-alt)] p-3 text-xs md:grid-cols-4">
                <div><span className="font-bold text-[var(--color-text-secondary)]">Contacto</span><p>{selectedSupplier.contactName || selectedSupplier.phone || "—"}</p></div>
                <div><span className="font-bold text-[var(--color-text-secondary)]">RUC</span><p>{selectedSupplier.ruc || "—"}</p></div>
                <div><span className="font-bold text-[var(--color-text-secondary)]">Banco</span><p>{selectedSupplier.bankName || "—"}</p></div>
                <div><span className="font-bold text-[var(--color-text-secondary)]">Cuenta / plazo</span><p>{selectedSupplier.bankAccountNumber || selectedSupplier.paymentTerms || "—"}</p></div>
              </div>
            )}

            {showSupplierQuickCreate && (
              <div className="rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface-alt)] p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--color-text)]">Registrar proveedor</h3>
                  <button type="button" onClick={() => setShowSupplierQuickCreate(false)} className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]"><X className="h-4 w-4" /></button>
                </div>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                  {([
                    ["name", "Nombre"],
                    ["ruc", "RUC"],
                    ["phone", "Teléfono"],
                    ["email", "Email"],
                    ["contactName", "Contacto"],
                    ["bankName", "Banco"],
                    ["bankAccountNumber", "Cuenta bancaria"],
                    ["accountHolder", "Titular"],
                    ["paymentTerms", "Plazo de pago"],
                    ["paymentTermDays", "Días de crédito"],
                  ] as const).map(([field, label]) => (
                    <label key={field} className="text-xs font-medium text-[var(--color-text-secondary)]">
                      {label}
                      <input
                        type={field === "paymentTermDays" ? "number" : "text"}
                        min={field === "paymentTermDays" ? 0 : undefined}
                        value={supplierDraft[field]}
                        onChange={(e) => setSupplierDraft((draft) => ({ ...draft, [field]: e.target.value }))}
                        className="hm-input mt-1 w-full rounded-lg text-sm"
                      />
                    </label>
                  ))}
                </div>
                <div className="mt-3 flex justify-end">
                  <button
                    type="button"
                    onClick={handleQuickCreateSupplier}
                    disabled={actionLoading === "supplier"}
                    className="flex items-center gap-2 rounded-lg bg-[var(--btn-master-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)] disabled:opacity-50"
                  >
                    {actionLoading === "supplier" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                    Guardar proveedor
                  </button>
                </div>
              </div>
            )}

            <div>
              <label className="block text-sm font-medium text-[var(--color-text-secondary)] mb-1">Notas</label>
              <textarea
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                rows={2}
                className="hm-input w-full rounded-lg text-sm"
              />
            </div>

            {createMode === "SINGLE" && (
            <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-alt)] p-4 space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
                <DollarSign className="h-4 w-4" /> Configuracion de costos
              </div>
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <label className="text-sm font-medium text-[var(--color-text-secondary)] md:col-span-2">
                  Modo IVA
                  <select
                    value={purchaseTaxTreatment}
                    onChange={(e) => setPurchaseTaxTreatment(e.target.value as "INCLUDE_IN_COST" | "SEPARATE_CREDIT")}
                    className="hm-input mt-1 w-full rounded-lg text-sm"
                  >
                    <option value="INCLUDE_IN_COST">Incluir IVA en costo del producto</option>
                    <option value="SEPARATE_CREDIT">Separar IVA como credito fiscal</option>
                  </select>
                </label>
                <label className="text-sm font-medium text-[var(--color-text-secondary)]">
                  Flete
                  <input type="number" min="0" step="0.01" value={freightAmount} onChange={(e) => setFreightAmount(e.target.value)} className="hm-input mt-1 w-full rounded-lg text-sm" />
                </label>
                <label className="text-sm font-medium text-[var(--color-text-secondary)]">
                  Otros cargos
                  <input type="number" min="0" step="0.01" value={otherChargesAmount} onChange={(e) => setOtherChargesAmount(e.target.value)} className="hm-input mt-1 w-full rounded-lg text-sm" />
                </label>
                <label className="text-sm font-medium text-[var(--color-text-secondary)]">
                  Descuento global
                  <input type="number" min="0" step="0.01" value={globalDiscountAmount} onChange={(e) => setGlobalDiscountAmount(e.target.value)} className="hm-input mt-1 w-full rounded-lg text-sm" />
                </label>
              </div>
              <p className="text-xs text-[var(--color-text-muted)]">
                El flete y otros cargos se distribuyen entre lineas para calcular costo aterrizado. El modo por defecto incluye el IVA de compra en el costo real del producto.
              </p>
            </div>
            )}

            {createMode === "SINGLE" && (
            <div
              className="sticky top-0 z-10 grid gap-2 rounded-xl border border-[var(--color-border-strong)] p-3 shadow-sm backdrop-blur md:grid-cols-6"
              style={{ background: "color-mix(in srgb, var(--color-surface) 92%, transparent)" }}
            >
              <div className="text-xs"><span className="text-[var(--color-text-muted)]">Lineas</span><p className="hm-num font-bold">{formLines.filter((line) => line.productId).length}</p></div>
              <div className="text-xs"><span className="text-[var(--color-text-muted)]">Subtotal</span><p className="hm-num font-bold">{money(formSubtotalBeforeTax)}</p></div>
              <div className="text-xs"><span className="text-[var(--color-text-muted)]">IVA</span><p className="hm-num font-bold">{money(formTaxAmount)}</p></div>
              <div className="text-xs"><span className="text-[var(--color-text-muted)]">Cargos</span><p className="hm-num font-bold">{money((parseFloat(freightAmount) || 0) + (parseFloat(otherChargesAmount) || 0))}</p></div>
              <div className="text-xs"><span className="text-[var(--color-text-muted)]">Descuento</span><p className="hm-num font-bold text-[var(--color-danger-600)]">{money(parseFloat(globalDiscountAmount) || 0)}</p></div>
              <div className="text-xs"><span className="text-[var(--color-text-muted)]">Total estimado</span><p className="hm-num text-base font-extrabold">{money(formTotalPaid)}</p></div>
            </div>
            )}

            {/* Lines */}
            {createMode === "SINGLE" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-[var(--color-text)]">Líneas del Pedido</h3>
                <button
                  onClick={addLine}
                  className="flex items-center gap-1 text-xs font-medium text-[var(--color-master-700)] hover:text-[var(--color-master-700)]"
                >
                  <Plus className="h-3.5 w-3.5" /> Agregar línea
                </button>
              </div>

              {formLines.map((line, idx) => {
                const selectedProduct = selectedProducts[line.productId] ?? null;
                const usedElsewhere = !!line.productId && formLines.filter((l) => l.productId === line.productId).length > 1;
                const lineSubtotal = (parseFloat(line.quantity) || 0) * (parseFloat(line.unitCostBeforeTax) || 0);
                return (
                  <div key={idx} className="grid grid-cols-1 gap-2 rounded-lg border border-[var(--color-border)] p-3 md:grid-cols-12 md:items-end md:border-0 md:p-0">
                    <div className="md:col-span-4">
                      {idx === 0 && <label className="block text-xs text-[var(--color-text-muted)] mb-1">Producto</label>}
                      <ProductCombobox value={selectedProduct} onSelect={(p) => { setSelectedProducts((prev) => ({ ...prev, [p.id]: p })); updateLine(idx, "productId", p.id); }} />
                      {selectedProduct && <p className="mt-1 text-[0.68rem] text-[var(--color-text-muted)]">Unidad: {selectedProduct.unit}</p>}
                      {usedElsewhere && <p className="mt-1 text-[0.68rem] text-[var(--color-warning-700)]">Este producto ya está en otra línea.</p>}
                    </div>
                    <div className="md:col-span-2">
                      {idx === 0 && <label className="block text-xs text-[var(--color-text-muted)] mb-1">Cantidad</label>}
                      <input
                        type="number"
                        min="1"
                        value={line.quantity}
                        onChange={(e) => updateLine(idx, "quantity", e.target.value)}
                        className="hm-input w-full rounded-lg text-sm"
                      />
                    </div>
                    <div className="md:col-span-2">
                      {idx === 0 && <label className="block text-xs text-[var(--color-text-muted)] mb-1">Costo sin IVA</label>}
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={line.unitCostBeforeTax}
                        onChange={(e) => updateLine(idx, "unitCostBeforeTax", e.target.value)}
                        className="hm-input w-full rounded-lg text-sm"
                      />
                    </div>
                    <div className="md:col-span-1">
                      {idx === 0 && <label className="block text-xs text-[var(--color-text-muted)] mb-1">IVA %</label>}
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={line.taxRate}
                        onChange={(e) => updateLine(idx, "taxRate", e.target.value)}
                        className="hm-input w-full rounded-lg text-sm"
                      />
                    </div>
                    <div className="md:col-span-2 md:text-right">
                      {idx === 0 && <label className="block text-xs text-[var(--color-text-muted)] mb-1">Subtotal</label>}
                      <span className="hm-num block text-sm font-medium text-[var(--color-text)]">{money(lineSubtotal)}</span>
                      <span className="block text-[0.65rem] text-[var(--color-text-muted)]">Costo final unit. estimado: {money(estimatedFinalUnitCosts[idx] ?? 0)}</span>
                    </div>
                    <div className="flex justify-end md:col-span-1 md:justify-center">
                      {formLines.length > 1 && (
                        <button onClick={() => removeLine(idx)} className="hm-icon-btn hm-icon-btn-danger" title="Quitar línea">
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}

              <div className="flex justify-end border-t border-[var(--color-border)] pt-3">
                <div className="text-right text-sm">
                  <p className="text-[var(--color-text-muted)]">Subtotal sin IVA: <span className="hm-num inline-block">{money(formSubtotalBeforeTax)}</span></p>
                  <p className="text-[var(--color-text-muted)]">IVA: <span className="hm-num inline-block">{money(formTaxAmount)}</span></p>
                  <p className="text-lg font-bold text-[var(--color-text)]">Total del pedido: <span className="hm-num inline-block">{money(formTotalPaid)}</span></p>
                </div>
              </div>
            </div>
            )}

            {createMode === "MULTI" && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <button type="button" onClick={() => { setShowTemplateMenu((v) => !v); if (!showTemplateMenu) fetchTemplates(); }} className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">Usar plantilla ▾</button>
                    {showTemplateMenu && (
                      <div className="absolute z-10 mt-1 w-56 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] shadow-[var(--shadow-modal)]">
                        {templates.length === 0 ? (
                          <p className="p-3 text-xs text-[var(--color-text-muted)]">Sin plantillas guardadas.</p>
                        ) : templates.map((t) => (
                          <button key={t.id} type="button" onClick={() => applyTemplate(t.id)} className="block w-full px-3 py-2 text-left text-xs hover:bg-[var(--color-surface-alt)]">{t.name}</button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="relative">
                    <button type="button" onClick={() => { setShowRepeatMenu((v) => !v); if (!showRepeatMenu) fetchGroups(); }} className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">Repetir anterior ▾</button>
                    {showRepeatMenu && (
                      <div className="absolute z-10 mt-1 w-64 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] shadow-[var(--shadow-modal)]">
                        {groups.length === 0 ? (
                          <p className="p-3 text-xs text-[var(--color-text-muted)]">Sin pedidos multisucursal previos.</p>
                        ) : groups.map((g) => (
                          <button key={g.id} type="button" onClick={() => applyRepeatGroup(g.id)} className="block w-full px-3 py-2 text-left text-xs hover:bg-[var(--color-surface-alt)]">{g.code} · {g.supplier?.name ?? "sin proveedor"} · {g.orders.length} pedido(s)</button>
                        ))}
                      </div>
                    )}
                  </div>
                  <button type="button" onClick={() => setSaveTemplateOpen((v) => !v)} className="rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-alt)]">Guardar como plantilla</button>
                </div>
                {saveTemplateOpen && (
                  <div className="flex gap-2">
                    <input value={saveTemplateName} onChange={(e) => setSaveTemplateName(e.target.value)} placeholder="Nombre de la plantilla" className="hm-input flex-1 rounded-lg text-sm" />
                    <button type="button" onClick={saveAsTemplate} className="rounded-lg bg-[var(--btn-master-bg)] px-3 py-2 text-xs font-semibold text-white">Guardar</button>
                  </div>
                )}

                <BranchMatrix
                  kind="PURCHASE"
                  branches={branches}
                  selectedBranchIds={multiBranchIds}
                  onSelectedBranchIdsChange={setMultiBranchIds}
                  storageKey="hammer_matrix_branches_purchase"
                  lines={multiLines}
                  onLinesChange={setMultiLines}
                />

                {multiPreviewOpen && (
                  <div className="rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface-muted)] p-3 text-sm">
                    <p className="mb-2 font-semibold text-[var(--color-text)]">Se crearán {multiBranchIds.length} pedido(s) de compra:</p>
                    <ul className="space-y-1 text-[0.8125rem] text-[var(--color-text-secondary)]">
                      {buildBranchPreviews(multiLines, multiBranchIds, Object.fromEntries(branches.map((b) => [b.id, b.code]))).map((p) => (
                        <li key={p.branchId}>
                          <b>{p.label}</b> {p.linesCount} línea{p.linesCount === 1 ? "" : "s"}{p.amount !== null ? ` · ${money(p.amount)}` : ""}
                          {p.skippedProductNames.length > 0 && <span className="text-[var(--color-text-muted)]"> (sin {p.skippedProductNames.join(", ")})</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
            </div>{/* end p-6 */}

            <div className="flex justify-end gap-3 border-t border-[var(--color-border)] px-6 py-4 bg-[var(--color-surface-alt)]">
              <button
                onClick={() => setShowModal(false)}
                className="flex items-center gap-2 rounded-lg border border-[var(--color-border)] px-5 py-2.5 text-sm font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-surface)] shadow-md hover:shadow-lg transition-all"
              >
                <X className="h-4 w-4" />
                Cancelar
              </button>
              {createMode === "SINGLE" ? (
                <button
                  onClick={handleCreate}
                  disabled={actionLoading === "create"}
                  className="flex items-center gap-2 rounded-lg bg-[var(--btn-master-bg)] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)] shadow-md hover:shadow-lg transition-all disabled:opacity-50"
                >
                  {actionLoading === "create" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShoppingCart className="h-4 w-4" />}
                  Crear Pedido
                </button>
              ) : !multiPreviewOpen ? (
                <button
                  onClick={() => setMultiPreviewOpen(true)}
                  disabled={multiBranchIds.length < 2 || multiLines.length === 0}
                  className="flex items-center gap-2 rounded-lg bg-[var(--btn-master-bg)] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)] shadow-md hover:shadow-lg transition-all disabled:opacity-50"
                >
                  Vista previa
                </button>
              ) : (
                <button
                  onClick={handleMultiCreate}
                  disabled={multiSubmitting}
                  className="flex items-center gap-2 rounded-lg bg-[var(--btn-master-bg)] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)] shadow-md hover:shadow-lg transition-all disabled:opacity-50"
                >
                  {multiSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShoppingCart className="h-4 w-4" />}
                  Confirmar {multiBranchIds.length} pedido(s)
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Parte B.3 — pedidos multisucursal */}
      {groups.length > 0 && (
        <div className="space-y-2">
          <h3 className="hm-section-rule">Pedidos multisucursal</h3>
          <div className="rounded-xl border border-[var(--color-border-strong)] overflow-hidden">
            <table className="hm-sheet-table">
              <thead><tr><th>Grupo</th><th>Proveedor</th><th className="hm-num">Pedidos</th><th>Creado</th><th></th></tr></thead>
              <tbody>
                {groups.map((g) => (
                  <tr key={g.id}>
                    <td className="font-mono text-xs font-bold">{g.code}</td>
                    <td className="text-sm">{g.supplier?.name ?? "—"}</td>
                    <td className="hm-num">{g.orders.length}</td>
                    <td className="text-xs text-[var(--color-text-muted)]">{fmtDateTime(g.createdAt)}</td>
                    <td className="text-center"><button onClick={() => openGroupDetail(g.id)} className="hm-icon-btn" title="Ver detalle"><Eye className="h-4 w-4" /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {selectedGroupId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[rgb(28_25_23/0.45)] p-4" onClick={() => setSelectedGroupId(null)}>
          <div className="w-full max-w-4xl max-h-[90vh] overflow-y-auto rounded-xl bg-[var(--color-surface)] border border-[var(--color-border-strong)] shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-[var(--color-border)] px-5 py-4">
              <h2 className="text-base font-bold text-[var(--color-text)]">Grupo {selectedGroupDetail?.code ?? ""}</h2>
              <button onClick={() => setSelectedGroupId(null)} className="hm-icon-btn"><X className="h-4 w-4" /></button>
            </div>
            <div className="space-y-4 p-5">
              {groupDetailLoading || !selectedGroupDetail ? (
                <div className="flex items-center justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-[var(--color-master-500)]" /></div>
              ) : (
                <>
                  <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
                    <table className="hm-sheet-table">
                      <thead>
                        <tr>
                          <th>Producto</th>
                          {selectedGroupDetail.orders.map((o) => <th key={o.id} className="hm-num">{o.branch.code}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {Array.from(new Map(selectedGroupDetail.orders.flatMap((o) => o.lines).map((l) => [l.productId, l.product])).values()).map((product) => (
                          <tr key={product.id}>
                            <td><span className="font-medium">{product.name}</span> <span className="ml-1 font-mono text-[0.68rem] text-[var(--color-text-muted)]">{product.sku}</span></td>
                            {selectedGroupDetail.orders.map((o) => {
                              const line = o.lines.find((l) => l.productId === product.id);
                              return (
                                <td key={o.id} className="hm-num text-xs">
                                  {line ? <>{qty(line.quantity)}<div className="text-[0.65rem] text-[var(--color-text-muted)]">recib. {qty(line.receivedQuantity ?? 0)} · pend. {qty(line.pendingQuantity ?? 0)}</div></> : "—"}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {selectedGroupDetail.orders.map((o) => (
                      <button key={o.id} onClick={() => { setSelectedGroupId(null); setSelectedOrderId(o.id); }} className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs font-semibold hover:bg-[var(--color-surface-alt)]">
                        {o.branch.code} · {o.orderNumber} <StatusBadge status={o.status} />
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap justify-end gap-2 border-t border-[var(--color-border)] pt-3">
                    <button onClick={handleGroupCancelPending} disabled={groupActionLoading} className="rounded-lg border border-[var(--color-danger-200)] px-4 py-2 text-sm font-semibold text-[var(--color-danger-600)] hover:bg-[var(--color-danger-50)] disabled:opacity-50">Cancelar las pendientes</button>
                    <button onClick={handleGroupApproveAll} disabled={groupActionLoading} className="rounded-lg bg-[var(--btn-success-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-success-hover)] disabled:opacity-50">Aprobar todas</button>
                    <button onClick={() => { setSelectedGroupId(null); openCreate(); setCreateMode("MULTI"); applyRepeatGroup(selectedGroupDetail.id); }} className="rounded-lg bg-[var(--btn-master-bg)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--btn-master-hover)]">Repetir pedido</button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
