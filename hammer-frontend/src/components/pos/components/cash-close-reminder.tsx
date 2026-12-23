"use client";

import { useEffect, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Dialog } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { fmtTimeShort } from "@/lib/format";

const SNOOZE_MINUTES = 5;
/** El recordatorio de gastos pide abrir el formulario de "Salida de dinero" si ya se está en Caja. */
export const OPEN_EXPENSE_FORM_EVENT = "hammer:open-expense-form";
/** Hora (Managua) desde la que se recuerda anotar los gastos pagados con la gaveta. */
const EXPENSE_REMINDER_HOUR = 12;

/** Fecha y hora de Managua (UTC-6, sin horario de verano) de un instante. */
function managuaClock(now: number) {
  const local = new Date(now - 6 * 3_600_000).toISOString();
  return { day: local.slice(0, 10), hour: Number(local.slice(11, 13)) };
}

/** Toca recordar los gastos: ya es mediodía en Managua y hoy nadie le dio OK. */
export function expenseReminderDue(now: number, ackedDay: string | null): boolean {
  const { day, hour } = managuaClock(now);
  return hour >= EXPENSE_REMINDER_HOUR && ackedDay !== day;
}

export type CloseReminderPhase = "none" | "soon" | "overdue";

/** "soon" desde que empieza el conteo (la API lo pone 20 min antes del cierre), "overdue" pasada la hora. */
export function closeReminderPhase(now: number, countFrom: number, closeAt: number): CloseReminderPhase {
  if (now >= closeAt) return "overdue";
  return now >= countFrom ? "soon" : "none";
}

/**
 * Aviso antes del cierre automático de la caja: primero contar la gaveta,
 * luego cerrar con lo contado y decidir el destino del dinero. Sin él, el
 * cron cerraba la caja sola y el destino del efectivo quedaba sin declarar.
 * Solo para quien opera una caja abierta. No se quita tocando afuera: solo con
 * sus botones (contar, o posponer unos minutos y vuelve a salir).
 * Mientras no toca el cierre, desde mediodía recuerda anotar los gastos.
 */
export function CashCloseReminder({ closeAt, countFrom, cashSessionId, branchId }: { closeAt: string | null; countFrom: string | null; cashSessionId: string | null; branchId: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const [now, setNow] = useState(() => Date.now());
  const [snoozedUntil, setSnoozedUntil] = useState(0);
  const snoozeKey = `hammer-close-reminder:${cashSessionId ?? ""}`;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    try { setSnoozedUntil(Number(sessionStorage.getItem(snoozeKey)) || 0); } catch { setSnoozedUntil(0); }
  }, [snoozeKey]);

  const closeAtMs = closeAt ? Date.parse(closeAt) : NaN;
  const countFromMs = countFrom ? Date.parse(countFrom) : NaN;
  const phase = Number.isFinite(closeAtMs) && Number.isFinite(countFromMs) ? closeReminderPhase(now, countFromMs, closeAtMs) : "none";
  if (!cashSessionId) return null;
  if (phase === "none") return <ExpenseReminder branchId={branchId} now={now} />;
  // En la pantalla Caja el conteo ya está a la mano; allí lo avisa el propio panel.
  if (now < snoozedUntil || pathname === "/app/branch/cash") return null;

  function snooze() {
    const until = Date.now() + SNOOZE_MINUTES * 60_000;
    try { sessionStorage.setItem(snoozeKey, String(until)); } catch { /* sin almacenamiento: solo esta pantalla */ }
    setSnoozedUntil(until);
  }

  const time = fmtTimeShort(closeAt!);
  const minutesLeft = Math.max(1, Math.ceil((closeAtMs - now) / 60_000));

  return (
    <Dialog
      size="sm"
      sticky
      onClose={snooze}
      title={phase === "soon" ? "El día está por terminar" : "Ya es hora de cerrar la caja"}
      subtitle={phase === "soon" ? `La caja se cierra sola a las ${time} (faltan ${minutesLeft} min).` : `Pasó la hora de cierre (${time}).`}
      footer={
        <>
          <Button variant="secondary" onClick={snooze}>Recordarme en {SNOOZE_MINUTES} min</Button>
          <Button data-autofocus onClick={() => router.push("/app/branch/cash?cerrar=1")}>Contar ahora</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-[var(--color-text-secondary)]" data-testid="cash-close-reminder">
        <p>
          Hay que decidir a dónde va el dinero de la gaveta, <strong className="text-[var(--color-text)]">pero antes hay que contar cuánto hay</strong>.
          {phase === "overdue" ? " Si no la cierras tú, el sistema la cierra solo y queda pendiente de revisión, sin destino declarado." : ""}
        </p>
        <ol className="space-y-2">
          {[
            "Anota primero lo que se pagó con la gaveta hoy: Caja › Salida de dinero de la caja.",
            "Cuenta la gaveta billete por billete: cuántos de C$500, de C$100…",
            "Cierra la caja con ese total. Lo que debía haber se ve después.",
            "El sencillo se queda y el resto queda guardado. Si alguien se llevó dinero, lo anotas al cerrar.",
          ].map((step, i) => (
            <li key={step} className="flex items-start gap-2.5">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--color-surface-alt)] text-xs font-bold text-[var(--color-text)]">{i + 1}</span>
              <span className="pt-0.5">{step}</span>
            </li>
          ))}
        </ol>
      </div>
    </Dialog>
  );
}

/**
 * Recordatorio de gastos: desde mediodía, una vez al día por sucursal. Los pagos
 * hechos con la gaveta que nadie anota salen como faltante al cierre. Dice la
 * ruta para anotarlos y no se quita hasta que alguien toca uno de sus botones.
 */
function ExpenseReminder({ branchId, now }: { branchId: string; now: number }) {
  const pathname = usePathname();
  const router = useRouter();
  const ackKey = `hammer-expense-reminder:${branchId}`;
  // undefined = todavía no se leyó el almacenamiento (evita un destello del aviso ya aceptado).
  const [ackedDay, setAckedDay] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    try { setAckedDay(localStorage.getItem(ackKey)); } catch { setAckedDay(null); }
  }, [ackKey]);

  if (ackedDay === undefined || !expenseReminderDue(now, ackedDay)) return null;

  function acknowledge() {
    const { day } = managuaClock(Date.now());
    try { localStorage.setItem(ackKey, day); } catch { /* sin almacenamiento: vale para esta pantalla */ }
    setAckedDay(day);
  }

  function goRegister() {
    acknowledge();
    if (pathname === "/app/branch/cash") window.dispatchEvent(new Event(OPEN_EXPENSE_FORM_EVENT));
    else router.push("/app/branch/cash?gasto=1");
  }

  return (
    <Dialog
      size="sm"
      sticky
      onClose={acknowledge}
      title="¿Se pagó algo con el dinero de la caja?"
      subtitle="Recordatorio de mediodía"
      footer={
        <>
          <Button variant="secondary" onClick={acknowledge}>OK, ya está todo anotado</Button>
          <Button data-autofocus onClick={goRegister}>Anotar un gasto</Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-[var(--color-text-secondary)]" data-testid="expense-reminder">
        <p>
          Todo lo que se paga con la gaveta (alcaldía, luz, comida, transporte, compras) <strong className="text-[var(--color-text)]">se anota el mismo día</strong>.
          Si no, la caja sale con faltante al cierre.
        </p>
        <ol className="space-y-2">
          {[
            "Entra a Caja, en el menú de la izquierda.",
            "En «Salida de dinero de la caja» toca «Registrar salida».",
            "Elige qué fue, pon el monto y confirma.",
          ].map((step, i) => (
            <li key={step} className="flex items-start gap-2.5">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--color-surface-alt)] text-xs font-bold text-[var(--color-text)]">{i + 1}</span>
              <span className="pt-0.5">{step}</span>
            </li>
          ))}
        </ol>
      </div>
    </Dialog>
  );
}
