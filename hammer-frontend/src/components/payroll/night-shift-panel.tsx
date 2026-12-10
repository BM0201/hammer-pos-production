"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Moon } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { fmtTimeShort } from "@/lib/format";
import { localToday } from "@/components/cash-session/attendance-roll-call-modal";

type NightStaff = {
  id: string;
  fullName: string;
  position: string;
  openSince: string | null;
  last: { arrivalAt: string; departureAt: string } | null;
};

/**
 * Turno de noche en Mi día: el CPF (guarda) marca su llegada en la tarde y su
 * retiro en la mañana. Se oculta si la sucursal no tiene personal de noche o
 * el usuario no tiene permiso.
 */
export function NightShiftPanel({ branchId }: { branchId: string }) {
  const [staff, setStaff] = useState<NightStaff[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiFetch(`/api/payroll/attendance/night?branchId=${encodeURIComponent(branchId)}&date=${localToday()}`);
      setStaff(r.ok ? (unwrapApiData(await r.json()) as { staff: NightStaff[] }).staff : null);
    } catch {
      setStaff(null);
    }
  }, [branchId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!staff || staff.length === 0) return null;

  const mark = async (person: NightStaff, action: "ARRIVE" | "LEAVE") => {
    setBusyId(person.id);
    try {
      const r = await apiFetch("/api/payroll/attendance/night", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId, date: localToday(), employeeId: person.id, action }),
      });
      const raw = (await r.json()) as { error?: { message?: string } };
      if (!r.ok) {
        toast.error(raw?.error?.message ?? "No se pudo marcar");
        return;
      }
      toast.success(action === "ARRIVE" ? `Llegada de ${person.fullName} marcada` : `Retiro de ${person.fullName} marcado`);
      await load();
    } catch {
      toast.error("Error de conexión");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="flex flex-col gap-3" data-testid="night-shift-panel">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--color-text)]">
        <span className="text-[var(--color-text-muted)]" aria-hidden><Moon className="h-4 w-4" /></span>
        Turno de noche
      </h2>
      <ul className="flex flex-col divide-y divide-[var(--color-border)]">
        {staff.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="text-sm font-medium text-[var(--color-text)]">{p.fullName}</p>
              <p className="text-xs text-[var(--color-text-muted)]">
                {p.openSince
                  ? `En turno desde ${fmtTimeShort(p.openSince)}`
                  : p.last
                    ? `Último turno: ${fmtTimeShort(p.last.arrivalAt)} – ${fmtTimeShort(p.last.departureAt)}`
                    : "Sin marcar"}
              </p>
            </div>
            {p.openSince ? (
              <Button size="sm" variant="secondary" disabled={busyId === p.id} onClick={() => void mark(p, "LEAVE")}>Marcar retiro</Button>
            ) : (
              <Button size="sm" disabled={busyId === p.id} onClick={() => void mark(p, "ARRIVE")}>Marcar llegada</Button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}
