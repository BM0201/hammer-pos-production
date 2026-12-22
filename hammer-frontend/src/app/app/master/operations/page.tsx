"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  AlertTriangle, Building2, CheckCircle2, ChevronDown, RefreshCw, Wrench, Clock3,
} from "lucide-react";
import { OperationalDayScanner } from "@/components/operations/operational-day-scanner";
import type { DayChecklist } from "@/components/operations/operational-day-checklist";
import { DayReview, cashDiffTone, type DaySummary } from "@/components/operations/day-review";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { useOperationalPolling } from "@/lib/realtime/use-operational-polling";
import { showToast } from "@/components/ui/toast";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { money, fmtDayMonthUTC, fmtTimeShort } from "@/lib/format";
import { EmptyState } from "@/components/ui/empty-state";
import { PageHeader } from "@/components/ui/page-header";

/**
 * Día Operativo 360 — Master. Centro de confirmación: cada día espera la
 * firma de Master en una cola única (del más viejo al más nuevo) que nunca
 * bloquea la operación de hoy. Cada fila ya dice cuánto se vendió y si la
 * caja cuadró; al abrirla se revisa el día completo ahí mismo y, al
 * confirmar, se abre el siguiente.
 */

// ── Types ──────────────────────────────────────────────────────────────────────

type Branch = { id: string; code: string; name: string };

type DerivedState = "ACTIVE_TODAY" | "AWAITING_REVIEW" | "CONFIRMED" | "NO_ACTIVITY";

type BranchLiveStatus = {
  branchId: string;
  branchCode: string;
  branchName: string;
  derivedState: DerivedState;
  blockers: {
    openCashSessions: number;
    reconcilingCashSessions: number;
    autoClosedPendingReview: number;
    staleActiveOperationalDays: number;
    staleCashSessions: number;
  };
  totalBlockers: number;
};

type LiveBlockersResponse = { total: number; branches: BranchLiveStatus[]; pendingReviewDaysCount: number };

type MasterDay = {
  id: string;
  businessDate: string;
  salesTotal: string | number;
  cashDifferenceTotal?: string | number | null;
  reviewedBy?: { username: string; fullName?: string | null } | null;
  summaryJson?: { paidSalesTotal?: number } | null;
  branch: Branch;
};

type PendingReviewDayRow = {
  id: string; branchId: string; branchCode: string; branchName: string;
  businessDate: string; daysWaiting: number; salesTotal: number; expectedCashTotal: number;
  paidSalesCount?: number; countedCashTotal?: number; cashDifferenceTotal?: number;
  attention: { autoClosedPendingReviewCount: number; openOrReconcilingCashSessionsCount: number };
};

type TodayCardData = {
  branchId: string; branchCode: string; branchName: string; dayId: string; openedAt: string;
  paidOrdersTotal: number; expectedCashTotal: number; openCashSessionsCount: number;
};

type DailyReport = {
  day?: { reviewNote?: string | null; reviewedAt?: string | null } | null;
  orders: Array<{ id: string }>;
  summary?: DaySummary | null;
  lateActivity?: { count: number };
};

type CashToleranceConfig = { defaultToleranceAmount: number; byBranch: Record<string, number> };
type ScheduleReference = {
  timezone: string;
  weekdayOpenTime: string | null; saturdayOpenTime: string | null; sundayOpenTime: string | null;
  weekdayCloseTime: string | null; saturdayCloseTime: string | null; sundayCloseTime: string | null;
};

type Preview = { dayId: string; summary: DaySummary; checklist: DayChecklist };

// ── Helpers ────────────────────────────────────────────────────────────────────

function timeAgo(date: Date | null) {
  if (!date) return "sin actualizar";
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return `hace ${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `hace ${minutes} min`;
  return `hace ${Math.floor(minutes / 60)} h`;
}

const dayLabel = (businessDate: string) => fmtDayMonthUTC(businessDate);
/** "sáb 21 nov" — el día de la semana ayuda a ubicar el día sin calendario. */
const weekdayLabel = (businessDate: string) =>
  new Date(businessDate).toLocaleDateString("es-NI", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");

const waitingLabel = (daysWaiting: number) =>
  daysWaiting <= 0 ? "de hoy" : daysWaiting === 1 ? "espera hace 1 día" : `espera hace ${daysWaiting} días`;

function SectionHeading({ title, subtitle, count }: { title: string; subtitle: string; count?: ReactNode }) {
  return (
    <div>
      <h2 className="flex items-baseline gap-2 text-[0.9375rem] font-bold text-[var(--color-text)]">
        {title}
        {count != null && <span className="text-xs font-semibold text-[var(--color-text-muted)]">{count}</span>}
      </h2>
      <p className="text-xs text-[var(--color-text-muted)]">{subtitle}</p>
    </div>
  );
}

const NAV_ITEMS = [["operacion", "Por confirmar"], ["historial", "Historial"], ["ajustes", "Ajustes"]] as const;
type TabKey = (typeof NAV_ITEMS)[number][0];

// ── Main page ──────────────────────────────────────────────────────────────────

export default function MasterOperationsPage() {
  const [activeTab, setActiveTab] = useState<TabKey>("operacion");
  const [branches, setBranches] = useState<Branch[]>([]);
  // Configuración enlaza aquí con ?tab=ajustes.
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (NAV_ITEMS.some(([key]) => key === tab)) setActiveTab(tab as TabKey);
  }, []);

  // Estado en vivo + Hoy
  const [liveData, setLiveData] = useState<LiveBlockersResponse | null>(null);
  const [liveUpdatedAt, setLiveUpdatedAt] = useState<Date | null>(null);
  const [todayCards, setTodayCards] = useState<TodayCardData[]>([]);
  const [showLifecycleInfo, setShowLifecycleInfo] = useState(false);

  // Cola única de confirmación pendiente
  const [pendingRows, setPendingRows] = useState<PendingReviewDayRow[]>([]);

  // El día que se está revisando (de la cola o de Hoy) y su cálculo en vivo.
  const [openDayId, setOpenDayId] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);

  // Historial
  const today = new Date().toISOString().split("T")[0];
  const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
  const [dateFrom, setDateFrom] = useState(sevenDaysAgo);
  const [dateTo, setDateTo] = useState(today);
  const [historyBranch, setHistoryBranch] = useState("");
  const [historyDays, setHistoryDays] = useState<MasterDay[]>([]);
  const [historyRefreshing, setHistoryRefreshing] = useState(false);
  const [selectedHistoryDayId, setSelectedHistoryDayId] = useState<string | null>(null);
  const [historyReport, setHistoryReport] = useState<DailyReport | null>(null);
  const [historyReportLoading, setHistoryReportLoading] = useState(false);

  // Ajustes — tolerancia de caja + horario de referencia + herramientas de fuerza
  const [tolerance, setTolerance] = useState<CashToleranceConfig | null>(null);
  const [toleranceSaving, setToleranceSaving] = useState(false);
  const [schedule, setSchedule] = useState<ScheduleReference | null>(null);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [forceOpen, setForceOpen] = useState(false);
  const [forceBranchId, setForceBranchId] = useState("");

  /** Tolerancia de ESA sucursal (la misma que usa el servidor para el checklist). */
  const tolFor = useCallback(
    (branchId: string) => tolerance?.byBranch[branchId] ?? tolerance?.defaultToleranceAmount ?? 100,
    [tolerance],
  );

  // ── Load branches once ──
  useEffect(() => {
    apiFetch("/api/branches")
      .then((r) => r.json())
      .then((raw) => setBranches(unwrapApiData(raw) as Branch[]))
      .catch(() => showToast("error", "No se pudieron cargar sucursales."));
  }, []);

  // ── Load "Hoy" cards (uno por sucursal activa hoy) ──
  const loadTodayCards = useCallback(async (activeBranches: BranchLiveStatus[]) => {
    const results = await Promise.all(activeBranches.map(async (b): Promise<TodayCardData | null> => {
      try {
        const resp = await apiFetch(`/api/branch/operations/current?branchId=${b.branchId}`);
        const raw = await resp.json();
        if (!resp.ok) return null;
        const { day } = unwrapApiData(raw) as {
          day: { id: string; openedAt: string; paidOrdersTotal: string | number; expectedCashTotal?: string | number | null; summaryJson?: { expectedCashOnHand?: number } | null; openCashSessionsCount: number } | null;
        };
        if (!day) return null;
        return {
          branchId: b.branchId, branchCode: b.branchCode, branchName: b.branchName, dayId: day.id, openedAt: day.openedAt,
          paidOrdersTotal: Number(day.paidOrdersTotal ?? 0),
          // Con la caja abierta, expectedCashTotal solo se guarda si hubo un gasto o corrección; el del resumen es en vivo.
          expectedCashTotal: Number(day.summaryJson?.expectedCashOnHand ?? day.expectedCashTotal ?? 0),
          openCashSessionsCount: day.openCashSessionsCount ?? 0,
        };
      } catch { return null; }
    }));
    setTodayCards(results.filter((r): r is TodayCardData => r !== null));
  }, []);

  // ── Load live blockers ──
  const loadLive = useCallback(async () => {
    try {
      const resp = await apiFetch("/api/master/operations/live-blockers");
      const raw = await resp.json();
      if (resp.ok) {
        const data = unwrapApiData(raw) as LiveBlockersResponse;
        setLiveData(data);
        setLiveUpdatedAt(new Date());
        void loadTodayCards(data.branches.filter((b) => b.derivedState === "ACTIVE_TODAY"));
      }
    } catch { /* silent refresh */ }
  }, [loadTodayCards]);

  useOperationalPolling({ task: loadLive, intervalMs: 30_000, deps: [loadLive] });

  // ── Load cola de confirmación pendiente ──
  const loadPending = useCallback(async () => {
    try {
      const resp = await apiFetch("/api/master/operations/pending-review");
      const raw = await resp.json();
      if (resp.ok) setPendingRows(unwrapApiData(raw) as PendingReviewDayRow[]);
    } catch { /* silent refresh */ }
  }, []);
  useOperationalPolling({ task: loadPending, intervalMs: 30_000, deps: [loadPending] });

  // ── Load historial (días confirmados) ──
  const loadHistory = useCallback(async () => {
    setHistoryRefreshing(true);
    try {
      const params = new URLSearchParams({ reviewStatus: "CONFIRMED" });
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      if (historyBranch) params.set("branchId", historyBranch);
      const resp = await apiFetch(`/api/master/operations?${params.toString()}`);
      const raw = await resp.json();
      if (resp.ok) setHistoryDays(unwrapApiData(raw) as MasterDay[]);
      else showToast("error", raw?.error?.message ?? "Error cargando historial.");
    } finally {
      setHistoryRefreshing(false);
    }
  }, [dateFrom, dateTo, historyBranch]);

  useEffect(() => { if (activeTab === "historial") void loadHistory(); }, [activeTab, loadHistory]);

  const selectHistoryDay = useCallback(async (id: string) => {
    setSelectedHistoryDayId(id);
    setHistoryReport(null);
    setHistoryReportLoading(true);
    try {
      const resp = await apiFetch(`/api/branch/operations/${id}/daily-report`);
      const raw = await resp.json();
      if (resp.ok) setHistoryReport(unwrapApiData(raw) as DailyReport);
      else showToast("error", raw?.error?.message ?? "No se pudo cargar el reporte.");
    } catch {
      showToast("error", "Error de red al cargar el reporte.");
    } finally {
      setHistoryReportLoading(false);
    }
  }, []);

  useEffect(() => {
    if (activeTab !== "historial" || historyDays.length === 0) return;
    if (!historyDays.some((d) => d.id === selectedHistoryDayId)) void selectHistoryDay(historyDays[0].id);
  }, [activeTab, historyDays, selectedHistoryDayId, selectHistoryDay]);

  async function revertDay(dayId: string, note: string): Promise<boolean> {
    try {
      const resp = await apiFetch(`/api/master/operations/${dayId}/revert`, { method: "POST", body: JSON.stringify({ note }) });
      const raw = await resp.json();
      if (!resp.ok) { showToast("error", raw?.error?.message ?? "No se pudo revertir la confirmación."); return false; }
      showToast("success", "Confirmación revertida — el día vuelve a Por confirmar.");
      setSelectedHistoryDayId(null);
      await Promise.all([loadHistory(), loadPending(), loadLive()]);
      return true;
    } catch { showToast("error", "Error de red al revertir."); return false; }
  }

  // ── Ajustes: tolerancia de caja ──
  useEffect(() => {
    let cancelled = false;
    apiFetch("/api/master/operations/cash-tolerance-config")
      .then((r) => r.json())
      .then((raw) => { if (!cancelled) setTolerance(unwrapApiData(raw) as CashToleranceConfig); })
      .catch(() => showToast("error", "No se pudo cargar la tolerancia de caja."));
    return () => { cancelled = true; };
  }, []);

  async function saveTolerance() {
    if (!tolerance) return;
    setToleranceSaving(true);
    try {
      const resp = await apiFetch("/api/master/operations/cash-tolerance-config", { method: "PUT", body: JSON.stringify(tolerance) });
      const raw = await resp.json();
      if (!resp.ok) { showToast("error", raw?.error?.message ?? "No se pudo guardar."); return; }
      setTolerance(unwrapApiData(raw) as CashToleranceConfig);
      showToast("success", "Tolerancia de caja guardada.");
    } catch {
      showToast("error", "Error de red al guardar.");
    } finally {
      setToleranceSaving(false);
    }
  }

  // ── Ajustes: horario de referencia (puramente informativo) ──
  useEffect(() => {
    let cancelled = false;
    apiFetch("/api/master/operational-day-auto-config")
      .then((r) => r.json())
      .then((raw) => { if (!cancelled) setSchedule(unwrapApiData(raw) as ScheduleReference); })
      .catch(() => { /* opcional, no crítico */ });
    return () => { cancelled = true; };
  }, []);

  async function saveSchedule() {
    if (!schedule) return;
    setScheduleSaving(true);
    try {
      const resp = await apiFetch("/api/master/operational-day-auto-config", { method: "PUT", body: JSON.stringify(schedule) });
      const raw = await resp.json();
      if (!resp.ok) { showToast("error", raw?.error?.message ?? "No se pudo guardar."); return; }
      setSchedule(unwrapApiData(raw) as ScheduleReference);
      showToast("success", "Horario de referencia guardado.");
    } catch {
      showToast("error", "Error de red al guardar.");
    } finally {
      setScheduleSaving(false);
    }
  }

  // ── Acción: reabrir (solo el día de HOY, AWAITING_REVIEW → ACTIVE) ──
  async function reopenDay(dayId: string, branchCode: string, note: string): Promise<boolean> {
    try {
      const resp = await apiFetch(`/api/master/operations/${dayId}/reopen`, { method: "POST", body: JSON.stringify({ note }) });
      const raw = await resp.json();
      if (!resp.ok) { showToast("error", `${branchCode}: ${raw?.error?.message ?? "No se pudo reabrir."}`); return false; }
      showToast("success", `Día de ${branchCode} reabierto.`);
      setOpenDayId(null);
      await Promise.all([loadPending(), loadLive()]);
      return true;
    } catch { showToast("error", "Error de red al reabrir."); return false; }
  }

  // ── Revisión: abrir un día calcula su resumen y checklist en vivo, sin otro clic ──
  const openReview = useCallback(async (dayId: string | null) => {
    setOpenDayId(dayId);
    setPreview(null);
    if (!dayId) return;
    try {
      const resp = await apiFetch(`/api/branch/operations/${dayId}/close-preview`);
      const raw = await resp.json();
      if (!resp.ok) { showToast("error", raw?.error?.message ?? "No se pudo calcular el día."); return; }
      const data = unwrapApiData(raw) as { summary: DaySummary; checklist: DayChecklist };
      setPreview({ dayId, summary: data.summary, checklist: data.checklist });
    } catch { showToast("error", "Error de red al calcular el día."); }
  }, []);

  async function confirmDay(dayId: string, note: string) {
    try {
      const resp = await apiFetch(`/api/master/operations/${dayId}/confirm`, {
        method: "POST", body: JSON.stringify({ note: note || null }),
      });
      const raw = await resp.json();
      if (!resp.ok) { showToast("error", raw?.error?.message ?? "No se pudo confirmar el día."); return; }
      // Al firmar uno, se abre el siguiente de la cola: se revisa de corrido.
      const idx = pendingRows.findIndex((r) => r.id === dayId);
      const next = idx >= 0 ? (pendingRows[idx + 1] ?? pendingRows.find((r) => r.id !== dayId)) : undefined;
      showToast("success", next ? `Día confirmado. Sigue ${next.branchCode} ${dayLabel(next.businessDate)}.` : "Día confirmado. No quedan días por confirmar.");
      await Promise.all([loadLive(), loadPending()]);
      void openReview(next?.id ?? null);
    } catch { showToast("error", "Error de red al confirmar."); }
  }

  const reviewFor = (dayId: string, branchId: string) => (
    <DayReview
      summary={preview?.dayId === dayId ? preview.summary : null}
      checklist={preview?.dayId === dayId ? preview.checklist : null}
      tolerance={tolFor(branchId)}
      onConfirm={(note) => confirmDay(dayId, note)}
    />
  );

  const todayOpen = useMemo(() => todayCards.find((t) => t.dayId === openDayId) ?? null, [todayCards, openDayId]);
  const selectedHistoryDay = historyDays.find((d) => d.id === selectedHistoryDayId) ?? null;
  const forceBranch = branches.find((b) => b.id === forceBranchId) ?? null;
  const activeTodayCount = liveData?.branches.filter((b) => b.derivedState === "ACTIVE_TODAY").length ?? 0;
  const totalBlockers = liveData?.total ?? 0;
  const pendingReviewCount = liveData?.pendingReviewDaysCount ?? pendingRows.length;
  const outOfTolerance = pendingRows.filter((r) => r.cashDifferenceTotal != null && Math.abs(r.cashDifferenceTotal) > tolFor(r.branchId)).length;

  // ── Render ──
  return (
    <div className="space-y-5">
      <PageHeader
        title="Día operativo"
        description="Confirma cada día de cada sucursal: cuánto se vendió, si la caja cuadró y quién la cerró."
      />

      <nav role="tablist" className="flex items-center gap-0.5 overflow-x-auto border-b border-[var(--color-border)] pb-3">
        {NAV_ITEMS.map(([key, label]) => (
          <button
            key={key} type="button" role="tab" aria-selected={activeTab === key} onClick={() => setActiveTab(key)}
            className="min-h-[40px] whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors"
            style={activeTab === key
              ? { color: "var(--color-text)", background: "var(--color-surface)", boxShadow: "var(--shadow-card)" }
              : { color: "var(--color-text-soft)" }}
          >
            {label}
            {key === "operacion" && pendingReviewCount > 0 && (
              <span className="ml-1.5 rounded-full bg-[var(--color-warning-100)] px-1.5 text-[11px] font-bold text-[var(--color-warning-700)]">{pendingReviewCount}</span>
            )}
          </button>
        ))}
      </nav>

      {/* ═══ POR CONFIRMAR ═══════════════════════════════════════════════════ */}
      {activeTab === "operacion" && (
        <div className="space-y-8">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              { label: "por confirmar", value: pendingReviewCount, color: pendingReviewCount > 0 ? "var(--color-warning-700)" : "var(--color-text)" },
              { label: "con caja fuera de tolerancia", value: outOfTolerance, color: outOfTolerance > 0 ? "var(--color-danger-700)" : "var(--color-text)" },
              { label: "sucursales vendiendo hoy", value: activeTodayCount, color: "var(--color-text)" },
              { label: "atascos (días o cajas viejas abiertas)", value: totalBlockers, color: totalBlockers > 0 ? "var(--color-danger-700)" : "var(--color-text)" },
            ].map((k) => (
              <div key={k.label} className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5">
                <b className="hm-num block text-left text-xl font-bold tabular-nums" style={{ color: k.color }}>{k.value}</b>
                <span className="text-xs text-[var(--color-text-muted)]">{k.label}</span>
              </div>
            ))}
          </div>

          <div className="-mt-5 flex flex-wrap items-center gap-4 text-xs">
            <button type="button" onClick={() => setShowLifecycleInfo((v) => !v)} aria-expanded={showLifecycleInfo} className="font-semibold text-[var(--color-master-700)] hover:underline">
              ¿Cómo funciona?
            </button>
            <button
              type="button"
              onClick={() => { void loadLive(); void loadPending(); }}
              className="ml-auto flex min-h-[32px] items-center gap-1.5 text-[var(--color-text-soft)] hover:text-[var(--color-text)]"
            >
              <RefreshCw className="h-3 w-3" aria-hidden />
              Actualizado {timeAgo(liveUpdatedAt)}
            </button>
          </div>

          {showLifecycleInfo && (
            <Card className="space-y-2 p-4 text-sm leading-relaxed text-[var(--color-text-secondary)]">
              <p>
                Un día que no se confirma <b className="text-[var(--color-text)]">nunca bloquea hoy ni se pierde</b> — cuando pasa su fecha sale de curso
                y espera aquí <Badge variant="warning">Por confirmar</Badge> hasta que Master lo firme, sin caducidad.
              </p>
              <p>Sus cajas sin cerrar pasan a revisión; nada se fuerza en silencio. Lo que está &ldquo;en atención&rdquo; no impide confirmar — solo pide una nota.</p>
            </Card>
          )}

          <div className="space-y-3">
            <SectionHeading
              title="Por confirmar"
              count={pendingRows.length > 0 ? `${pendingRows.length} día(s)` : null}
              subtitle="Del más viejo al más nuevo. Toca un día para revisarlo; al confirmarlo se abre el siguiente."
            />
            {pendingRows.length === 0 ? (
              <Card className="border-dashed p-8 text-center">
                <CheckCircle2 className="mx-auto mb-2 h-6 w-6 text-[var(--color-success-700)]" aria-hidden />
                <p className="text-sm text-[var(--color-text-muted)]">Todos los días están confirmados.</p>
              </Card>
            ) : (
              <div className="space-y-2">
                {pendingRows.map((row) => (
                  <PendingRow
                    key={row.id} row={row} tolerance={tolFor(row.branchId)}
                    open={openDayId === row.id}
                    onToggle={() => void openReview(openDayId === row.id ? null : row.id)}
                  >
                    {reviewFor(row.id, row.branchId)}
                    {row.daysWaiting <= 0 && (
                      <div className="mt-3">
                        <NoteAction
                          label="Reabrir el día de hoy"
                          title={`Reabrir el día de ${row.branchCode}`}
                          help="Vuelve a quedar en curso para seguir vendiendo. Solo funciona para el día de hoy. Escribe el motivo."
                          confirmLabel="Reabrir"
                          onSubmit={(note) => reopenDay(row.id, row.branchCode, note)}
                        />
                      </div>
                    )}
                  </PendingRow>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-3">
            <SectionHeading title="Hoy" subtitle="Días en curso · ventana 06:00 – 06:00. Se confirman cuando termine el día, o antes si ya cerraron." />
            {todayCards.length === 0 ? (
              <Card className="border-dashed p-6 text-center text-sm text-[var(--color-text-muted)]">Ninguna sucursal está vendiendo ahora.</Card>
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {todayCards.map((data) => (
                  <TodayCard key={data.branchId} data={data} open={openDayId === data.dayId} onToggle={() => void openReview(openDayId === data.dayId ? null : data.dayId)} />
                ))}
              </div>
            )}
            {todayOpen && (
              <Card className="space-y-3 p-4">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-[var(--color-text)]">Revisar y cerrar hoy — {todayOpen.branchCode} {todayOpen.branchName}</h3>
                  <Button variant="ghost" size="sm" onClick={() => void openReview(null)}>Cerrar</Button>
                </div>
                {reviewFor(todayOpen.dayId, todayOpen.branchId)}
              </Card>
            )}
          </div>
        </div>
      )}

      {/* ═══ HISTORIAL ═══════════════════════════════════════════════════════ */}
      {activeTab === "historial" && (
        <div className="space-y-3">
          <SectionHeading title="Historial" subtitle="Días confirmados, con los números exactos con que se firmaron." />

          <section className="grid gap-4 lg:grid-cols-[300px_1fr]">
            <div className="space-y-3">
              <Card className="space-y-2 p-3">
                <div className="grid grid-cols-2 gap-2">
                  <label className="grid gap-1 text-xs">
                    <span className="font-semibold text-[var(--color-text-muted)]">Desde</span>
                    <input type="date" className="hm-input text-sm" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
                  </label>
                  <label className="grid gap-1 text-xs">
                    <span className="font-semibold text-[var(--color-text-muted)]">Hasta</span>
                    <input type="date" className="hm-input text-sm" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
                  </label>
                </div>
                <label className="grid gap-1 text-xs">
                  <span className="font-semibold text-[var(--color-text-muted)]">Sucursal</span>
                  <select className="hm-input text-sm" value={historyBranch} onChange={(e) => setHistoryBranch(e.target.value)}>
                    <option value="">Todas</option>
                    {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
                  </select>
                </label>
                <Button variant="secondary" size="sm" loading={historyRefreshing} onClick={loadHistory} icon={<RefreshCw className="h-3.5 w-3.5" />}>
                  Buscar
                </Button>
              </Card>

              <div className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
                {historyDays.map((d) => {
                  const diff = Number(d.cashDifferenceTotal ?? 0);
                  const t = cashDiffTone(diff, tolFor(d.branch.id));
                  return (
                    <button
                      key={d.id} type="button" onClick={() => selectHistoryDay(d.id)} aria-current={selectedHistoryDayId === d.id}
                      className="min-h-[44px] rounded-lg px-3 py-2 text-left text-sm"
                      style={selectedHistoryDayId === d.id
                        ? { background: "var(--color-surface)", border: "1px solid var(--color-border-strong)", boxShadow: "var(--shadow-card)" }
                        : { border: "1px solid transparent" }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold capitalize text-[var(--color-text)]">{weekdayLabel(d.businessDate)} · {d.branch.code}</span>
                        <span className="hm-num text-xs tabular-nums text-[var(--color-text-secondary)]">{money(d.summaryJson?.paidSalesTotal ?? d.salesTotal)}</span>
                      </div>
                      <span className="text-xs font-semibold" style={{ color: t.color }}>
                        Caja: {Math.abs(diff) < 0.005 ? "cuadró" : `${t.label.toLowerCase()} ${money(Math.abs(diff))}`}
                      </span>
                    </button>
                  );
                })}
                {historyDays.length === 0 && (
                  <p className="px-3 py-8 text-center text-sm text-[var(--color-text-muted)]">Sin días confirmados en este rango.</p>
                )}
              </div>
            </div>

            <div>
              {historyReportLoading ? (
                <p className="p-8 text-center text-sm text-[var(--color-text-muted)]" role="status">Cargando el día…</p>
              ) : historyReport && selectedHistoryDay ? (
                <Card className="space-y-3 p-4">
                  <div className="flex flex-wrap items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-[0.9375rem] font-bold capitalize text-[var(--color-text)]">
                        {weekdayLabel(selectedHistoryDay.businessDate)} · {selectedHistoryDay.branch.code} {selectedHistoryDay.branch.name}
                      </p>
                      <p className="text-xs text-[var(--color-text-soft)]">
                        <CheckCircle2 className="mr-1 inline h-3.5 w-3.5 text-[var(--color-success-700)]" aria-hidden />
                        Confirmado{selectedHistoryDay.reviewedBy ? ` por ${selectedHistoryDay.reviewedBy.fullName ?? selectedHistoryDay.reviewedBy.username}` : ""}
                        {historyReport.day?.reviewedAt ? ` · ${new Date(historyReport.day.reviewedAt).toLocaleString("es-NI", { dateStyle: "short", timeStyle: "short" })}` : ""}
                      </p>
                      {historyReport.day?.reviewNote && (
                        <p className="mt-1 text-xs italic text-[var(--color-text-secondary)]">“{historyReport.day.reviewNote}”</p>
                      )}
                    </div>
                    <NoteAction
                      key={selectedHistoryDay.id}
                      label="Revertir confirmación"
                      title={`Revertir ${selectedHistoryDay.branch.code} — ${dayLabel(selectedHistoryDay.businessDate)}`}
                      help="El día vuelve a Por confirmar. Queda en la bitácora con tu nota."
                      confirmLabel="Revertir"
                      onSubmit={(note) => revertDay(selectedHistoryDay.id, note)}
                    />
                  </div>

                  <DayReview summary={historyReport.summary ?? {}} tolerance={tolFor(selectedHistoryDay.branch.id)} />

                  {(historyReport.lateActivity?.count ?? 0) > 0 && (
                    <div className="hm-alert hm-alert-warning">
                      <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                      <div>{historyReport.lateActivity!.count} venta(s) sin internet se subieron después de confirmar — van aparte, no cambian el número firmado.</div>
                    </div>
                  )}
                </Card>
              ) : (
                <EmptyState title="Selecciona un día" description="Elige un día confirmado de la lista para ver cómo se firmó." tone="info" />
              )}
            </div>
          </section>
        </div>
      )}

      {/* ═══ AJUSTES ═════════════════════════════════════════════════════════ */}
      {activeTab === "ajustes" && (
        <div className="space-y-3">
          <SectionHeading title="Ajustes" subtitle="Tolerancia de caja, horario de referencia y herramientas de mantenimiento." />

          <div className="grid gap-3 lg:grid-cols-2">
            <div className="space-y-3">
              <Card className="space-y-3 p-4">
                <div className="hm-section-rule">Tolerancia de diferencia de caja</div>
                {!tolerance ? (
                  <p className="text-sm text-[var(--color-text-muted)]">Cargando…</p>
                ) : (
                  <>
                    <label className="grid gap-1 text-sm">
                      <span className="font-medium text-[var(--color-text-secondary)]">Default global (C$)</span>
                      <input
                        type="number" min="0" step="0.01" value={tolerance.defaultToleranceAmount}
                        onChange={(e) => setTolerance({ ...tolerance, defaultToleranceAmount: Number(e.target.value) || 0 })}
                        className="hm-input w-40 font-mono"
                      />
                    </label>
                    <div className="grid gap-2">
                      {branches.map((b) => (
                        <div key={b.id} className="grid grid-cols-[1fr_auto] items-center gap-3">
                          <span className="text-sm font-semibold text-[var(--color-text)]">{b.code} — {b.name}</span>
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-xs text-[var(--color-text-soft)]">C$</span>
                            <input
                              type="number" min="0" step="0.01" value={tolerance.byBranch[b.id] ?? tolerance.defaultToleranceAmount}
                              onChange={(e) => setTolerance({ ...tolerance, byBranch: { ...tolerance.byBranch, [b.id]: Number(e.target.value) || 0 } })}
                              className="hm-input w-28 font-mono"
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="hm-alert hm-alert-info">Dentro de la tolerancia → OK. Fuera → el checklist lo marca en atención y pide nota al confirmar. Nunca bloquea.</div>
                    <div className="flex justify-end">
                      <Button size="sm" onClick={saveTolerance} loading={toleranceSaving}>Guardar tolerancia</Button>
                    </div>
                  </>
                )}
              </Card>

              <Card className="space-y-3 p-4">
                <div className="hm-section-rule flex items-center gap-1.5"><Clock3 className="h-3.5 w-3.5" /> Horario del negocio</div>
                <p className="text-xs text-[var(--color-text-muted)] leading-relaxed">
                  Ningún horario abre ni cierra el día. <strong className="text-[var(--color-text)]">20 minutos antes del cierre</strong> la caja avisa que hay que contar la gaveta
                  (ej. cierre 17:00 → aviso 16:40).
                </p>
                {!schedule ? (
                  <p className="text-sm text-[var(--color-text-muted)]">Cargando…</p>
                ) : (
                  <>
                    <div className="grid gap-3 sm:grid-cols-3">
                      <label className="grid gap-1 text-xs">
                        <span className="font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Apertura lun–vie</span>
                        <input type="time" className="hm-input text-sm" value={schedule.weekdayOpenTime ?? ""} onChange={(e) => setSchedule({ ...schedule, weekdayOpenTime: e.target.value || null })} />
                      </label>
                      <label className="grid gap-1 text-xs">
                        <span className="font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Apertura sábado</span>
                        <input type="time" className="hm-input text-sm" value={schedule.saturdayOpenTime ?? ""} onChange={(e) => setSchedule({ ...schedule, saturdayOpenTime: e.target.value || null })} />
                      </label>
                      <label className="grid gap-1 text-xs">
                        <span className="font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Apertura domingo</span>
                        <input type="time" className="hm-input text-sm" value={schedule.sundayOpenTime ?? ""} onChange={(e) => setSchedule({ ...schedule, sundayOpenTime: e.target.value || null })} />
                      </label>
                      <label className="grid gap-1 text-xs">
                        <span className="font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Cierre lun–vie</span>
                        <input type="time" className="hm-input text-sm" value={schedule.weekdayCloseTime ?? ""} onChange={(e) => setSchedule({ ...schedule, weekdayCloseTime: e.target.value || null })} />
                      </label>
                      <label className="grid gap-1 text-xs">
                        <span className="font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Cierre sábado</span>
                        <input type="time" className="hm-input text-sm" value={schedule.saturdayCloseTime ?? ""} onChange={(e) => setSchedule({ ...schedule, saturdayCloseTime: e.target.value || null })} />
                      </label>
                      <label className="grid gap-1 text-xs">
                        <span className="font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Cierre domingo</span>
                        <input type="time" className="hm-input text-sm" value={schedule.sundayCloseTime ?? ""} onChange={(e) => setSchedule({ ...schedule, sundayCloseTime: e.target.value || null })} />
                      </label>
                    </div>
                    <div className="flex justify-end">
                      <Button size="sm" onClick={saveSchedule} loading={scheduleSaving}>Guardar horario de referencia</Button>
                    </div>
                  </>
                )}
                <div className="hm-alert hm-alert-info">
                  La hora en que la caja se cierra sola (después del cierre del negocio) se administra aparte, en{" "}
                  <a href="/app/master/settings/cash-auto-close" className="font-semibold text-[var(--color-master-700)] hover:underline">Cierre automático de cajas</a>.
                </div>
              </Card>
            </div>

            <div className="space-y-3">
              <Card className="space-y-2 p-4">
                <div className="hm-section-rule">Días que no se confirman en su fecha</div>
                <p className="text-sm text-[var(--color-text-secondary)] leading-relaxed">
                  <b>Pendiente, nunca bloquea</b> <Badge variant="success">siempre activo</Badge> — el día viejo pasa a la cola de confirmación; hoy abre normal; Master lo firma cuando puede, sin caducidad.
                </p>
                <div className="hm-alert hm-alert-info">Ningún proceso automático confirma un día ni vacía la cola — solo un Master real, con firma.</div>
              </Card>

              <Card className="space-y-2 p-4">
                <div className="hm-section-rule">Herramientas de fuerza</div>
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm text-[var(--color-text-secondary)] leading-relaxed">Escáner de cajas atascadas. Uso excepcional, auditado.</p>
                  <Button variant="secondary" size="sm" onClick={() => setForceOpen((v) => !v)} icon={<Wrench className="h-3.5 w-3.5" />}>
                    {forceOpen ? "Cerrar" : "Abrir"}
                  </Button>
                </div>
                {forceOpen && (
                  <div className="space-y-2 pt-2">
                    <label className="grid gap-1 text-xs">
                      <span className="flex items-center gap-1 font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">
                        <Building2 style={{ width: "0.75rem", height: "0.75rem" }} /> Sucursal a escanear
                      </span>
                      <select className="hm-input text-sm" value={forceBranchId} onChange={(e) => setForceBranchId(e.target.value)}>
                        <option value="">Selecciona una sucursal…</option>
                        {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
                      </select>
                    </label>
                    {forceBranchId && forceBranch && (
                      <OperationalDayScanner
                        key={forceBranchId} branchId={forceBranchId} branchCode={forceBranch.code}
                        onResolved={async () => { await Promise.all([loadLive(), loadPending()]); }}
                      />
                    )}
                  </div>
                )}
              </Card>

              <Card className="space-y-1.5 p-4">
                <div className="hm-section-rule">Integridad</div>
                <div className="flex justify-between text-sm"><span className="text-[var(--color-text-muted)]">Aritmética de dinero</span><b>Decimal exacto</b></div>
                <div className="flex justify-between text-sm"><span className="text-[var(--color-text-muted)]">Reporte confirmado</span><b>Snapshot inmutable</b></div>
                <div className="flex justify-between text-sm"><span className="text-[var(--color-text-muted)]">Actividad tardía</span><b>Se muestra aparte</b></div>
                <div className="flex justify-between text-sm"><span className="text-[var(--color-text-muted)]">Día sin confirmar</span><b>Cola sin caducidad</b></div>
              </Card>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Cola de confirmación pendiente — fila ───────────────────────────────────

function PendingRow({
  row, tolerance, open, onToggle, children,
}: {
  row: PendingReviewDayRow;
  tolerance: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const detail = row.attention.openOrReconcilingCashSessionsCount > 0
    ? `⚠ ${row.attention.openOrReconcilingCashSessionsCount} caja(s) siguen abiertas`
    : row.attention.autoClosedPendingReviewCount > 0
      ? `⚠ ${row.attention.autoClosedPendingReviewCount} caja(s) se cerraron solas sin contar`
      : null;
  const diff = row.cashDifferenceTotal;
  // Caja sin contar: la diferencia queda en 0 y no es "Cuadró".
  const uncounted = row.attention.openOrReconcilingCashSessionsCount > 0 || row.attention.autoClosedPendingReviewCount > 0;
  const t = diff == null || uncounted ? null : cashDiffTone(diff, tolerance);

  return (
    <div
      className="overflow-hidden rounded-xl border bg-[var(--color-surface)]"
      style={{ borderColor: open ? "var(--color-border-strong)" : "var(--color-border)", boxShadow: open ? "var(--shadow-card)" : undefined }}
    >
      <button
        type="button" onClick={onToggle} aria-expanded={open}
        className="grid w-full grid-cols-[1fr_auto] gap-x-4 gap-y-2 p-4 text-left hover:bg-[var(--color-surface-alt)] sm:grid-cols-[8.5rem_1fr_auto_auto_auto] sm:items-center"
      >
        <div>
          <div className="text-sm font-bold capitalize text-[var(--color-text)]">{weekdayLabel(row.businessDate)}</div>
          <div className="text-xs text-[var(--color-text-soft)]">{waitingLabel(row.daysWaiting)}</div>
        </div>

        <div className="min-w-0 sm:order-none">
          <div className="truncate text-sm font-semibold text-[var(--color-text)]">{row.branchName}</div>
          {detail && <div className="text-xs font-semibold text-[var(--color-warning-700)]">{detail}</div>}
        </div>

        <div className="text-right sm:min-w-[7.5rem]">
          <div className="hm-num text-sm font-bold tabular-nums text-[var(--color-text)]">{money(row.salesTotal)}</div>
          <div className="text-[11px] text-[var(--color-text-soft)]">{row.paidSalesCount != null ? `${row.paidSalesCount} venta(s)` : "ventas"}</div>
        </div>

        <div className="sm:min-w-[8.5rem] sm:text-right">
          {t ? (
            <>
              <div className="hm-num text-sm font-bold tabular-nums" style={{ color: t.color }}>
                {Math.abs(diff!) < 0.005 ? "Cuadró" : `${t.label} ${money(Math.abs(diff!))}`}
              </div>
              <div className="text-[11px] text-[var(--color-text-soft)]">
                {Math.abs(diff!) > tolerance ? "fuera de tolerancia" : "caja"}
              </div>
            </>
          ) : (
            <>
              {uncounted && <div className="text-sm font-bold text-[var(--color-warning-700)]">Sin contar</div>}
              <div className="hm-num text-xs text-[var(--color-text-muted)]">esperado {money(row.expectedCashTotal)}</div>
            </>
          )}
        </div>

        <span className="col-span-2 inline-flex min-h-[36px] items-center justify-center gap-1 rounded-lg border border-[var(--color-border-strong)] px-3 text-xs font-semibold text-[var(--color-text)] sm:col-span-1">
          {open ? "Cerrar" : "Revisar"}
          <ChevronDown className={`h-3.5 w-3.5 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`} aria-hidden />
        </span>
      </button>

      {open && <div className="border-t border-[var(--color-border)] bg-[var(--color-surface-muted)] p-3 sm:p-4">{children}</div>}
    </div>
  );
}

// ── Acción con nota obligatoria (reabrir / revertir), en el mismo lugar ─────

function NoteAction({
  label, title, help, confirmLabel, onSubmit,
}: {
  label: string;
  title: string;
  help: string;
  confirmLabel: string;
  onSubmit: (note: string) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <Button variant="ghost" size="sm" className="text-[var(--color-warning-700)]" onClick={() => setOpen(true)}>
        {label}
      </Button>
    );
  }
  return (
    <div className="w-full space-y-2 rounded-lg border border-[var(--color-warning-200)] bg-[var(--color-surface)] p-3">
      <p className="text-sm font-bold text-[var(--color-text)]">{title}</p>
      <p className="text-xs text-[var(--color-text-muted)]">{help}</p>
      <textarea
        autoFocus rows={2} value={note} onChange={(e) => setNote(e.target.value)}
        placeholder="Motivo…" className="hm-input w-full text-sm" aria-label="Motivo"
      />
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => { setOpen(false); setNote(""); }}>Cancelar</Button>
        <Button
          variant="primary" size="sm" loading={busy} disabled={!note.trim()}
          onClick={async () => {
            setBusy(true);
            try { if (await onSubmit(note.trim())) { setOpen(false); setNote(""); } } finally { setBusy(false); }
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}

// ── Hoy — tarjeta compacta por sucursal en curso ────────────────────────────

function TodayCard({ data, open, onToggle }: { data: TodayCardData; open: boolean; onToggle: () => void }) {
  return (
    <Card className="p-4" style={open ? { borderColor: "var(--color-border-strong)" } : undefined}>
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-bold text-[var(--color-text)]">
          <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-[var(--color-success-600)] animate-pulse-soft motion-reduce:animate-none" aria-hidden />
          {data.branchName}
        </div>
        <span className="text-xs text-[var(--color-text-soft)]">desde {fmtTimeShort(data.openedAt)}</span>
      </div>
      <div className="space-y-1 text-sm">
        <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">Ventas pagadas</span><b className="hm-num tabular-nums">{money(data.paidOrdersTotal)}</b></div>
        <div className="flex justify-between"><span className="text-[var(--color-text-muted)]">Efectivo que debe haber</span><b className="hm-num tabular-nums">{money(data.expectedCashTotal)}</b></div>
      </div>
      <div className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--color-border)] pt-3">
        <span className="text-xs text-[var(--color-text-soft)]">{data.openCashSessionsCount} caja{data.openCashSessionsCount !== 1 ? "s" : ""} abierta{data.openCashSessionsCount !== 1 ? "s" : ""}</span>
        <Button variant="secondary" size="sm" onClick={onToggle} aria-expanded={open}>{open ? "Cerrar revisión" : "Revisar y cerrar"}</Button>
      </div>
    </Card>
  );
}
