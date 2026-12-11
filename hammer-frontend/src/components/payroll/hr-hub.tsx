"use client";

import { useEffect, useState } from "react";
import type { Route } from "next";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  Calculator,
  CalendarClock,
  CalendarDays,
  ChevronRight,
  ClipboardCheck,
  DollarSign,
  Gift,
  History,
  KeyRound,
  Moon,
  UserX,
  Users,
} from "lucide-react";
import { unwrapApiData } from "@/lib/client/api";
import { useSession } from "@/lib/client/session";
import { canInAnyAssignedBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { UsersAdmin } from "@/components/users/users-admin";
import { EmployeeManager } from "@/components/payroll/employee-manager";
import { BiweeklyCutsPanel } from "@/components/payroll/biweekly-cuts-panel";
import { AguinaldoCalculator } from "@/components/payroll/aguinaldo-calculator";
import { AttendanceTodayCard } from "@/components/payroll/attendance-today-card";
import { NightShiftPanel } from "@/components/payroll/night-shift-panel";

/**
 * RRHH en una sola puerta: una portada con lo que el dueño quiere hacer,
 * agrupado en palabras simples; cada tarjeta abre su sección (?sec=…, con
 * enlace propio y "volver"). Las secciones reusan las pantallas que ya
 * existían — aquí no hay lógica nueva de planilla ni de asistencia.
 */

type Branch = { id: string; code: string; name: string };
type Employee = {
  id: string;
  fullName: string;
  position: string;
  branchId: string;
  monthlySalary: string;
  startDate: string;
  isActive: boolean;
  lastLiquidationAt?: string | null;
  branch: { code: string };
};

const SECTIONS = [
  { key: "hoy", group: "El día a día", icon: ClipboardCheck, title: "Asistencia de hoy", desc: "Quién vino hoy a cada sucursal. Confirma el pase de lista, o pásalo tú si nadie lo hizo." },
  { key: "noche", group: "El día a día", icon: Moon, title: "Turno de noche", desc: "El guarda (CPF): marca cuando llega en la tarde y cuando se va en la mañana." },
  { key: "faltas", group: "El día a día", icon: UserX, title: "Tardes y faltas", desc: "Marca llegadas tarde, faltas y permisos justificados." },
  { key: "calendario", group: "El día a día", icon: CalendarDays, title: "Calendario", desc: "La asistencia de cada trabajador, día por día." },
  { key: "trabajadores", group: "Tus trabajadores", icon: Users, title: "Trabajadores", desc: "Lista, agregar uno nuevo, puesto, salario, vacaciones y liquidación." },
  { key: "planilla", group: "Pagos y prestaciones", icon: Calculator, title: "Planilla", desc: "Calcula la nómina del mes, con INSS, IR y lo que le queda a cada uno." },
  { key: "quincenas", group: "Pagos y prestaciones", icon: CalendarClock, title: "Pagar quincenas", desc: "El pago del 15 y del fin de mes." },
  { key: "aguinaldo", group: "Pagos y prestaciones", icon: Gift, title: "Aguinaldo", desc: "Cuánto le toca a cada trabajador en diciembre y el total a pagar." },
  { key: "prestamos", group: "Pagos y prestaciones", icon: DollarSign, title: "Préstamos", desc: "Adelantos y préstamos a trabajadores, y lo que deben." },
  { key: "historial", group: "Pagos y prestaciones", icon: History, title: "Historial de pagos", desc: "Todo lo que ya se pagó." },
  { key: "usuarios", group: "Acceso al sistema", icon: KeyRound, title: "Usuarios y permisos", desc: "Quién entra a Hammer, con qué clave y qué puede hacer." },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];
const PAY_GROUP = "Pagos y prestaciones";

function NightShiftSection({ employees, branches, loaded }: { employees: Employee[]; branches: Branch[]; loaded: boolean }) {
  // Mismo criterio que el servidor: el turno de noche sale del puesto "CPF…".
  const night = employees.filter((e) => e.isActive && e.position.trim().toUpperCase().startsWith("CPF"));
  const branchIds = [...new Set(night.map((e) => e.branchId))];
  if (!loaded) return <p className="text-sm text-[var(--color-text-muted)]">Cargando…</p>;
  return (
    <div className="space-y-3">
      <p className="text-sm text-[var(--color-text-secondary)]">
        En la tarde, cuando llega, toca <b>Marcar llegada</b>. En la mañana, cuando se va, toca <b>Marcar retiro</b>. La sucursal
        también lo puede marcar desde <b>Mi día</b>. El guarda no sale en el pase de lista de la mañana.
      </p>
      {branchIds.length === 0 ? (
        <div className="hm-module-card p-4 text-sm text-[var(--color-text-secondary)]">
          Nadie tiene el puesto de guarda. Para que un trabajador salga aquí, abre <b>Trabajadores</b> y ponle el puesto
          <b> CPF (guarda / cuidador)</b>.
        </div>
      ) : (
        branchIds.map((id) => {
          const b = branches.find((x) => x.id === id);
          return (
            <div key={id} className="space-y-1">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{b ? `${b.code} — ${b.name}` : "Sucursal"}</h3>
              <NightShiftPanel branchId={id} />
            </div>
          );
        })
      )}
    </div>
  );
}

export function HrHub() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const sessionState = useSession();
  const session = sessionState.status === "authenticated" ? sessionState.session : null;
  // Igual que Finanzas: pagos y aguinaldo muestran salarios → solo con permiso de planilla.
  const canViewPayroll = Boolean(session && canInAnyAssignedBranch(session, CAPABILITIES.FINANCE_VIEW_PAYROLL));
  const visible = SECTIONS.filter((s) => s.group !== PAY_GROUP || canViewPayroll);
  const groups = [...new Set(visible.map((s) => s.group))];
  const sec = params.get("sec") as SectionKey | null;
  const current = visible.find((s) => s.key === sec) ?? null;

  const [branches, setBranches] = useState<Branch[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    Promise.all([
      fetch("/api/branches").then((r) => r.json()).catch(() => null),
      fetch("/api/employees").then((r) => r.json()).catch(() => null),
    ]).then(([b, e]) => {
      const bd = unwrapApiData(b);
      const ed = unwrapApiData(e);
      setBranches(Array.isArray(bd) ? (bd as Branch[]) : []);
      setEmployees(Array.isArray(ed) ? (ed as Employee[]) : []);
      setLoaded(true);
    });
  }, []);

  const go = (key: SectionKey | null) => router.push((key ? `${pathname}?sec=${key}` : pathname) as Route);

  if (!current) {
    return (
      <section className="space-y-5">
        {groups.map((group) => (
          <div key={group} className="space-y-2">
            <h2 className="text-xs font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{group}</h2>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {visible.filter((s) => s.group === group).map((s) => (
                <button
                  key={s.key}
                  type="button"
                  onClick={() => go(s.key)}
                  className="hm-module-card flex min-h-[72px] items-start gap-3 p-3 text-left transition-colors hover:border-[var(--color-master-500)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-master-500)]"
                >
                  <s.icon className="mt-0.5 h-5 w-5 shrink-0 text-[var(--color-master-500)]" aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold text-[var(--color-text)]">{s.title}</span>
                    <span className="block text-xs leading-snug text-[var(--color-text-secondary)]">{s.desc}</span>
                  </span>
                  <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-[var(--color-text-soft)]" aria-hidden />
                </button>
              ))}
            </div>
          </div>
        ))}
      </section>
    );
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => go(null)} className="hm-module-card flex min-h-[40px] items-center gap-1.5 px-3 text-sm font-medium text-[var(--color-text)]">
          <ArrowLeft className="h-4 w-4" aria-hidden /> Todo RRHH
        </button>
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-base font-bold text-[var(--color-text)]">
            <current.icon className="h-4 w-4 text-[var(--color-master-500)]" aria-hidden /> {current.title}
          </h2>
          <p className="text-xs text-[var(--color-text-secondary)]">{current.desc}</p>
        </div>
      </div>

      {current.key === "hoy" && (loaded ? <AttendanceTodayCard branches={branches} /> : <p className="text-sm text-[var(--color-text-muted)]">Cargando…</p>)}
      {current.key === "noche" && <NightShiftSection employees={employees} branches={branches} loaded={loaded} />}
      {current.key === "faltas" && <EmployeeManager forcedTab="attendance" hideTabBar hideKpis />}
      {current.key === "calendario" && <EmployeeManager forcedTab="calendar" hideTabBar hideKpis />}
      {current.key === "trabajadores" && <EmployeeManager forcedTab="employees" hideTabBar />}
      {current.key === "planilla" && <EmployeeManager forcedTab="payroll" hideTabBar hideKpis onGoToCuts={() => go("quincenas")} />}
      {current.key === "quincenas" && <BiweeklyCutsPanel />}
      {current.key === "aguinaldo" && <AguinaldoCalculator employees={employees} />}
      {current.key === "prestamos" && <EmployeeManager forcedTab="loans" hideTabBar hideKpis />}
      {current.key === "historial" && <EmployeeManager forcedTab="history" hideTabBar hideKpis />}
      {current.key === "usuarios" && <UsersAdmin />}
    </section>
  );
}
