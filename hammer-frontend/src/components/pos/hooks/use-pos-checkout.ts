"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import toast from "react-hot-toast";
import { mapPosErrorToSpanish, type ApiErrorPayload } from "@/lib/pos-ui";
import { apiFetch } from "@/lib/client/api";
import type { ComposedTender, PaymentExtras } from "@/components/payments/payment-composer";
import type { TicketLine, TicketOrder } from "../types";

type PrintableOrder = { id: string; orderNumber: string };

type PosCheckoutOpts = {
  order: TicketOrder | null;
  ticketLines: TicketLine[];
  reloadOrder: () => Promise<void>;
  canSendToCashier: boolean;
  canCollectHere: boolean;
  activeCashSessionId: string | null;
  /** Only `enableDispatch` is read — structurally compatible with the full BranchConfig. */
  branchConfig: { enableDispatch: boolean } | null;
  loadRealtimeSummary: () => Promise<void>;
  autoPrintCompletedOrder: (order: PrintableOrder) => Promise<void>;
  setPrintModalOrderId: (id: string | null) => void;
  setPrintModalOrderNumber: (num: string) => void;
  setPrintModalTenders: (tenders: ComposedTender[] | null) => void;
  onNotice: (msg: string, ms?: number) => void;
  /** Called after a successful checkout: reset catalog search and focus the search input. */
  onCompleted: () => void;
};

export function usePosCheckout(opts: PosCheckoutOpts) {
  // Mirror opts into a ref so completeTicket is always reading the latest
  // external state without capturing stale closures.
  const optsRef = useRef(opts);
  useEffect(() => { optsRef.current = opts; });

  const [isSubmittingPayment, setIsSubmittingPayment] = useState(false);
  // Guard síncrono contra doble click: el estado de React no se actualiza
  // dentro del mismo tick, así que dos clicks rápidos verían ambos false.
  const inFlightRef = useRef(false);
  const [includeTransport, setIncludeTransport] = useState(false);
  const [transportAmount, setTransportAmount] = useState("");
  const [transportTouched, setTransportTouched] = useState(false);
  // Corte de madera: mismo patrón que transporte, monto total por venta.
  const [includeCutting, setIncludeCutting] = useState(false);
  const [cuttingAmount, setCuttingAmount] = useState("");
  const [cuttingTouched, setCuttingTouched] = useState(false);
  const cuttingAmountNumber = Number(cuttingAmount);
  const cuttingAmountValue = includeCutting && Number.isFinite(cuttingAmountNumber) && cuttingAmountNumber > 0 ? cuttingAmountNumber : 0;
  const cuttingValidationError = useMemo(() => {
    if (!includeCutting) return null;
    if (!cuttingAmount.trim()) return "El corte de madera está activado, pero falta el monto.";
    const parsed = Number(cuttingAmount);
    if (!Number.isFinite(parsed) || parsed <= 0) return "El monto del corte debe ser un número mayor que 0.";
    return null;
  }, [includeCutting, cuttingAmount]);

  const transportAmountNumber = Number(transportAmount);
  const transportAmountValue =
    includeTransport && Number.isFinite(transportAmountNumber) && transportAmountNumber > 0
      ? transportAmountNumber
      : 0;

  const transportValidationError = useMemo(() => {
    if (!includeTransport) return null;
    if (!transportAmount.trim()) return "El transporte está activado, pero falta el monto.";
    const parsed = Number(transportAmount);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return "El monto de transporte debe ser un número mayor que 0.";
    }
    return null;
  }, [includeTransport, transportAmount]);

  async function completeTicket(target: "QUEUE" | "DIRECT", tenders: ComposedTender[] | null = null, extras: PaymentExtras | null = null) {
    const {
      order,
      ticketLines,
      reloadOrder,
      canSendToCashier,
      canCollectHere,
      activeCashSessionId,
      branchConfig,
      loadRealtimeSummary,
      autoPrintCompletedOrder,
      setPrintModalOrderId,
      setPrintModalOrderNumber,
      setPrintModalTenders,
      onNotice,
      onCompleted,
    } = optsRef.current;

    if (!order || inFlightRef.current || isSubmittingPayment || ticketLines.length === 0) return;

    if (includeTransport && transportValidationError) {
      setTransportTouched(true);
      onNotice(transportValidationError, 10000);
      return;
    }
    if (includeCutting && cuttingValidationError) {
      setCuttingTouched(true);
      onNotice(cuttingValidationError, 10000);
      return;
    }

    const isDirectSale = target === "DIRECT";

    if (!isDirectSale && !canSendToCashier) {
      onNotice("Tu perfil o la configuracion de la sucursal no permite enviar ventas a caja.", 10000);
      return;
    }

    if (isDirectSale && !canCollectHere) {
      onNotice("Tu perfil o la configuracion de la sucursal no permite cobrar aqui.", 10000);
      return;
    }

    if (isDirectSale && !activeCashSessionId) {
      onNotice("No hay sesión de caja abierta para registrar venta directa. Abra una sesión de caja primero.", 10000);
      return;
    }

    // La validación de cada medio (referencia requerida, recibido >= monto,
    // suma exacta) ya la hizo el PaymentComposer antes de llamar acá — si es
    // venta directa, siempre debe venir con tenders armados.
    if (isDirectSale && !tenders?.length) return;

    inFlightRef.current = true;
    setIsSubmittingPayment(true);

    try {
      if (isDirectSale) {
        const body: Record<string, unknown> = {
          cashSessionId: activeCashSessionId,
          requiresTransport: includeTransport,
          // Pago armado por el PaymentComposer — uno o varios medios que ya
          // suman exacto al total (validado en la interfaz antes de llegar
          // acá). El backend deriva MIXED solo cuando hay más de un tender.
          tenders,
          credit: extras?.credit ?? null,
          pickupLater: extras?.pickupLater ?? false,
          retentionPercent: extras?.retentionPercent ?? null,
          cashHandedAmount: extras?.cashHandedAmount ?? null,
          cashHandedLines: extras?.cashHandedLines ?? null,
        };
        if (includeTransport) body.transportAmount = transportAmountValue;
        if (includeCutting) body.cuttingAmount = cuttingAmountValue;

        const response = await apiFetch(`/api/sales/orders/${order.id}/direct-sale`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = (await response.json()) as ApiErrorPayload;

        if (!response.ok) {
          const errorCode = json.error?.code ?? "";
          if (errorCode === "CASHIER_MODULE_ENABLED") {
            onNotice("El módulo de caja está activo. Use el flujo estándar de enviar a caja.", 10000);
          } else if (errorCode === "NO_ACTIVE_CASH_SESSION") {
            onNotice("No hay sesión de caja abierta para registrar venta directa.", 10000);
          } else {
            onNotice(
              mapPosErrorToSpanish({ payload: json, status: response.status, fallback: "No se pudo registrar la venta directa." }),
              10000,
            );
          }
          return;
        }

        const completionMsg = extras?.cashHandedAmount
          ? "Anotado al crédito. Entrega el efectivo: lo que se llevó en efectivo no salió del inventario. ✓"
          : extras?.credit
          ? `Venta al crédito registrada${extras.pickupLater ? "; el cliente retira después" : ""}. ✓`
          : extras?.pickupLater || branchConfig?.enableDispatch !== false
            ? "Venta completada. Queda pendiente de entrega. ✓"
            : "Venta completada y marcada como entregada automáticamente. ✓";
        onNotice(completionMsg);
        toast.success(completionMsg);
        await autoPrintCompletedOrder(order);
        setPrintModalOrderId(order.id);
        setPrintModalOrderNumber(order.orderNumber);
        setPrintModalTenders(tenders);
      } else {
        const body: Record<string, unknown> = { requiresTransport: includeTransport };
        if (includeTransport) body.transportAmount = transportAmountValue;
        if (includeCutting) body.cuttingAmount = cuttingAmountValue;

        const response = await apiFetch(`/api/sales/orders/${order.id}/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = (await response.json()) as ApiErrorPayload;

        if (!response.ok) {
          onNotice(
            mapPosErrorToSpanish({ payload: json, status: response.status, fallback: "No se pudo enviar la orden a caja." }),
            10000,
          );
          return;
        }

        onNotice(
          includeTransport
            ? "Orden enviada a caja con transporte incluido. ✓"
            : "Orden enviada a caja: pendiente de pago. ✓",
        );
      }

      setIncludeTransport(false);
      setTransportAmount("");
      setTransportTouched(false);
      setIncludeCutting(false);
      setCuttingAmount("");
      setCuttingTouched(false);
      await reloadOrder();
      await loadRealtimeSummary();
      onCompleted();
    } catch (error) {
      console.error("[POS][completeTicket]", error);
      onNotice(
        mapPosErrorToSpanish({ fallback: "No se pudo completar la operación.", thrownError: error }),
        10000,
      );
    } finally {
      inFlightRef.current = false;
      setIsSubmittingPayment(false);
    }
  }

  return {
    isSubmittingPayment,
    includeTransport,
    setIncludeTransport,
    transportAmount,
    setTransportAmount,
    transportTouched,
    setTransportTouched,
    transportAmountValue,
    transportValidationError,
    includeCutting,
    setIncludeCutting,
    cuttingAmount,
    setCuttingAmount,
    cuttingTouched,
    setCuttingTouched,
    cuttingAmountValue,
    cuttingValidationError,
    completeTicket,
  };
}
