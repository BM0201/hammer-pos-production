"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { CheckCircle2, ClipboardCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { fmtTimeNumeric } from "@/lib/format";

/**
 * Asistencia de hoy en el Centro de operaciones: el Master confirma aquí los
 * pases sin ir a RRHH › Asistencia. Usa los mismos endpoints: pases PENDING
 * (los tomó el cajero en el POS) → /confirm con las correcciones; sucursal sin
 * pase hoy → el Master lo toma a mano (POST roll-call) y lo confirma enseguida.
 * Llegó tarde o falta justificada (con nota) se corrigen en RRHH.
 */

type Status = "PRESENT" | "PRESENT_LATE" | "UNJUSTIFIED" | "JUSTIFIED";
type Branch = { id: string; code: string; name: string };
type Person = { id: string; fullName: string; position: string; status: Status; arrivalAt: string | null };
type Row = {
  key: string;
  branch: Branch;
  date: string;
  /** pending: lo tomó el cajero, falta confirmar · missing: nadie pasó lista hoy · done: confirmado/tomado */
  kind: "pending" | "missing" | "done";
  rollCallId?: string;
  people: Person[];
  presentCount?: number | null;
  absentCount?: number | null;
};

type PendingRollCall = {
  id: string;
  date: string;
  branch: Branch;
  marks: Array<{ employeeId: string; status: Status; arrivalAt: string | null; employee: { fullName: string; position: string } }>;
};
type TodayRollCall = {
  taken: boolean;
  reviewStatus: string | null;
  presentCount: number | null;
  absentCount: number | null;
  roster: Array<{ id: string; fullName: string; position: string }>;
  /** faltas del día: quien no aparece aquí vino */
  marks?: Array<{ employeeId: string; kind: string }>;
};

const attended = (s: Status) => s === "PRESENT" || s === "PRESENT_LATE";
const STATUS_NOTE: Partial<Record<Status, string>> = { PRESENT_LATE: "llegó tarde", JUSTIFIED: "falta justificada" };

function todayManaguaYmd(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Managua", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function dayLabel(ymd: string, today: string): string {
  if (ymd === today) return "hoy";
  return new Date(`${ymd}T12:00:00Z`).toLocaleDateString("es-NI", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

async function errorOf(r: Response, fallback: string): Promise<string> {
  const raw = (await r.json().catch(() => null)) as { error?: { message?: string } } | null;
  return raw?.error?.message ?? fallback;
}

/** readOnly (perfil Consulta): solo muestra quién vino, sin confirmar ni marcar. */
export function AttendanceTodayCard({ branches, readOnly = false }: { branches: Branch[]; readOnly?: boolean }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  // Presente/Ausente que el Master cambió, por fila y empleado.
  const [choices, setChoices] = useState<Record<string, Record<string, Status>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const today = todayManaguaYmd();
  // El Centro re-arma la lista en cada sondeo: se compara por contenido para no recargar de más.
  const branchKey = JSON.stringify(branches);

  const load = useCallback(async () => {
    const list = JSON.parse(branchKey) as Branch[];
    try {
      const [pendingRes, ...todayRes] = await Promise.all([
        apiFetch("/api/payroll/attendance/roll-call/pending"),
        ...list.map((b) => apiFetch(`/api/payroll/attendance/roll-call?branchId=${b.id}&date=${today}`)),
      ]);
      if (!pendingRes.ok) return; // solo Master: sin acceso, la tarjeta no se muestra
      const pending = (unwrapApiData(await pendingRes.json()) as PendingRollCall[]) ?? [];
      const next: Row[] = pending.map((rc) => ({
        key: rc.id,
        branch: rc.branch,
        date: rc.date.slice(0, 10),
        kind: "pending",
        rollCallId: rc.id,
        people: rc.marks.map((m) => ({ id: m.employeeId, fullName: m.employee.fullName, position: m.employee.position, status: m.status, arrivalAt: m.arrivalAt })),
      }));
      for (let i = 0; i < list.length; i++) {
        const b = list[i];
        if (next.some((r) => r.branch.id === b.id && r.date === today)) continue;
        if (!todayRes[i].ok) continue;
        const rc = unwrapApiData(await todayRes[i].json()) as TodayRollCall;
        if (!rc.taken) {
          if (rc.roster.length === 0) continue; // sucursal sin personal
          next.push({
            key: `missing-${b.id}`, branch: b, date: today, kind: "missing",
            people: rc.roster.map((e) => ({ ...e, status: "PRESENT", arrivalAt: null })),
          });
        } else {
          const absent = new Set((rc.marks ?? []).map((m) => m.employeeId));
          next.push({
            key: `done-${b.id}`, branch: b, date: today, kind: "done", presentCount: rc.presentCount, absentCount: rc.absentCount,
            people: rc.roster.map((e) => ({ ...e, status: absent.has(e.id) ? "UNJUSTIFIED" : "PRESENT", arrivalAt: null })),
          });
        }
      }
      // Lo que falta primero; lo de días anteriores antes que hoy.
      const order = { pending: 0, missing: 1, done: 2 };
      next.sort((a, b) => order[a.kind] - order[b.kind] || a.date.localeCompare(b.date) || a.branch.code.localeCompare(b.branch.code));
      setRows(next);
      setChoices({});
    } catch {
      /* el resto del Centro sigue funcionando */
    }
  }, [branchKey, today]);

  useEffect(() => { void load(); }, [load]);

  const statusOf = (row: Row, p: Person): Status => choices[row.key]?.[p.id] ?? p.status;

  const choose = (row: Row, p: Person, present: boolean) => {
    // Tocar el grupo en que ya está no borra el matiz (tarde / justificada).
    if (attended(statusOf(row, p)) === present) return;
    const status: Status = present ? (attended(p.status) ? p.status : "PRESENT") : (attended(p.status) ? "UNJUSTIFIED" : p.status);
    setChoices((prev) => ({ ...prev, [row.key]: { ...prev[row.key], [p.id]: status } }));
  };

  /** Confirma una fila; devuelve true si quedó confirmada. */
  const confirmRow = async (row: Row): Promise<boolean> => {
    let rollCallId = row.rollCallId;
    let corrections: Array<{ employeeId: string; status: Status }> = [];
    if (row.kind === "missing") {
      const r = await apiFetch("/api/payroll/attendance/roll-call", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId: row.branch.id, date: row.date, entries: row.people.map((p) => ({ employeeId: p.id, status: statusOf(row, p) })) }),
      });
      if (!r.ok) { toast.error(`${row.branch.code}: ${await errorOf(r, "no se pudo guardar el pase")}`); return false; }
      rollCallId = (unwrapApiData(await r.json()) as { rollCall: { id: string } }).rollCall.id;
    } else {
      corrections = row.people.filter((p) => statusOf(row, p) !== p.status).map((p) => ({ employeeId: p.id, status: statusOf(row, p) }));
    }
    const r = await apiFetch(`/api/payroll/attendance/roll-call/${rollCallId}/confirm`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ corrections }),
    });
    if (!r.ok) { toast.error(`${row.branch.code}: ${await errorOf(r, "no se pudo confirmar")}`); return false; }
    return true;
  };

  const run = async (target: Row[], tag: string) => {
    setBusy(tag);
    try {
      let okCount = 0;
      for (const row of target) if (await confirmRow(row)) okCount++;
      if (okCount > 0) toast.success(okCount === 1 ? "Asistencia confirmada" : `Asistencia confirmada en ${okCount} sucursales`);
      await load();
    } catch {
      toast.error("Error de conexión al confirmar la asistencia");
    } finally {
      setBusy(null);
    }
  };

  if (!rows || rows.length === 0) return null;
  const open = rows.filter((r) => r.kind !== "done");
  const done = rows.filter((r) => r.kind === "done");
  const accent = open.length > 0 ? "var(--color-warning-600)" : "var(--color-success-600)";

  if (readOnly) {
    return (
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-3">
        <p className="flex items-center gap-2 text-[12px] font-semibold" style={{ color: "var(--color-text)" }}>
          <ClipboardCheck className="h-4 w-4" style={{ color: "var(--color-text-muted)" }} /> Quién vino hoy
        </p>
        {rows.filter((r) => r.date === today).map((row) => (
          <div key={row.key} className="mt-2.5">
            <p className="text-[12.5px] font-semibold" style={{ color: "var(--color-text)" }}>
              {row.branch.code} — {row.branch.name}
              {row.kind === "pending" && <span className="ml-1.5 text-[11px] font-normal" style={{ color: "var(--color-text-muted)" }}>· falta que el Master confirme</span>}
            </p>
            {row.kind === "missing" ? (
              <p className="text-[11.5px]" style={{ color: "var(--color-text-muted)" }}>Todavía no pasan lista.</p>
            ) : (
              <ul className="mt-1 flex flex-wrap gap-1.5">
                {row.people.map((p) => {
                  const here = attended(p.status);
                  return (
                    <li
                      key={p.id}
                      className="rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium"
                      style={{ color: here ? "var(--color-success-700)" : "var(--color-danger-700)", borderColor: here ? "var(--color-success-200)" : "var(--color-danger-200)" }}
                    >
                      {p.fullName} · {here ? "presente" : "ausente"}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      className="rounded-lg border px-3.5 py-3"
      style={{ background: `color-mix(in srgb, ${accent} 5%, transparent)`, borderColor: `color-mix(in srgb, ${accent} 25%, transparent)` }}
    >
      <div className="flex flex-wrap items-center gap-3">
        <ClipboardCheck className="h-4 w-4 flex-shrink-0" style={{ color: accent }} />
        <div className="min-w-[200px] flex-1">
          <p className="text-[12px] font-semibold" style={{ color: "var(--color-text)" }}>
            Asistencia de hoy
            <span
              className="ml-2 rounded-full border px-2 py-0.5 align-middle text-[10px] font-bold uppercase tracking-wide"
              style={{ color: accent, borderColor: `color-mix(in srgb, ${accent} 40%, transparent)` }}
            >
              {open.length > 0 ? `${open.length} por confirmar` : "confirmada"}
            </span>
          </p>
          {open.length > 0 && (
            <p className="text-[11px]" style={{ color: "var(--color-text-muted)" }}>
              Revisa Presente/Ausente y confirma. Llegó tarde o falta justificada con nota: RRHH › Asistencia.
            </p>
          )}
        </div>
        {open.length > 1 && (
          <Button size="sm" icon={<CheckCircle2 className="h-3.5 w-3.5" />} loading={busy === "all"} disabled={busy !== null} onClick={() => void run(open, "all")}>
            Confirmar todas ({open.length})
          </Button>
        )}
      </div>

      {open.map((row) => (
        <div key={row.key} className="mt-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-2.5">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <p className="text-[12.5px] font-semibold" style={{ color: "var(--color-text)" }}>
              {row.branch.code} — {row.branch.name}
              <span className="ml-1.5 text-[11px] font-normal" style={{ color: "var(--color-text-muted)" }}>
                · {dayLabel(row.date, today)} · {row.kind === "missing" ? "nadie pasó lista: márcala tú" : "la pasó el cajero"}
              </span>
            </p>
            <Button size="sm" variant="secondary" loading={busy === row.key} disabled={busy !== null} onClick={() => void run([row], row.key)}>
              {row.kind === "missing" ? "Guardar y confirmar" : "Confirmar"}
            </Button>
          </div>
          <ul className="divide-y divide-[var(--color-border)]">
            {row.people.map((p) => {
              const s = statusOf(row, p);
              const here = attended(s);
              return (
                <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-medium" style={{ color: "var(--color-text)" }}>{p.fullName}</p>
                    <p className="text-[11px]" style={{ color: "var(--color-text-muted)" }}>
                      {p.position}
                      {p.arrivalAt && here ? ` · llegó ${fmtTimeNumeric(p.arrivalAt)}` : ""}
                      {STATUS_NOTE[s] ? ` · ${STATUS_NOTE[s]}` : ""}
                    </p>
                  </div>
                  <div className="flex gap-1" role="radiogroup" aria-label={`Asistencia de ${p.fullName}`}>
                    {([true, false] as const).map((present) => {
                      const active = here === present;
                      const tone = present ? "var(--color-success-600)" : "var(--color-danger-600)";
                      return (
                        <button
                          key={String(present)}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          disabled={busy !== null}
                          onClick={() => choose(row, p, present)}
                          className="min-h-[36px] rounded-md border px-3 text-[12px] font-semibold transition-colors disabled:opacity-50"
                          style={active
                            ? { background: tone, borderColor: "transparent", color: "white" }
                            : { background: "var(--color-surface-alt)", borderColor: "var(--color-border)", color: "var(--color-text-muted)" }}
                        >
                          {present ? "Presente" : "Ausente"}
                        </button>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      ))}

      {done.length > 0 && (
        <p className="mt-2 text-[11.5px]" style={{ color: "var(--color-text-muted)" }}>
          <CheckCircle2 className="mr-1 inline h-3.5 w-3.5 align-[-2px]" style={{ color: "var(--color-success-600)" }} />
          Ya confirmada hoy:{" "}
          {done.map((r) => `${r.branch.code} (presentes ${r.presentCount ?? 0}, ausentes ${r.absentCount ?? 0})`).join(" · ")}
        </p>
      )}
    </div>
  );
}
