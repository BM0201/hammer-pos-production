/**
 * Cuánto del día se le paga a quien faltó, según el Código del Trabajo
 * (Ley 185) y la Ley de Seguridad Social:
 *
 * - UNJUSTIFIED: falta sin causa → no se paga el día.
 * - JUSTIFIED: permiso con goce del 100% — consulta médica propia o de hijos
 *   (Art. 74 a/b, con constancia), muerte de familiar (Art. 73 a, hasta 3 días
 *   hábiles), matrimonio (Art. 73 b, hasta 5 días hábiles).
 * - JUSTIFIED_HALF: enfermedad grave de un familiar que vive con él (Art. 74 c,
 *   hasta 6 días) → mínimo 50% del salario; se paga la mitad.
 * - SICK_LEAVE: reposo por enfermedad común (Art. 37 b, suspensión): el INSS
 *   paga el subsidio desde el 4.º día; los 3 primeros los paga la empresa
 *   (criterio del MITRAB). Desde el 4.º día del reposo no se paga el día.
 */
export const ABSENCE_KINDS = ["UNJUSTIFIED", "JUSTIFIED", "JUSTIFIED_HALF", "SICK_LEAVE"] as const;
export type AbsenceKind = (typeof ABSENCE_KINDS)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
/** Días del reposo que paga la empresa antes de que entre el subsidio del INSS. */
const EMPLOYER_PAID_SICK_DAYS = 3;
/** Un domingo o feriado sin pase no corta el reposo: hasta 2 días de hueco siguen siendo el mismo. */
const SICK_LEAVE_MAX_GAP_DAYS = 2;

/**
 * Días de pago que descuenta cada falta (0, 0.5 o 1), en el mismo orden que
 * `records`. Los registros deben ser de UN empleado; para contar bien el día
 * del reposo, incluir los días previos del mes anterior.
 */
export function absenceDeductionDays(records: ReadonlyArray<{ date: Date; kind: string }>): number[] {
  const order = records.map((_, i) => i).sort((a, b) => records[a].date.getTime() - records[b].date.getTime());
  const result = new Array<number>(records.length).fill(0);
  let sickStart: number | null = null;
  let lastSick: number | null = null;
  for (const i of order) {
    const { kind } = records[i];
    const t = records[i].date.getTime();
    if (kind === "UNJUSTIFIED") result[i] = 1;
    else if (kind === "JUSTIFIED_HALF") result[i] = 0.5;
    else if (kind === "SICK_LEAVE") {
      if (lastSick === null || (t - lastSick) / DAY_MS > SICK_LEAVE_MAX_GAP_DAYS + 1) sickStart = t;
      lastSick = t;
      // El INSS cuenta días de calendario desde que empieza el reposo.
      const dayOfLeave = Math.round((t - sickStart!) / DAY_MS) + 1;
      result[i] = dayOfLeave > EMPLOYER_PAID_SICK_DAYS ? 1 : 0;
    }
  }
  return result;
}
