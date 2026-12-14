"use client";

import { useCallback, useState } from "react";
import { useOperationalPolling } from "@/lib/realtime/use-operational-polling";
import { apiFetch } from "@/lib/client/api";
import { useSession } from "@/lib/client/session";
import { money as formatMoney, qty2 } from "@/lib/format";

type ApprovalApiError = { ok: false; error: { code: string; message: string } };

/** Fase 4 (prompt-motor-precios-lote-herencia-gobierno.md) — payload de setBranchPriceInBand cuando type === "PRICE_OVERRIDE". */
type PriceOverridePayload = {
  productSku?: string | null;
  productName?: string | null;
  price?: number;
  marginPercent?: number;
  minMarginPercent?: number;
  effectiveCost?: number | null;
};
/** Payload de una solicitud de préstamo (referenceType EMPLOYEE_LOAN). */
type EmployeeLoanPayload = {
  employeeName?: string;
  amount?: number;
  installmentAmount?: number | null;
  installmentFrequency?: "MONTHLY" | "BIWEEKLY" | "ADVANCE";
  activeLoanBalance?: number;
};
/** Payload de una compra de material con caja (referenceType MATERIAL_PURCHASE). */
type MaterialPurchasePayload = {
  productId?: string;
  productName?: string;
  unit?: string;
  quantity?: number;
  unitCost?: number;
  supplierName?: string | null;
  paidFrom?: "CASH_BOX" | "RETAINED";
};
/** Payload de un pedido de crédito para un cliente (referenceType CREDIT_LIMIT). */
type CreditLimitPayload = {
  customerName?: string;
  currentLimit?: number;
  outstanding?: number;
  requestedLimit?: number;
};
/** Precio especial de una línea de venta (referenceType SALE_LINE_PRICE). */
type SaleLinePricePayload = {
  orderNumber?: string;
  quantity?: number;
  currentPrice?: number;
  requestedPrice?: number;
  note?: string;
};
const REFERENCE_LABEL: Record<string, string> = {
  SALE_LINE_PRICE: "Precio especial en una venta",
  CREDIT_LIMIT: "Crédito de cliente",
  EMPLOYEE_LOAN: "Préstamo a empleado",
  MATERIAL_PURCHASE: "Compra de material",
  PRICE_OVERRIDE: "Precio fuera de banda",
  STOCK_ADJUSTMENT: "Ajuste de inventario",
  DISPATCH_OVERRIDE: "Despacho forzado",
  RETAINED_CASH_EXPENSE: "Gasto de caja retenida",
  SaleReturn: "Devolución",
  SaleCancellation: "Anulación de venta",
};
type ApprovalItem = {
  id: string;
  type: string;
  status: string;
  branchId: string;
  reason: string;
  referenceType: string;
  referenceId: string;
  createdAt: string;
  requestedBy: { id: string; username: string; fullName: string };
  branch?: { id: string; code: string; name: string } | null;
  payloadJson?: (PriceOverridePayload & EmployeeLoanPayload & MaterialPurchasePayload & CreditLimitPayload & SaleLinePricePayload) | null;
};

const money = (v: number | null | undefined) => (v === null || v === undefined ? "—" : formatMoney(v));

/** `compact`: versión del Centro de mando — sin encabezado largo y se oculta si no hay nada por aprobar. */
export function ApprovalsQueue({ branchId, compact = false }: { branchId?: string; compact?: boolean }) {
  const sessionState = useSession();
  const currentUserId = sessionState.status === "authenticated" ? sessionState.session.userId : null;
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [message, setMessage] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const query = new URLSearchParams();
    if (branchId) query.set("branchId", branchId);
    const response = await fetch(`/api/approvals?${query.toString()}`);
    const json = (await response.json()) as { data?: ApprovalItem[] } & Partial<ApprovalApiError>;
    if (!response.ok) {
      setMessage(json.error?.message ?? "No se pudo cargar la cola de aprobaciones.");
      return;
    }
    setItems(json.data ?? []);
  }, [branchId]);

  useOperationalPolling({
    task: load,
    intervalMs: 25_000,
    deps: [load],
    onError: () => setMessage("No se pudo cargar la cola de aprobaciones."),
  });

  async function resolve(id: string, decision: "APPROVE" | "REJECT", extra: { resolutionNotes?: string; materialProductId?: string; doneMessage?: string } = {}) {
    setBusyId(id);
    const response = await apiFetch(`/api/approvals/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        decision,
        resolutionNotes: extra.resolutionNotes ?? (decision === "APPROVE" ? "Aprobación operativa registrada." : "Solicitud rechazada por supervisor."),
        ...(extra.materialProductId ? { materialProductId: extra.materialProductId } : {}),
      }),
    });

    const json = (await response.json()) as Partial<ApprovalApiError>;
    if (!response.ok) {
      setMessage(json.error?.message ?? "No se pudo resolver la solicitud.");
      setBusyId(null);
      return;
    }

    setMessage(extra.doneMessage ?? (decision === "APPROVE" ? "Solicitud aprobada." : "Solicitud rechazada."));
    setBusyId(null);
    await load();
  }

  if (compact && items.length === 0 && !message) return null;

  return (
    <section
      className={compact ? "space-y-2 rounded-lg border border-[var(--color-border-strong)] bg-[var(--color-surface)] p-3.5" : "space-y-4"}
      style={compact ? { boxShadow: "var(--shadow-card)" } : undefined}
    >
      {compact ? (
        <p className="text-[12px] font-semibold text-[var(--color-text)]">
          Por aprobar · {items.length} solicitud(es)
        </p>
      ) : (
        <div className="rounded-lg border border-[var(--color-border)] p-3 text-sm bg-[var(--color-surface-muted)]">
          <strong>Cola operativa de aprobaciones</strong>
          <p className="text-[var(--color-text-muted)]">Revisa y resuelve solicitudes sensibles de sucursal.</p>
          <p className="text-xs text-[var(--color-text-soft)]">Actualización automática cada ~25 segundos.</p>
        </div>
      )}

      <div className="space-y-2">
        {items.map((item) => {
          const isOwnRequest = currentUserId != null && item.requestedBy.id === currentUserId;
          const requester = item.requestedBy.fullName || item.requestedBy.username;
          return (
            <article key={item.id} className="rounded-lg border border-[var(--color-border)] p-3 space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-muted)]">
                <span className="rounded-lg bg-[var(--color-surface-alt)] px-2 py-1 font-semibold text-[var(--color-text)]">{REFERENCE_LABEL[item.referenceType] ?? item.type}</span>
                <span>{item.branch?.name ?? item.branchId}</span>
                <span>{new Date(item.createdAt).toLocaleString("es-NI")}</span>
                <span>· pidió {requester}</span>
              </div>
              <p className="text-sm"><strong>Motivo:</strong> {item.reason}</p>
              {!compact && (
                <p className="text-xs text-[var(--color-text-muted)]">
                  Referencia: {item.referenceType} / {item.referenceId} · Solicitado por {item.requestedBy.fullName ? `${item.requestedBy.fullName} (usuario: ${item.requestedBy.username})` : item.requestedBy.username}
                </p>
              )}

              {item.referenceType === "EMPLOYEE_LOAN" && item.payloadJson && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-[var(--color-surface-alt)] p-3 text-xs sm:grid-cols-4">
                  <span>Empleado: <strong className="text-[var(--color-text)]">{item.payloadJson.employeeName ?? "—"}</strong></span>
                  <span>Monto: <strong className="text-[var(--color-text)]">{money(item.payloadJson.amount)}</strong></span>
                  {item.payloadJson.installmentFrequency === "ADVANCE" ? (
                    <span>Tipo: <strong className="text-[var(--color-text)]">Adelanto de pago</strong> · todo en el siguiente pago</span>
                  ) : (
                    <span>
                      Cuota: <strong className="text-[var(--color-text)]">{item.payloadJson.installmentAmount ? money(item.payloadJson.installmentAmount) : "todo junto"}</strong>
                      {item.payloadJson.installmentAmount ? (item.payloadJson.installmentFrequency === "BIWEEKLY" ? " por quincena" : " al mes") : ""}
                    </span>
                  )}
                  <span>Ya debe: <strong className="text-[var(--color-text)]">{money(item.payloadJson.activeLoanBalance ?? 0)}</strong></span>
                </div>
              )}

              {item.referenceType === "CREDIT_LIMIT" && item.payloadJson && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-[var(--color-surface-alt)] p-3 text-xs sm:grid-cols-4">
                  <span>Cliente: <strong className="text-[var(--color-text)]">{item.payloadJson.customerName ?? "—"}</strong></span>
                  <span>Esta venta: <strong className="text-[var(--color-text)]">{money(item.payloadJson.amount)}</strong></span>
                  <span>Ya debe: <strong className="text-[var(--color-text)]">{money(item.payloadJson.outstanding ?? 0)}</strong></span>
                  <span>Límite: <strong className="text-[var(--color-text)]">{money(item.payloadJson.currentLimit ?? 0)} → {money(item.payloadJson.requestedLimit ?? 0)}</strong></span>
                  <span className="col-span-2 text-[var(--color-text-muted)] sm:col-span-4">Aprobar sube el límite del cliente; luego la sucursal vende al crédito. El límite se cambia también en Créditos y entregas.</span>
                </div>
              )}

              {item.referenceType === "MATERIAL_PURCHASE" && item.payloadJson && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-[var(--color-surface-alt)] p-3 text-xs sm:grid-cols-4">
                  <span>Material: <strong className="text-[var(--color-text)]">{item.payloadJson.productName ?? "—"}</strong></span>
                  <span>Cantidad: <strong className="text-[var(--color-text)]">{qty2(item.payloadJson.quantity ?? 0)} {item.payloadJson.unit ?? ""}</strong></span>
                  <span>{item.payloadJson.paidFrom === "RETAINED" ? "Pagó con lo guardado" : "Pagó con caja"}: <strong className="text-[var(--color-text)]">{money(item.payloadJson.amount)}</strong></span>
                  <span>Costo por {item.payloadJson.unit?.toLowerCase() ?? "unidad"}: <strong className="text-[var(--color-text)]">{money(item.payloadJson.unitCost)}</strong></span>
                  {item.payloadJson.supplierName ? <span className="col-span-2">Proveedor: <strong className="text-[var(--color-text)]">{item.payloadJson.supplierName}</strong></span> : null}
                  <span className="col-span-2 text-[var(--color-text-muted)] sm:col-span-4">{item.payloadJson.paidFrom === "RETAINED" ? "El dinero ya salió de lo guardado sin depositar." : "El dinero ya salió de la caja."} Confirmar carga el material al inventario con ese costo. Si eligieron mal el material, cámbialo; si la compra no fue, recházala y el dinero vuelve.</span>
                </div>
              )}

              {/* §4.4 — producto, sucursal, precio pedido, margen resultante, mínimo de la categoría, costo efectivo */}
              {item.referenceType === "SALE_LINE_PRICE" && item.payloadJson && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-[var(--color-surface-alt)] p-3 text-xs sm:grid-cols-3">
                  <span>Producto: <strong className="text-[var(--color-text)]">{item.payloadJson.productName ?? "—"}</strong></span>
                  <span>Venta: <strong className="text-[var(--color-text)]">{item.payloadJson.orderNumber ?? "—"} · {qty2(item.payloadJson.quantity ?? 0)} u.</strong></span>
                  <span>Precio: <strong className="text-[var(--color-text)]">{money(item.payloadJson.currentPrice)} → {money(item.payloadJson.requestedPrice)}</strong></span>
                  <span>Costo: <strong className="text-[var(--color-text)]">{money(item.payloadJson.effectiveCost)}</strong></span>
                  {item.payloadJson.effectiveCost && item.payloadJson.requestedPrice !== undefined && item.payloadJson.requestedPrice < item.payloadJson.effectiveCost ? (
                    <span className="font-semibold text-[var(--color-danger-600)]">Queda debajo del costo</span>
                  ) : null}
                  <span className="col-span-2 text-[var(--color-text-muted)] sm:col-span-3">Aprobar pone ese precio solo en esta venta; el precio del producto no cambia. Si la venta ya se cobró, no se puede aplicar.</span>
                </div>
              )}

              {item.referenceType === "PRICE_OVERRIDE" && item.payloadJson && (
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg bg-[var(--color-surface-alt)] p-3 text-xs sm:grid-cols-3">
                  <span>Producto: <strong className="text-[var(--color-text)]">{item.payloadJson.productName ?? "—"}{item.payloadJson.productSku ? ` (${item.payloadJson.productSku})` : ""}</strong></span>
                  <span>Sucursal: <strong className="text-[var(--color-text)]">{item.branch?.name ?? item.branchId}</strong></span>
                  <span>Precio pedido: <strong className="text-[var(--color-text)]">{money(item.payloadJson.price)}</strong></span>
                  <span>Costo efectivo: <strong className="text-[var(--color-text)]">{money(item.payloadJson.effectiveCost)}</strong></span>
                  <span className="text-[var(--color-warning-700)]">Margen resultante: <strong>{item.payloadJson.marginPercent?.toFixed(1) ?? "—"}%</strong></span>
                  <span>Mínimo de categoría: <strong className="text-[var(--color-text)]">{item.payloadJson.minMarginPercent?.toFixed(1) ?? "—"}%</strong></span>
                </div>
              )}
              {isOwnRequest ? (
                <p className="rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-warning-50)] px-3 py-2 text-xs text-[var(--color-warning-700)]">
                  Esta solicitud fue creada por ti. Debe resolverla otro usuario autorizado.
                </p>
              ) : item.referenceType === "MATERIAL_PURCHASE" ? (
                <MaterialPurchaseActions item={item} busy={busyId === item.id} onResolve={(decision, extra) => resolve(item.id, decision, extra)} />
              ) : (
                <div className="flex gap-2">
                  <button
                    className="rounded-lg bg-[var(--btn-success-bg)] px-3 py-1.5 text-white text-sm disabled:opacity-60"
                    disabled={busyId === item.id}
                    onClick={() => resolve(item.id, "APPROVE")}
                  >
                    Aprobar
                  </button>
                  <button
                    className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-sm disabled:opacity-60"
                    disabled={busyId === item.id}
                    onClick={() => resolve(item.id, "REJECT")}
                  >
                    Rechazar
                  </button>
                </div>
              )}
            </article>
          );
        })}
      </div>

      {!items.length && !compact ? <p className="text-sm text-[var(--color-text-muted)]">No hay solicitudes pendientes.</p> : null}
      {message ? <p className="text-sm text-[var(--color-text-secondary)]">{message}</p> : null}
    </section>
  );
}

type MaterialOption = { id: string; name: string; unit: string };

/**
 * Compra de material: Master confirma, corrige el material (metieron Piedrín
 * en vez de Arena: el pago queda igual) o rechaza con motivo, y el dinero
 * vuelve a la caja o a lo guardado para que la sucursal la meta bien.
 */
function MaterialPurchaseActions({ item, busy, onResolve }: {
  item: ApprovalItem;
  busy: boolean;
  onResolve: (decision: "APPROVE" | "REJECT", extra: { resolutionNotes?: string; materialProductId?: string; doneMessage?: string }) => void;
}) {
  const payload = item.payloadJson ?? {};
  const [mode, setMode] = useState<"idle" | "change" | "reject">("idle");
  const [materials, setMaterials] = useState<MaterialOption[] | null>(null);
  const [productId, setProductId] = useState(payload.productId ?? "");
  const [reason, setReason] = useState("");
  const changed = Boolean(productId) && productId !== payload.productId;
  const chosen = materials?.find((m) => m.id === productId);

  async function openChange() {
    setMode("change");
    if (materials) return;
    const response = await apiFetch(`/api/branch/material-purchases?branchId=${encodeURIComponent(item.branchId)}`);
    const json = (await response.json()) as { data?: { products?: MaterialOption[] } };
    setMaterials(json.data?.products ?? []);
  }

  const btn = "min-h-[40px] rounded-lg px-3 py-1.5 text-sm font-semibold disabled:opacity-60";
  return (
    <div className="space-y-2">
      {mode === "change" && (
        <label className="block text-xs font-medium text-[var(--color-text-secondary)]">
          ¿Qué material llegó de verdad?
          {materials === null ? (
            <span className="mt-1 block text-[var(--color-text-muted)]">Cargando materiales…</span>
          ) : (
            <select className="hm-input mt-1 w-full rounded-lg text-sm" value={productId} onChange={(e) => setProductId(e.target.value)}>
              {materials.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          )}
          {changed && <span className="mt-1 block text-[var(--color-text-muted)]">Entra {chosen?.name ?? "el material elegido"} × {qty2(payload.quantity ?? 0)}, con el mismo pago ({money(payload.amount)}).</span>}
        </label>
      )}
      {mode === "reject" ? (
        <div className="space-y-2 rounded-lg border border-[var(--color-danger-200)] bg-[var(--color-danger-50)] p-3">
          <label className="block text-xs font-medium text-[var(--color-danger-700)]">
            ¿Por qué se rechaza?
            <input className="hm-input mt-1 w-full rounded-lg text-sm" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ej.: metieron piedrín, era arena" maxLength={300} autoFocus />
          </label>
          <p className="text-xs text-[var(--color-danger-700)]">
            {money(payload.amount)} vuelve a {payload.paidFrom === "RETAINED" ? "lo guardado sin depositar" : "la caja abierta (o a lo guardado si la caja ya cerró)"}. El material no entra; la sucursal la vuelve a meter bien.
          </p>
          <div className="flex flex-wrap gap-2">
            <button className={`${btn} bg-[var(--btn-danger-bg)] text-white`} disabled={busy || reason.trim().length < 3}
              onClick={() => onResolve("REJECT", { resolutionNotes: reason.trim(), doneMessage: `Rechazada. ${money(payload.amount)} devuelto.` })}>
              Rechazar y devolver el dinero
            </button>
            <button className={`${btn} border border-[var(--color-border)]`} disabled={busy} onClick={() => setMode("idle")}>Volver</button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2">
          <button className={`${btn} bg-[var(--btn-success-bg)] text-white`} disabled={busy || (mode === "change" && materials === null)}
            onClick={() => onResolve("APPROVE", { ...(changed ? { materialProductId: productId, resolutionNotes: `Material corregido a ${chosen?.name ?? productId}` } : {}), doneMessage: changed ? "Material corregido y cargado al inventario." : "Compra confirmada: el material entró al inventario." })}>
            {changed ? "Confirmar con este material" : "Confirmar"}
          </button>
          {mode !== "change" && <button className={`${btn} border border-[var(--color-border)]`} disabled={busy} onClick={() => void openChange()}>Cambiar material</button>}
          <button className={`${btn} border border-[var(--color-danger-200)] text-[var(--color-danger-600)]`} disabled={busy} onClick={() => setMode("reject")}>Rechazar</button>
        </div>
      )}
    </div>
  );
}
