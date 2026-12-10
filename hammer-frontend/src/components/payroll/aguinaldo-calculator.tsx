"use client";

import { useMemo, useState } from "react";
import { money } from "@/lib/format";
import { aguinaldoBreakdown, diffYearsMonthsDays, fmtDateShort } from "@/components/finance/payroll-calc";

/**
 * Calculadora de aguinaldo (décimo tercer mes) — mismos campos y fórmula que
 * delepesoasuspesos.com/calcular-aguinaldo-nicaragua, más la lista de los
 * empleados registrados con su aguinaldo a la fecha de corte.
 */

type Employee = {
  id: string;
  fullName: string;
  monthlySalary: string;
  startDate: string;
  isActive: boolean;
  lastLiquidationAt?: string | null;
  branch: { code: string };
};

const VARIABLE_MONTHS = ["Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre"];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const ymdText = (y: number, m: number, d: number) =>
  `${plural(y, "año", "años")}, ${plural(m, "mes", "meses")}, ${plural(d, "día", "días")}`;
const periodText = (m: number, d: number) => (m === 12 ? "Año completo" : `${plural(m, "mes", "meses")}, ${plural(d, "día", "días")}`);
const nextDay = (d: Date) => new Date(d.getTime() + 86_400_000);
// Desde la última liquidación (si se recontrató) — igual que el backend.
const anchorOf = (e: Employee) => e.lastLiquidationAt ?? e.startDate;

export function AguinaldoCalculator({ employees }: { employees: Employee[] }) {
  const [cutoff, setCutoff] = useState(`${new Date().getFullYear()}-11-30`);
  const [employeeId, setEmployeeId] = useState("");
  const [salaryType, setSalaryType] = useState<"fijo" | "variable">("fijo");
  const [salary, setSalary] = useState("");
  const [variable, setVariable] = useState<string[]>(["", "", "", "", "", ""]);
  const [startDate, setStartDate] = useState("");

  const active = useMemo(() => employees.filter((e) => e.isActive), [employees]);
  const cutDate = new Date(cutoff);
  const cutOk = !isNaN(cutDate.getTime());

  const usedSalary = salaryType === "fijo" ? Number(salary) || 0 : Math.max(0, ...variable.map((v) => Number(v) || 0));
  const manual = cutOk && startDate ? aguinaldoBreakdown(usedSalary, startDate, cutDate) : null;
  const seniority = manual ? diffYearsMonthsDays(startDate, nextDay(cutDate)) : null;

  const rows = useMemo(() => {
    const at = new Date(cutoff);
    if (isNaN(at.getTime())) return [];
    return active.map((e) => ({ e, b: aguinaldoBreakdown(Number(e.monthlySalary) || 0, anchorOf(e), at) }));
  }, [active, cutoff]);
  const total = rows.reduce((s, r) => s + r.b.amount, 0);

  function pickEmployee(id: string) {
    setEmployeeId(id);
    const e = employees.find((x) => x.id === id);
    if (!e) return;
    setSalaryType("fijo");
    setSalary(String(Number(e.monthlySalary) || 0));
    setStartDate(anchorOf(e).slice(0, 10));
  }

  return (
    <div className="space-y-4">
      <div className="hm-module-card p-4">
        <h3 className="mb-3 text-sm font-bold text-[var(--color-text)]">Calcular aguinaldo</h3>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="text-sm text-[var(--color-text-secondary)]">
            Empleado registrado (opcional)
            <select className="hm-input mt-1 w-full rounded-lg text-sm" value={employeeId} onChange={(e) => pickEmployee(e.target.value)}>
              <option value="">— Escribir a mano —</option>
              {active.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.fullName} ({e.branch.code})
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm text-[var(--color-text-secondary)]">
            Tipo de salario
            <select
              className="hm-input mt-1 w-full rounded-lg text-sm"
              value={salaryType}
              onChange={(e) => setSalaryType(e.target.value as "fijo" | "variable")}
            >
              <option value="fijo">Fijo</option>
              <option value="variable">Variable</option>
            </select>
          </label>
          {salaryType === "fijo" ? (
            <label className="text-sm text-[var(--color-text-secondary)]">
              Salario mensual (C$)
              <input
                className="hm-input mt-1 w-full rounded-lg text-sm"
                inputMode="decimal"
                value={salary}
                onChange={(e) => setSalary(e.target.value)}
                placeholder="0.00"
              />
            </label>
          ) : (
            <div className="grid grid-cols-3 gap-2 sm:col-span-2 lg:col-span-3">
              {VARIABLE_MONTHS.map((m, i) => (
                <label key={m} className="text-sm text-[var(--color-text-secondary)]">
                  {m}
                  <input
                    className="hm-input mt-1 w-full rounded-lg text-sm"
                    inputMode="decimal"
                    value={variable[i]}
                    onChange={(e) => setVariable((v) => v.map((x, j) => (j === i ? e.target.value : x)))}
                    placeholder="0.00"
                  />
                </label>
              ))}
            </div>
          )}
          <label className="text-sm text-[var(--color-text-secondary)]">
            Fecha de inicio de labores
            <input type="date" className="hm-input mt-1 w-full rounded-lg text-sm" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          </label>
          <label className="text-sm text-[var(--color-text-secondary)]">
            Fecha de corte
            <input type="date" className="hm-input mt-1 w-full rounded-lg text-sm" value={cutoff} onChange={(e) => setCutoff(e.target.value)} />
          </label>
        </div>

        {manual && seniority && (
          <div className="mt-4 grid gap-2 rounded-lg bg-[var(--color-surface-alt)] p-3 text-sm sm:grid-cols-2">
            <div>Antigüedad: <b>{ymdText(seniority.years, seniority.months, seniority.days)}</b></div>
            <div>
              Tiempo que cuenta: <b>{periodText(manual.months, manual.days)}</b>{" "}
              <span className="text-[var(--color-text-soft)]">(desde {fmtDateShort(manual.from.toISOString())})</span>
            </div>
            <div>
              Salario usado: <b>{money(usedSalary)}</b>
              {salaryType === "variable" && <span className="text-[var(--color-text-soft)]"> (el más alto de junio a noviembre)</span>}
            </div>
            <div className="text-base">
              Aguinaldo: <b className="font-mono text-[var(--color-success-600)]">{money(manual.amount)}</b>
            </div>
          </div>
        )}

        <ul className="mt-3 list-disc space-y-0.5 pl-5 text-[0.75rem] text-[var(--color-text-soft)]">
          <li>Se calcula del 1 de diciembre del año anterior al 30 de noviembre. Año completo = un salario; si no, salario ÷ 12 por mes y ÷ 360 por día.</li>
          <li>Tiene derecho todo trabajador con al menos 1 mes laborado al 30 de noviembre, aunque no tenga contrato.</li>
          <li>Trabajadores del hogar con dormida adentro: 50% adicional (aguinaldo y medio).</li>
          <li>No lleva deducción de INSS ni IR; solo se puede deducir la pensión de alimentos. Se paga a más tardar el 10 de diciembre.</li>
        </ul>
      </div>

      <div className="hm-module-card overflow-x-auto">
        <table className="hm-table w-full">
          <thead>
            <tr>
              <th className="text-left">Empleado</th>
              <th className="text-left">Sucursal</th>
              <th className="text-left">Cuenta desde</th>
              <th className="text-right">Salario</th>
              <th className="text-left">Tiempo que cuenta</th>
              <th className="text-right">Aguinaldo</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ e, b }) => (
              <tr key={e.id}>
                <td>{e.fullName}</td>
                <td>{e.branch.code}</td>
                <td>{fmtDateShort(b.from.toISOString())}</td>
                <td className="text-right font-mono">{money(e.monthlySalary)}</td>
                <td>{periodText(b.months, b.days)}</td>
                <td className="text-right font-mono font-semibold">{money(b.amount)}</td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={6} className="text-center text-[var(--color-text-soft)]">Sin empleados activos.</td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={5} className="text-right font-bold">Total a pagar ({rows.length} empleados)</td>
              <td className="text-right font-mono font-bold text-[var(--color-success-600)]">{money(total)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
