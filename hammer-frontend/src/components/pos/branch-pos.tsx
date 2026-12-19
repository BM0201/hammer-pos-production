"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LockKeyhole, Loader2, Minus, Plus, Trash2, WifiOff } from "lucide-react";
import { usePosRealtimeSummary } from "./hooks/use-pos-realtime-summary";
import { usePosPrint } from "./hooks/use-pos-print";
import { usePosCatalog } from "./hooks/use-pos-catalog";
import { usePosCashContext } from "./hooks/use-pos-cash-context";
import { usePosOrder } from "./hooks/use-pos-order";
import { usePosCheckout } from "./hooks/use-pos-checkout";
import { useOfflineMode } from "@/hooks/use-offline-mode";
import { useOfflineCart } from "./hooks/use-offline-cart";
import { useSession } from "@/lib/client/session";
import { canInAnyAssignedBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { PrintModal } from "@/components/print/print-modal";
import { AttendanceRollCallModal } from "@/components/cash-session/attendance-roll-call-modal";
import { localToday } from "@/lib/format";
import { PosCatalogPanel } from "./components/pos-catalog-panel";
import { PosTicketPanel } from "./components/pos-ticket-panel";
import { ChargeDialog } from "./components/charge-dialog";
import { BelowCostOverrideDialog } from "./components/below-cost-override-dialog";
import { OfflineBanner } from "./offline-banner";
import { Button } from "@/components/ui/button";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { enqueueOfflineSale, getCatalog } from "@/lib/offline-db";
import { money } from "@/lib/format";
import { toCachedProduct, fromCachedProduct } from "./product-cache";
import { findExactProductMatch, resolvePosEnter } from "@/lib/pos-enter-resolution";
import { normalizeScannedCode, shouldIgnoreRepeatedCode } from "@/lib/scanner";
import type { ProductRow } from "./types";
import "@/styles/responsive.css";

const STATUS_LABELS: Record<string, string> = {
  DRAFT: "Borrador",
  PENDING_PAYMENT: "Pendiente de pago",
  PAID: "Pagado",
  DISPATCH_PENDING: "Pendiente de despacho",
  DISPATCHED: "Despachado",
  CANCELLED: "Cancelado",
};

export function BranchPos({ branchId }: { branchId: string }) {
  const sessionState = useSession();
  const [notice, setNotice] = useState("");
  const [chargeDialogOpen, setChargeDialogOpen] = useState(false);
  const [offlineCheckoutOpen, setOfflineCheckoutOpen] = useState(false);
  const [isSavingOffline, setIsSavingOffline] = useState(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const ticketPanelRef = useRef<HTMLDivElement | null>(null);
  const sendButtonRef = useRef<HTMLButtonElement | null>(null);

  // Cash gate state
  const [openingBalance, setOpeningBalance] = useState("0");
  const [lastCashFund, setLastCashFund] = useState<{ amount: number; note: string | null; setByMaster?: boolean } | null>(null);
  const [isOpeningSession, setIsOpeningSession] = useState(false);
  const [gateError, setGateError] = useState<string | null>(null);

  // Pase de asistencia: la caja ya está abierta (con su monto contado) — esto
  // es el recordatorio justo ANTES del primer cobro del día, no antes de abrir
  // caja. "checked" evita repreguntar tras confirmar o si la consulta falla
  // (no bloquea la venta si el estado no se pudo consultar).
  const [rollCallStatus, setRollCallStatus] = useState<"checking" | "needed" | "clear">("checking");

  const { isOffline, pendingCount, syncState, lastSyncResult, syncQueue, refreshPendingCount, failedSales, discardSale } = useOfflineMode();
  const offlineCart = useOfflineCart();

  const { loadRealtimeSummary } = usePosRealtimeSummary(branchId);
  const {
    posContext,
    branchConfig,
    activeCashSessionId,
    hasOpenCashSession,
    canSendToCashier,
    canCollectHere,
  } = usePosCashContext(branchId);

  const setNoticeTimed = useCallback((msg: string, ms = 6000) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setNotice(msg);
    if (msg) noticeTimerRef.current = setTimeout(() => setNotice(""), ms);
  }, []);

  const onNoticeError = useCallback((msg: string) => setNoticeTimed(msg, 10000), [setNoticeTimed]);

  const {
    printModalOrderId, setPrintModalOrderId, printModalOrderNumber, setPrintModalOrderNumber,
    printModalTenders, setPrintModalTenders, autoPrintCompletedOrder,
  } = usePosPrint(branchId, onNoticeError);

  const {
    search, setSearch, products, productGroups, appliedQuery, loadingProducts, showingTopSelling,
    stockByProductId, activeProductIndex, setActiveProductIndex,
    catalogScrollTop, setCatalogScrollTop, catalogViewportRef, fetchStockForProduct,
  } = usePosCatalog(branchId, onNoticeError, isOffline);

  const {
    order, isInitialLoading, isMutatingOrder, reloadOrder,
    addProduct, commitLineQuantity, removeLine, setLineBrand, updateOrderNotes,
    ticketLines, lineDraftQuantities, setLineDraftQuantities,
    lineQuantityErrors, setLineQuantityErrors, lineUpdatingId,
    belowCostConfirm, isSubmittingOverride, confirmBelowCostOverride, cancelBelowCostOverride,
  } = usePosOrder(branchId, {
    fetchStockForProduct,
    stockByProductId,
    onNotice: (msg, ms) => setNoticeTimed(msg, ms),
    onProductAdded: () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    },
  });

  const {
    isSubmittingPayment, includeTransport, setIncludeTransport,
    transportAmount, setTransportAmount, transportTouched, setTransportTouched,
    transportAmountValue, transportValidationError,
    includeCutting, setIncludeCutting, cuttingAmount, setCuttingAmount, cuttingTouched, setCuttingTouched,
    cuttingAmountValue, cuttingValidationError,
    completeTicket,
  } = usePosCheckout({
    order, ticketLines, reloadOrder,
    canSendToCashier, canCollectHere, activeCashSessionId,
    branchConfig, loadRealtimeSummary,
    autoPrintCompletedOrder, setPrintModalOrderId, setPrintModalOrderNumber, setPrintModalTenders,
    onNotice: (msg, ms) => setNoticeTimed(msg, ms),
    onCompleted: () => {
      setSearch("");
      setActiveProductIndex(0);
      setChargeDialogOpen(false);
      searchInputRef.current?.focus();
    },
  });

  useEffect(() => () => { if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current); }, []);
  useEffect(() => { searchInputRef.current?.focus(); }, []);

  // Con la caja ya abierta, se revisa si hoy se pasó lista en esta sucursal —
  // si no, se pide antes de dejar cobrar la primera venta del día.
  useEffect(() => {
    if (!hasOpenCashSession) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await apiFetch(`/api/payroll/attendance/roll-call?branchId=${branchId}&date=${localToday()}`);
        if (cancelled) return;
        if (r.ok) {
          const raw = (await r.json()) as { data?: { taken?: boolean } };
          setRollCallStatus(raw?.data?.taken ? "clear" : "needed");
        } else {
          setRollCallStatus("clear");
        }
      } catch {
        if (!cancelled) setRollCallStatus("clear");
      }
    })();
    return () => { cancelled = true; };
  }, [hasOpenCashSession, branchId]);

  // Caja cerrada: propone el sencillo del último cierre (o el fijado), igual que la pantalla Caja.
  useEffect(() => {
    if (hasOpenCashSession || !branchId) return;
    let cancelled = false;
    apiFetch(`/api/cashier/cash-sessions/after-close?branchId=${encodeURIComponent(branchId)}`)
      .then(async (r) => (r.ok ? (unwrapApiData(await r.json()) as { lastCashFund: typeof lastCashFund } | null) : null))
      .then((data) => {
        const fund = data?.lastCashFund ?? null;
        if (cancelled || !fund || !(fund.amount > 0)) return;
        setLastCashFund(fund);
        setOpeningBalance((current) => (current === "0" || current === "" ? fund.amount.toFixed(2) : current));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [hasOpenCashSession, branchId]);

  // ── Cash session gate: open session handler ──
  async function handleOpenSession() {
    setIsOpeningSession(true);
    setGateError(null);
    try {
      // Fetch first available cash box for this branch
      const boxRes = await apiFetch(`/api/cashier/cash-boxes?branchId=${encodeURIComponent(branchId)}`);
      const boxJson = await boxRes.json();
      const boxes: Array<{ id: string; name: string }> = (boxJson?.data ?? boxJson) ?? [];
      if (!boxes.length) {
        setGateError("No hay cajas físicas configuradas para esta sucursal. Pide a un administrador que cree una.");
        return;
      }
      const physicalCashBoxId = boxes[0].id;
      const balance = Number(openingBalance) || 0;

      const res = await apiFetch("/api/cashier/cash-sessions/open", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // El servidor espera openingAmount (openCashSessionSchema); con otro nombre rechaza con 400 mudo.
        body: JSON.stringify({ physicalCashBoxId, openingAmount: balance, branchId }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { message?: string; error?: { message?: string } };
        setGateError(err.error?.message ?? err.message ?? "No se pudo abrir la sesión.");
        return;
      }
      // Reload context so hasOpenCashSession becomes true
      window.location.reload();
    } catch {
      setGateError("Error de red. Verifica tu conexión.");
    } finally {
      setIsOpeningSession(false);
    }
  }

  // ── Offline checkout handler ──
  const handleOfflineCheckout = useCallback(async () => {
    if (!activeCashSessionId) {
      setNoticeTimed("Sin sesión de caja — no se puede registrar venta offline.", 10000);
      return;
    }
    const session = sessionState.status === "authenticated" ? sessionState.session : null;
    if (!session?.userId) {
      setNoticeTimed("Sin sesión de usuario — no se puede registrar venta offline.", 10000);
      return;
    }
    if (offlineCart.lines.length === 0) return;

    setIsSavingOffline(true);
    try {
      await enqueueOfflineSale({
        offlineId: `OFFLINE-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        branchId,
        cashSessionId: activeCashSessionId,
        operatorUserId: session.userId,
        lines: offlineCart.lines.map(l => ({
          productId: l.productId,
          productName: l.productName,
          sku: l.sku,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          discountAmount: l.discountAmount,
          lineSubtotal: l.lineSubtotal,
        })),
        grandTotal: offlineCart.grandTotal,
        notes: offlineCart.notes || undefined,
        createdAt: new Date().toISOString(),
        status: "PENDING_SYNC",
      });
      await refreshPendingCount();
      const newCount = await import("@/lib/offline-db").then(m => m.getPendingCount()).catch(() => 0);
      offlineCart.clear();
      setOfflineCheckoutOpen(false);
      setNoticeTimed(`Venta guardada offline (${newCount} en cola). Se sincronizará al reconectarse.`, 8000);
    } catch {
      setNoticeTimed("No se pudo guardar la venta offline. Intenta de nuevo.", 10000);
    } finally {
      setIsSavingOffline(false);
    }
  }, [activeCashSessionId, sessionState, offlineCart, branchId, refreshPendingCount, setNoticeTimed]);

  const isBusy = isMutatingOrder || isSubmittingPayment;

  // Mismo camino que usaba el onAddProduct inline de PosCatalogPanel —
  // extraído para que handleSearchEnter (abajo) también lo use al resolver
  // ADD_EXACT/ADD_FUZZY_FIRST/el resultado de QUERY_BY_CODE.
  const handleAddProductRow = useCallback((product: ProductRow) => {
    if (isOffline) {
      const added = offlineCart.addProduct(toCachedProduct(product));
      if (!added) {
        setNoticeTimed(`${product.name} no tiene precio de venta asignado en esta sucursal. Asignalo antes de venderlo.`, 10000);
      }
      return;
    }
    addProduct(product);
  }, [isOffline, offlineCart, addProduct, setNoticeTimed]);

  // prompt-codigos-y-duplicados.md Fase 5 — Enter en el buscador del POS ya
  // no agrega siempre products[activeIndex] ?? products[0] (el primer
  // resultado difuso): resolvePosEnter decide si hay una coincidencia EXACTA
  // visible, si hace falta preguntarle al servidor por un código que no está
  // en los primeros resultados, si hay que esperar (lista desactualizada por
  // el debounce), o si de verdad es una búsqueda de texto normal.
  // Busca un código EXACTO (barcode, código secundario o SKU) y lo agrega:
  // primero en lo visible, si no, al servidor; offline, en el catálogo
  // cacheado completo (lo visible puede ser otra búsqueda, p. ej. la cámara).
  const addByCode = useCallback(async (code: string) => {
    const visible = findExactProductMatch(code, products);
    if (visible) {
      handleAddProductRow(visible);
      return;
    }
    if (isOffline) {
      const cached = await getCatalog(branchId).catch(() => []);
      const hit = findExactProductMatch(code, cached.map(fromCachedProduct));
      if (hit) handleAddProductRow(hit);
      else setNoticeTimed(`Código "${code}" no encontrado en el catálogo.`, 8000);
      return;
    }
    try {
      const params = new URLSearchParams({ q: code, isActive: "true", branchId, limit: "5", inStockOnly: "true" });
      const res = await apiFetch(`/api/catalog/products?${params.toString()}`);
      const json = (await res.json()) as { data?: ProductRow[] };
      const exact = findExactProductMatch(code, json.data ?? []);
      if (exact) {
        handleAddProductRow(exact);
      } else {
        setNoticeTimed(`Código "${code}" no encontrado en el catálogo.`, 8000);
      }
    } catch {
      setNoticeTimed("No se pudo consultar el código escaneado.", 8000);
    }
  }, [products, isOffline, branchId, handleAddProductRow, setNoticeTimed]);

  const handleSearchEnter = useCallback(async () => {
    const isListStale = search.trim().toLowerCase() !== appliedQuery.trim().toLowerCase();
    const action = resolvePosEnter({ typedText: search, visibleProducts: products, activeIndex: activeProductIndex, isListStale });

    if (action.kind === "WAIT") return;
    if (action.kind === "ADD_EXACT" || action.kind === "ADD_FUZZY_FIRST") {
      handleAddProductRow(action.product);
      return;
    }
    // QUERY_BY_CODE — no está entre los primeros resultados de texto (o la
    // lista todavía no se actualizó).
    await addByCode(action.code);
  }, [search, appliedQuery, products, activeProductIndex, handleAddProductRow, addByCode]);

  // Cámara: CameraScanner guarda onDecode una sola vez al abrir, así que se
  // le pasa una función estable que llama al addByCode del render actual.
  // Mientras el mismo código siga frente a la cámara no se vuelve a agregar.
  const addByCodeRef = useRef(addByCode);
  useEffect(() => { addByCodeRef.current = addByCode; }, [addByCode]);
  const lastCameraCodeRef = useRef<{ code: string; at: number } | null>(null);
  const handleCameraCode = useCallback((raw: string) => {
    const code = normalizeScannedCode(raw);
    const now = Date.now();
    const last = lastCameraCodeRef.current;
    lastCameraCodeRef.current = { code, at: now };
    if (!code || shouldIgnoreRepeatedCode(code, now, last)) return;
    void addByCodeRef.current(code);
  }, []);

  // Lector USB/Bluetooth = teclado. Si el foco quedó fuera de un campo de
  // texto (fondo, botón del ticket, tarjeta), la primera tecla lo devuelve
  // al buscador con el código anterior seleccionado: el código nuevo lo
  // reemplaza y su Enter entra por handleSearchEnter, en vez de perderse o
  // de "presionar" el botón que tenía el foco.
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      const input = searchInputRef.current;
      if (!input || event.key.length !== 1 || event.key === " " || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement;
      if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
      if (target instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit"].includes(target.type)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      input.focus();
      input.select();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  const hasTicketLines = ticketLines.length > 0;
  const displayedTotalAmount = Number(order?.grandTotal ?? 0) + transportAmountValue + cuttingAmountValue;
  const orderStatusLabel = STATUS_LABELS[order?.status ?? "DRAFT"] ?? (order?.status ?? "Borrador");

  // ── Loading ──
  if (isInitialLoading) {
    return (
      <section className="flex h-full items-center justify-center" data-testid="pos-root-loading">
        <div className="text-center space-y-2">
          <Loader2 className="mx-auto h-8 w-8 animate-spin text-[var(--color-text-soft)]" />
          <p className="text-sm text-[var(--color-text-muted)]">Preparando punto de venta...</p>
        </div>
      </section>
    );
  }

  // ── Cash session gate ──
  // Solo bloquea si el usuario necesita cobrar directamente y no hay sesión.
  // Usuarios que solo envían a caja (SALES puro) pueden crear órdenes sin sesión.
  if (!hasOpenCashSession && canCollectHere && !canSendToCashier) {
    const session = sessionState.status === "authenticated" ? sessionState.session : null;
    const canOpen = session ? canInAnyAssignedBranch(session, CAPABILITIES.CASH_SESSION_OPEN) : false;

    return (
      <section className="flex h-full items-center justify-center p-6" data-testid="pos-cash-gate">
        <div className="w-full max-w-sm rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-8 text-center shadow-[var(--shadow-lg)]">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--color-surface-alt)]">
            <LockKeyhole className="h-7 w-7 text-[var(--color-text-muted)]" />
          </div>
          <h2 className="text-base font-bold text-[var(--color-text)]">La caja está cerrada</h2>

          {canOpen ? (
            <>
              <p className="mt-2 text-sm text-[var(--color-text-muted)]">
                {lastCashFund && Number(openingBalance) === lastCashFund.amount
                  ? lastCashFund.setByMaster
                    ? "Abre con el sencillo fijado para esta caja."
                    : "Abre con el sencillo que quedó en el último cierre."
                  : "¿Con cuánto sencillo empieza la gaveta?"}
              </p>
              <div className="mt-4 text-left">
                <label htmlFor="pos-gate-opening" className="mb-1 block text-xs font-medium text-[var(--color-text-muted)]">
                  Sencillo de apertura (C$)
                </label>
                <input
                  id="pos-gate-opening"
                  inputMode="decimal"
                  type="number"
                  min="0"
                  step="0.01"
                  className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5 text-sm text-[var(--color-text)] outline-none placeholder:text-[var(--color-text-soft)] focus:border-[var(--color-pay)] focus:ring-2 focus:ring-[var(--color-pay)]/10"
                  value={openingBalance}
                  onChange={(e) => { setOpeningBalance(e.target.value); setGateError(null); }}
                  placeholder="0.00"
                />
                {lastCashFund?.note && Number(openingBalance) === lastCashFund.amount ? (
                  <p className="mt-1 text-xs text-[var(--color-text-soft)]">
                    {lastCashFund.note.replace(/^Sencillo:\s*/, "")}. Si no coincide al contarlo, anota lo que hay.
                  </p>
                ) : null}
              </div>
              {gateError ? (
                <p className="mt-2 text-xs text-[var(--color-danger-600)]">{gateError}</p>
              ) : null}
              <Button
                variant="success"
                className="mt-4 w-full rounded-xl"
                onClick={handleOpenSession}
                loading={isOpeningSession}
              >
                Abrir caja
              </Button>
            </>
          ) : (
            <p className="mt-2 text-sm text-[var(--color-text-muted)]">
              La caja aún no está abierta. Pide a un administrador o master que la abra.
            </p>
          )}
        </div>
      </section>
    );
  }

  // ── Pase de asistencia: antes del primer cobro del día ──
  if (hasOpenCashSession && rollCallStatus === "needed") {
    return (
      <AttendanceRollCallModal
        branchId={branchId}
        onConfirmed={() => setRollCallStatus("clear")}
      />
    );
  }

  // ── Main POS ──
  return (
    <section className="flex h-full min-h-0 flex-col gap-3 overflow-hidden" data-testid="pos-root">

      <OfflineBanner
        isOffline={isOffline}
        pendingCount={pendingCount}
        syncState={syncState}
        lastSyncResult={lastSyncResult}
        failedSales={failedSales}
        onDiscard={(id) => { void discardSale(id); }}
        onSync={syncQueue}
      />

      <section className="min-h-0 flex-1 overflow-hidden">
        <div className="grid h-full min-h-0 grid-cols-1 grid-rows-[minmax(12rem,50svh)_auto] gap-4 lg:grid-cols-[0.9fr_1.1fr] lg:grid-rows-1">
          <PosCatalogPanel
            search={search}
            setSearch={setSearch}
            products={products}
            productGroups={productGroups}
            loadingProducts={loadingProducts}
            showingTopSelling={showingTopSelling}
            stockByProductId={stockByProductId}
            activeProductIndex={activeProductIndex}
            setActiveProductIndex={setActiveProductIndex}
            catalogScrollTop={catalogScrollTop}
            setCatalogScrollTop={setCatalogScrollTop}
            catalogViewportRef={catalogViewportRef}
            searchInputRef={searchInputRef}
            isBusy={isBusy}
            onAddProduct={handleAddProductRow}
            onSearchEnter={() => void handleSearchEnter()}
            onCameraCode={handleCameraCode}
            onTabToTicket={() => ticketPanelRef.current?.focus()}
            onClearSearch={() => { setSearch(""); setNoticeTimed(""); }}
          />

          {/* ── Offline ticket panel ── */}
          {isOffline ? (
            <div className="flex flex-col gap-3 min-h-0 overflow-hidden rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <WifiOff className="h-4 w-4" style={{ color: "var(--color-danger-500)" }} />
                  <p className="text-sm font-semibold" style={{ color: "var(--color-text)" }}>
                    Venta offline
                  </p>
                </div>
                <span className="text-xs rounded-full px-2 py-0.5" style={{ background: "var(--color-danger-100)", color: "var(--color-danger-700)" }}>
                  Solo efectivo
                </span>
              </div>

              <div className="flex-1 overflow-y-auto space-y-2 min-h-0">
                {offlineCart.lines.length === 0 ? (
                  <p className="text-sm text-center py-8" style={{ color: "var(--color-text-muted)" }}>
                    Agrega productos desde el catálogo
                  </p>
                ) : offlineCart.lines.map(line => (
                  <div key={line.lineId} className="flex items-center gap-2 rounded-lg p-2" style={{ background: "var(--color-surface-alt)", border: "0.5px solid var(--color-border)" }}>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium truncate" style={{ color: "var(--color-text)" }}>{line.productName}</p>
                      <p className="text-xs" style={{ color: "var(--color-text-muted)" }}>{money(line.unitPrice)} × {line.quantity}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button type="button" aria-label="Quitar uno" onClick={() => offlineCart.updateQuantity(line.lineId, line.quantity - 1)} className="rounded p-1.5 hover:bg-[var(--color-surface-raised)] pointer-coarse:p-3">
                        <Minus className="h-4 w-4" />
                      </button>
                      <span className="w-6 text-center text-sm tabular-nums">{line.quantity}</span>
                      <button type="button" aria-label="Agregar uno" onClick={() => offlineCart.updateQuantity(line.lineId, line.quantity + 1)} className="rounded p-1.5 hover:bg-[var(--color-surface-raised)] pointer-coarse:p-3">
                        <Plus className="h-4 w-4" />
                      </button>
                      <button type="button" aria-label="Eliminar línea" onClick={() => offlineCart.removeLine(line.lineId)} className="rounded p-1.5 ml-1 pointer-coarse:p-3" style={{ color: "var(--color-danger-500)" }}>
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                    <p className="text-sm font-bold tabular-nums w-20 text-right shrink-0" style={{ color: "var(--color-text)" }}>
                      {money(line.lineSubtotal)}
                    </p>
                  </div>
                ))}
              </div>

              {offlineCart.lines.length > 0 && (
                <div className="space-y-3 pt-2 border-t" style={{ borderColor: "var(--color-border)" }}>
                  <div className="flex justify-between items-center">
                    <span className="text-sm font-medium" style={{ color: "var(--color-text-muted)" }}>Total</span>
                    <span className="text-xl font-bold tabular-nums" style={{ color: "var(--color-text)" }}>{money(offlineCart.grandTotal)}</span>
                  </div>
                  <Button
                    variant="success"
                    className="w-full rounded-xl"
                    onClick={() => setOfflineCheckoutOpen(true)}
                    disabled={!activeCashSessionId}
                  >
                    {activeCashSessionId ? "Cobrar en efectivo" : "Sin sesión de caja"}
                  </Button>
                  <button onClick={offlineCart.clear} className="w-full text-xs py-1 rounded-lg transition-colors hover:bg-[var(--color-surface-raised)]" style={{ color: "var(--color-text-muted)" }}>
                    Limpiar carrito
                  </button>
                </div>
              )}
            </div>
          ) : (
            <PosTicketPanel
              ticketPanelRef={ticketPanelRef}
              onEscapeToSearch={() => searchInputRef.current?.focus()}
              order={order}
              orderStatusLabel={orderStatusLabel}
              hasTicketLines={hasTicketLines}
              ticketLines={ticketLines}
              lineDraftQuantities={lineDraftQuantities}
              lineQuantityErrors={lineQuantityErrors}
              lineUpdatingId={lineUpdatingId}
              isSubmittingPayment={isSubmittingPayment}
              isBusy={isBusy}
              setLineDraftQuantities={setLineDraftQuantities}
              setLineQuantityErrors={setLineQuantityErrors}
              commitLineQuantity={commitLineQuantity}
              removeLine={removeLine}
              setLineBrand={setLineBrand}
              includeTransport={includeTransport}
              setIncludeTransport={setIncludeTransport}
              transportAmount={transportAmount}
              setTransportAmount={setTransportAmount}
              transportTouched={transportTouched}
              setTransportTouched={setTransportTouched}
              transportAmountValue={transportAmountValue}
              transportValidationError={transportValidationError}
              includeCutting={includeCutting}
              setIncludeCutting={setIncludeCutting}
              cuttingAmount={cuttingAmount}
              setCuttingAmount={setCuttingAmount}
              cuttingTouched={cuttingTouched}
              setCuttingTouched={setCuttingTouched}
              cuttingAmountValue={cuttingAmountValue}
              cuttingValidationError={cuttingValidationError}
              onClearNotice={() => setNoticeTimed("")}
              canCollectHere={canCollectHere}
              canSendToCashier={canSendToCashier}
              activeCashSessionId={activeCashSessionId}
              posContextMessages={posContext?.messages}
              displayedTotalAmount={displayedTotalAmount}
              sendButtonRef={sendButtonRef}
              onCompleteQueue={() => completeTicket("QUEUE")}
              onOpenChargeDialog={() => setChargeDialogOpen(true)}
              onUpdateNotes={updateOrderNotes}
              onOrderChanged={() => void reloadOrder()}
              onNotice={setNoticeTimed}
            />
          )}
        </div>
      </section>

      {notice ? (
        <p
          className="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-alt)] px-3 py-2 text-sm text-[var(--color-text-secondary)]"
          data-testid="pos-notice"
        >
          {notice}
        </p>
      ) : null}

      {/* ── Offline checkout confirm modal ── */}
      {offlineCheckoutOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: "rgba(0,0,0,0.6)" }}>
          <div className="w-full max-w-sm rounded-2xl p-6 space-y-4" style={{ background: "var(--color-surface)", border: "0.5px solid var(--color-border)" }}>
            <h3 className="text-base font-bold" style={{ color: "var(--color-text)" }}>Confirmar venta offline</h3>
            <p className="text-sm" style={{ color: "var(--color-text-muted)" }}>
              Esta venta se guardará localmente y se sincronizará con el servidor al recuperar la conexión.
            </p>
            <div className="rounded-lg p-3 space-y-1" style={{ background: "var(--color-surface-alt)", border: "0.5px solid var(--color-border)" }}>
              {offlineCart.lines.map(l => (
                <div key={l.lineId} className="flex justify-between text-sm">
                  <span style={{ color: "var(--color-text-secondary)" }}>{l.productName} ×{l.quantity}</span>
                  <span className="tabular-nums font-medium" style={{ color: "var(--color-text)" }}>{money(l.lineSubtotal)}</span>
                </div>
              ))}
              <div className="flex justify-between text-sm font-bold pt-2 border-t mt-2" style={{ borderColor: "var(--color-border)", color: "var(--color-text)" }}>
                <span>Total efectivo</span>
                <span className="tabular-nums">{money(offlineCart.grandTotal)}</span>
              </div>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => setOfflineCheckoutOpen(false)}
                className="flex-1 rounded-xl py-2 text-sm border"
                style={{ borderColor: "var(--color-border)", color: "var(--color-text-muted)" }}
              >
                Cancelar
              </button>
              <Button
                variant="success"
                className="flex-1 rounded-xl"
                onClick={handleOfflineCheckout}
                loading={isSavingOffline}
              >
                Confirmar y guardar
              </Button>
            </div>
          </div>
        </div>
      )}

      <ChargeDialog
        open={chargeDialogOpen}
        onClose={() => setChargeDialogOpen(false)}
        total={displayedTotalAmount}
        branchId={branchId}
        onConfirm={(tenders, extras) => completeTicket("DIRECT", tenders, extras)}
        isSubmitting={isSubmittingPayment}
        ticketLines={ticketLines}
        transportAmount={transportAmountValue}
        cuttingAmount={cuttingAmountValue}
      />

      <BelowCostOverrideDialog
        pending={belowCostConfirm}
        isSubmitting={isSubmittingOverride}
        onCancel={cancelBelowCostOverride}
        onConfirm={confirmBelowCostOverride}
      />

      {printModalOrderId ? (
        <PrintModal
          orderId={printModalOrderId}
          orderNumber={printModalOrderNumber}
          tenders={printModalTenders}
          onClose={() => {
            setPrintModalOrderId(null);
            setPrintModalOrderNumber("");
            setPrintModalTenders(null);
          }}
        />
      ) : null}
    </section>
  );
}
