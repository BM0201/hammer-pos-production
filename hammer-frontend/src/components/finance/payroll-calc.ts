/**
 * Cálculo de nómina Nicaragua — espejo cliente de los módulos del backend
 * (hammer-api/src/modules/payroll/payroll-nicaragua.ts y
 * prestaciones-sociales.ts).
 *
 * El panel de Planilla usa el desglose que devuelve el backend
 * (`payrollEstimate` en /api/employees); estas funciones son el FALLBACK con
 * las mismas reglas legales para cuando ese desglose aún no está desplegado
 * (las columnas se marcan con el badge "ESTIMADO") y para recalcular el
 * control de prestaciones sin ir al servidor.
 */

/* ── INSS (Decreto 06-2019): tasas por régimen y tamaño de empresa ─────────── */

export type InssRegime = "INTEGRAL" | "IVM_RP";
export type BenefitAccrualMode = "ACCRUE_MONTHLY" | "ON_PAYMENT";

const INSS_EMPLOYER_SIZE_THRESHOLD = 50;

/** Tabla progresiva ANUAL del IR salarial (Ley 822), en córdobas. */
export type IrBracket = { from: number; base: number; rate: number };

const IR_TABLE_ANNUAL: IrBracket[] = [
  { from: 0, base: 0, rate: 0.0 },
  { from: 100_000, base: 0, rate: 0.15 },
  { from: 200_000, base: 15_000, rate: 0.2 },
  { from: 350_000, base: 45_000, rate: 0.25 },
  { from: 500_000, base: 82_500, rate: 0.3 },
];

/**
 * prompt-nomina-config.md Fase 3.1 — mismo cambio que Fase 2.2 del backend
 * (payroll-nicaragua.ts): el conjunto completo de tasas legales
 * versionables. DEFAULT_LEGAL_RATES es el fallback (las constantes de
 * siempre) para cuando el backend todavía no sirvió `legal` — el panel de
 * Planilla ya trae su propio desglose del servidor la mayoría del tiempo;
 * esto es solo la red de seguridad, igual que el resto de este archivo.
 */
export type LegalRates = {
  inssIntegralLaboral: number;
  inssIntegralPatronalLt50: number;
  inssIntegralPatronalGte50: number;
  inssIvmRpLaboral: number;
  inssIvmRpPatronalLt50: number;
  inssIvmRpPatronalGte50: number;
  inssEmployerSizeThreshold: number;
  inatecRate: number;
  irTableAnnual: IrBracket[];
};

export const DEFAULT_LEGAL_RATES: LegalRates = {
  inssIntegralLaboral: 0.07,
  inssIntegralPatronalLt50: 0.215,
  inssIntegralPatronalGte50: 0.225,
  inssIvmRpLaboral: 0.05,
  inssIvmRpPatronalLt50: 0.155,
  inssIvmRpPatronalGte50: 0.165,
  inssEmployerSizeThreshold: INSS_EMPLOYER_SIZE_THRESHOLD,
  inatecRate: 0.02,
  irTableAnnual: IR_TABLE_ANNUAL,
};

/** Tasas INSS según régimen y conteo GLOBAL de activos (<50 / ≥50). `legal` opcional, por defecto DEFAULT_LEGAL_RATES — mismo comportamiento de siempre si no se pasa. */
export function resolveInssRates(regime: InssRegime, activeEmployeeCount: number, legal: LegalRates = DEFAULT_LEGAL_RATES): { laboral: number; patronal: number } {
  const large = activeEmployeeCount >= legal.inssEmployerSizeThreshold;
  if (regime === "IVM_RP") return { laboral: legal.inssIvmRpLaboral, patronal: large ? legal.inssIvmRpPatronalGte50 : legal.inssIvmRpPatronalLt50 };
  return { laboral: legal.inssIntegralLaboral, patronal: large ? legal.inssIntegralPatronalGte50 : legal.inssIntegralPatronalLt50 };
}

export type PayrollRates = {
  inssRegime: InssRegime;
  activeEmployeeCount: number;
  inatecRate: number;
  aguinaldoMode: BenefitAccrualMode;
  vacacionesMode: BenefitAccrualMode;
  indemnizacionMode: BenefitAccrualMode;
  salarioMinimoSectorial: number;
  /** Tasas legales servidas por el backend para el período — ver payroll-rate-config.ts (API). */
  legal?: LegalRates;
};

export const DEFAULT_PAYROLL_RATES: PayrollRates = {
  inssRegime: "INTEGRAL",
  activeEmployeeCount: 0,
  inatecRate: 0.02,
  aguinaldoMode: "ACCRUE_MONTHLY",
  vacacionesMode: "ACCRUE_MONTHLY",
  indemnizacionMode: "ACCRUE_MONTHLY",
  salarioMinimoSectorial: 0,
  legal: DEFAULT_LEGAL_RATES,
};

export const round2 = (v: number) => Math.round(v * 100) / 100;

/** IR anual según la tabla progresiva — exportada para la vista previa del editor de reformas legales (Fase 3.2). */
export function computeAnnualIr(annualTaxable: number, table: IrBracket[] = DEFAULT_LEGAL_RATES.irTableAnnual): number {
  if (!Number.isFinite(annualTaxable) || annualTaxable <= 0) return 0;
  let bracket = table[0];
  for (const b of table) if (annualTaxable > b.from) bracket = b;
  return Math.max(0, bracket.base + (annualTaxable - bracket.from) * bracket.rate);
}

/* ── Prestaciones sociales (espejo de prestaciones-sociales.ts) ─────────────── */

const MS_PER_DAY = 86_400_000;

/** Meses calendario completos + días restantes /30 (criterio del backend). */
function monthsBetween(from: Date | string, to: Date | string): number {
  const start = from instanceof Date ? from : new Date(from);
  const end = to instanceof Date ? to : new Date(to);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) return 0;
  let months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + (end.getUTCMonth() - start.getUTCMonth());
  let anchor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate()));
  if (anchor > end) {
    months -= 1;
    anchor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate()));
  }
  if (months < 0) return 0;
  const extraDays = Math.floor((end.getTime() - anchor.getTime()) / MS_PER_DAY);
  return months + Math.min(extraDays, 30) / 30;
}

export function monthsOfService(startDate: Date | string, at: Date = new Date()): number {
  return monthsBetween(startDate, at);
}

/** Tasa de provisión Art. 45 según antigüedad: 1/12, (20/30)/12 o 0 (tope). */
function indemnizacionAccrualRate(months: number): number {
  if (months < 36) return 1 / 12;
  if (months < 72) return (20 / 30) / 12;
  return 0;
}

/** Pasivo acumulado Art. 45 (tope 5 meses; el mínimo de 1 mes aplica al pagar). */
function indemnizacionAccruedTotal(monthlySalary: number, startDate: Date | string, at: Date = new Date()): number {
  const salary = Math.max(0, monthlySalary);
  const months = monthsOfService(startDate, at);
  const tramo1 = Math.min(months, 36);
  const tramo2 = Math.min(Math.max(months - 36, 0), 36);
  return round2(Math.min(salary * (tramo1 / 12) + salary * ((20 / 30) / 12) * tramo2, salary * 5));
}

/** Monto a PAGAR de indemnización al liquidar: el acumulado con piso de 1 mes (Art. 45). */
export function indemnizacionPayout(monthlySalary: number, startDate: Date | string, at: Date = new Date()): number {
  const salary = Math.max(0, monthlySalary);
  if (salary <= 0 || monthsOfService(startDate, at) <= 0) return 0;
  return round2(Math.max(indemnizacionAccruedTotal(salary, startDate, at), salary));
}

/**
 * Causales de terminación (Arts. 45/48 CT): definen si la indemnización por
 * antigüedad SE PAGA o no en la liquidación.
 */
export const SEVERANCE_CAUSALES = [
  { value: "DESPIDO_SIN_CAUSA", label: "Despido sin causa justa", paysIndemnizacion: true },
  { value: "MUTUO_ACUERDO", label: "Mutuo acuerdo", paysIndemnizacion: true },
  { value: "RENUNCIA_CON_PREAVISO", label: "Renuncia con preaviso escrito (15 días)", paysIndemnizacion: true },
  { value: "DESPIDO_CON_CAUSA", label: "Despido con causa justa (Art. 48)", paysIndemnizacion: false },
  { value: "RENUNCIA_SIN_PREAVISO", label: "Renuncia sin preaviso", paysIndemnizacion: false },
] as const;
export type SeveranceCausal = (typeof SEVERANCE_CAUSALES)[number]["value"];

/** Inicio del período legal dic→nov del aguinaldo vigente a la fecha. */
function aguinaldoPeriodStart(at: Date = new Date()): Date {
  const year = at.getUTCMonth() === 11 ? at.getUTCFullYear() : at.getUTCFullYear() - 1;
  return new Date(Date.UTC(year, 11, 1));
}

/** Fecha límite legal de pago del aguinaldo: 10-dic al cierre del período. */
function aguinaldoPaymentDeadline(at: Date = new Date()): Date {
  return new Date(Date.UTC(aguinaldoPeriodStart(at).getUTCFullYear() + 1, 11, 10));
}

/** Suma meses; si el día no existe en el mes destino queda en su último día (31-ago + 3 = 30-nov). */
function addMonthsClampedUTC(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(date.getUTCDate(), lastDay)));
}

function wholeMonthsBetween(from: Date, to: Date): number {
  let n = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
  while (n > 0 && addMonthsClampedUTC(from, n) > to) n--;
  return Math.max(n, 0);
}

/** Años, meses y días entre dos fechas, contados como delepesoasuspesos.com (moment.diff). */
export function diffYearsMonthsDays(from: Date | string, to: Date | string): { years: number; months: number; days: number } {
  const start = from instanceof Date ? from : new Date(from);
  const end = to instanceof Date ? to : new Date(to);
  if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) return { years: 0, months: 0, days: 0 };
  const years = Math.floor(wholeMonthsBetween(start, end) / 12);
  const afterYears = addMonthsClampedUTC(start, years * 12);
  const months = wholeMonthsBetween(afterYears, end);
  const days = Math.floor((end.getTime() - addMonthsClampedUTC(afterYears, months).getTime()) / MS_PER_DAY);
  return { years, months, days };
}

/**
 * Aguinaldo del período dic→nov a la fecha `at` (inclusive), igual que
 * delepesoasuspesos.com: año completo = un salario; si no, salario/12 por mes
 * + salario/360 por día. EXENTO de todo. Espejo de prestaciones-sociales.ts.
 */
export function aguinaldoBreakdown(monthlySalary: number, startDate: Date | string, at: Date = new Date()) {
  const salary = Math.max(0, monthlySalary);
  const periodStart = aguinaldoPeriodStart(at);
  const start = startDate instanceof Date ? startDate : new Date(startDate);
  const from = start > periodStart ? start : periodStart;
  const { years, months, days } = diffYearsMonthsDays(from, new Date(at.getTime() + MS_PER_DAY));
  if (years >= 1) return { from, months: 12, days: 0, amount: round2(salary) };
  return { from, months, days, amount: round2((salary / 12) * months + (salary / 12 / 30) * days) };
}

export function aguinaldoAccrued(monthlySalary: number, startDate: Date | string, at: Date = new Date()): number {
  return aguinaldoBreakdown(monthlySalary, startDate, at).amount;
}

/** Días de vacación por mes trabajado (2.5 = 15 por semestre, Art. 76 CT). */
const VACATION_DAYS_PER_MONTH = 2.5;

type VacationPeriod = {
  index: number;
  start: Date;
  end: Date;
  accruedDays: number;
  closed: boolean;
};

function addMonthsUTC(date: Date, months: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, date.getUTCDate()));
}

/**
 * Desglosa el servicio en PERÍODOS DE ANIVERSARIO LABORAL (bloques de 12
 * meses desde `startDate`) — espejo de prestaciones-sociales.ts del backend.
 * El total acumulado es el mismo que el histórico sin cortes; solo organiza
 * el número para que sea auditable año por año.
 */
function vacationPeriodsToDate(startDate: Date | string, at: Date = new Date()): VacationPeriod[] {
  const start = startDate instanceof Date ? startDate : new Date(startDate);
  if (isNaN(start.getTime()) || at <= start) return [];
  const periods: VacationPeriod[] = [];
  let periodStart = start;
  let index = 0;
  while (periodStart < at) {
    const periodEnd = addMonthsUTC(start, (index + 1) * 12);
    const closed = at >= periodEnd;
    const monthsInPeriod = closed ? 12 : monthsBetween(periodStart, at);
    periods.push({ index, start: periodStart, end: periodEnd, accruedDays: round2(Math.min(monthsInPeriod, 12) * VACATION_DAYS_PER_MONTH), closed });
    periodStart = periodEnd;
    index++;
  }
  return periods;
}

/** El período de aniversario laboral EN CURSO (el último, aún abierto). */
function currentVacationPeriod(startDate: Date | string, at: Date = new Date()): VacationPeriod | null {
  const periods = vacationPeriodsToDate(startDate, at);
  return periods.length > 0 ? periods[periods.length - 1] : null;
}

/** Días acumulados TOTALES a la fecha: suma de todos los períodos de aniversario. */
function vacationDaysAccrued(startDate: Date | string, at: Date = new Date()): number {
  return round2(vacationPeriodsToDate(startDate, at).reduce((sum, p) => sum + p.accruedDays, 0));
}

/** Valor de pagar `days` de vacaciones en dinero (GRAVABLE si se paga). */
function vacationPayout(days: number, monthlySalary: number): number {
  return round2(Math.max(0, days) * (Math.max(0, monthlySalary) / 30));
}

/* ── Desglose mensual (mismo shape que payrollEstimate del API) ─────────────── */

export type PayrollBreakdown = {
  inssLaboral: number;
  ir: number;
  netPay: number;
  inssPatronal: number;
  inatec: number;
  /** Provisiones SIEMPRE calculadas; el control del panel decide si sumarlas. */
  provisions: number;
  aguinaldoAccrual: number;
  vacacionesAccrual: number;
  indemnizacionAccrual: number;
  /** Costo empresa CON provisiones (restar `provisions` si se reconoce al pago). */
  employerCost: number;
  /** Salario por día (mensual ÷ 30) — cada falta injustificada = −1 día. */
  dailyRate?: number;
  absenceDays?: number;
  absenceDeduction?: number;
  /** Prestaciones acumuladas (pasivo por empleado) — solo cuando las sirve el API. */
  monthsOfService?: number;
  aguinaldoAccrued?: number;
  aguinaldoDeadline?: string;
  vacationDaysAccrued?: number;
  vacationDaysTaken?: number;
  vacationDaysBalance?: number;
  vacationBalanceValue?: number;
  /** Período de aniversario laboral EN CURSO (auditable año por año). */
  vacationPeriodIndex?: number | null;
  vacationPeriodAccrued?: number;
  vacationPeriodStart?: string | null;
  vacationPeriodEnd?: string | null;
  indemnizacionAccrued?: number;
  indemnizacionRateActual?: number;
  belowMinimumWage?: boolean;
  /** Perfil del trabajador (para el drawer y la liquidación). */
  absencesMonthUnjustified?: number;
  absencesMonthJustified?: number;
  absencesYearUnjustified?: number;
  loanOutstanding?: number;
};

export function computeMonthlyBreakdown(
  monthlySalary: number,
  rates: PayrollRates = DEFAULT_PAYROLL_RATES,
  startDate?: string,
  /** Retener IR a este trabajador (varía por persona; default false como en DB). */
  applyIrRetention = false,
  /** Salario COTIZABLE reportado al INSS (≠ salario real); default = salario. */
  inssMonthlySalary?: number,
  /** INSS laboral a mano por mes (Employee.inssFixedLaboral): null = % de ley, 0 = no asegurado. */
  inssFixedLaboral?: number | null,
): PayrollBreakdown {
  const salary = Math.max(0, monthlySalary);
  // legal es opcional en PayrollRates (puede no haber llegado todavía del
  // backend) — DEFAULT_LEGAL_RATES es la misma red de seguridad que el
  // resto de este archivo.
  const legal = rates.legal ?? DEFAULT_LEGAL_RATES;
  // INSS laboral/patronal e INATEC sobre la base cotizable (como la factura);
  // prestaciones y neto sobre el salario real.
  const inssBase = Math.max(0, inssMonthlySalary ?? salary);
  const inss = resolveInssRates(rates.inssRegime, rates.activeEmployeeCount, legal);
  // Igual que el backend: monto a mano gana al %; 0 = no asegurado (sin patronal ni INATEC).
  const notInsured = inssFixedLaboral === 0;
  const monthlyLaboral = inssFixedLaboral != null ? Math.max(0, inssFixedLaboral) : inssBase * inss.laboral;
  const inssLaboral = round2(monthlyLaboral);
  const ir = applyIrRetention ? round2(computeAnnualIr((salary - monthlyLaboral) * 12, legal.irTableAnnual) / 12) : 0;
  const netPay = round2(Math.max(0, salary - inssLaboral - ir));
  const inssPatronal = notInsured ? 0 : round2(inssBase * inss.patronal);
  const inatec = notInsured ? 0 : round2(inssBase * legal.inatecRate);

  const at = new Date();
  const months = startDate ? monthsOfService(startDate, at) : 0;
  const indemRate = indemnizacionAccrualRate(months);
  const aguiRaw = salary * (1 / 12);
  const vacRaw = salary * (2.5 / 30);
  const indemRaw = salary * indemRate;
  // Igual que el backend: la suma se redondea UNA sola vez y el último
  // componente con monto absorbe el residuo — el desglose CIERRA al centavo.
  const provisions = round2(aguiRaw + vacRaw + indemRaw);
  const aguinaldoAccrual = round2(aguiRaw);
  const vacacionesAccrual = indemRaw > 0 ? round2(vacRaw) : round2(provisions - aguinaldoAccrual);
  const indemnizacionAccrual = indemRaw > 0 ? round2(provisions - aguinaldoAccrual - vacacionesAccrual) : 0;
  const employerCost = round2(salary + inssPatronal + inatec + provisions);

  return {
    inssLaboral,
    ir,
    netPay,
    inssPatronal,
    inatec,
    provisions,
    aguinaldoAccrual,
    vacacionesAccrual,
    indemnizacionAccrual,
    employerCost,
    dailyRate: round2(salary / 30),
    ...(startDate
      ? {
          monthsOfService: round2(months),
          aguinaldoAccrued: aguinaldoAccrued(salary, startDate, at),
          aguinaldoDeadline: aguinaldoPaymentDeadline(at).toISOString().slice(0, 10),
          vacationDaysAccrued: vacationDaysAccrued(startDate, at),
          // Fallback SIN ledger (no hay días tomados que restar aquí): el
          // saldo mostrado es el acumulado total, ver nota en payrollEstimate.
          vacationDaysBalance: vacationDaysAccrued(startDate, at),
          vacationBalanceValue: vacationPayout(vacationDaysAccrued(startDate, at), salary),
          vacationPeriodIndex: currentVacationPeriod(startDate, at)?.index ?? null,
          vacationPeriodAccrued: currentVacationPeriod(startDate, at)?.accruedDays ?? 0,
          vacationPeriodStart: currentVacationPeriod(startDate, at)?.start.toISOString().slice(0, 10) ?? null,
          vacationPeriodEnd: currentVacationPeriod(startDate, at)?.end.toISOString().slice(0, 10) ?? null,
          indemnizacionAccrued: indemnizacionAccruedTotal(salary, startDate, at),
          indemnizacionRateActual: indemRate,
        }
      : {}),
  };
}

/* ── Reparto quincenal (espejo de biweekly-split.ts del backend) ────────────
 * 1ª quincena = medio salario completo; las deducciones mensuales (INSS/IR/
 * préstamos, que se cobran UNA vez al mes) se descuentan en la 2ª (fin de mes).
 */
export function splitNetPayBiweekly(
  grossSalary: number,
  netPay: number,
  /** Adelantos y 1ª cuota de préstamos quincenales: salen de la 1ª quincena. */
  firstHalfDeductions = 0,
): { firstHalf: number; secondHalf: number } {
  const net = Math.max(0, netPay);
  const firstHalf = round2(Math.min(Math.max(0, round2(Math.max(0, grossSalary) / 2) - Math.max(0, firstHalfDeductions)), net));
  return { firstHalf, secondHalf: round2(net - firstHalf) };
}

/* ── Formato ─────────────────────────────────────────────────────────────── */
// fmtC (2dp) y fmtC0 (0dp) se eliminaron de aquí — duplicaban money() y
// moneyRounded() de @/lib/format, que ahora son la única fuente de verdad
// (fmtC0 era un formato genuinamente distinto, no un duplicado de money(),
// pero eso no significa que deba vivir aquí también — se reubicó tal cual).

const MES_CORTO = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
export const MES_LARGO = [
  "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
  "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre",
];

/** "2026-01-04" → "4 ene 2026" (fechas puras: se leen en UTC para no correr de día). */
export function fmtDateShort(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "—";
  return `${d.getUTCDate()} ${MES_CORTO[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function initials(fullName: string): string {
  return fullName
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();
}

/** "12.5%" sin ceros de relleno ("21.5%", "7%", "2%"). */
export function fmtRatePct(rate: number): string {
  const pct = rate * 100;
  return `${Number.isInteger(pct) ? pct : Math.round(pct * 10) / 10}%`;
}

/** "8.333%" con 3 decimales para tasas de prestaciones (1/12, (20/30)/12). */
export function fmtRatePct3(rate: number): string {
  return `${(Math.round(rate * 100 * 1000) / 1000).toLocaleString("es-NI", { maximumFractionDigits: 3 })}%`;
}

/** Antigüedad legible: "2 años 5 meses" / "8 meses" a partir de meses fraccionados. */
export function fmtSeniority(months: number): string {
  const whole = Math.floor(months);
  const years = Math.floor(whole / 12);
  const rest = whole % 12;
  if (years === 0) return `${rest} mes${rest === 1 ? "" : "es"}`;
  if (rest === 0) return `${years} año${years === 1 ? "" : "s"}`;
  return `${years} año${years === 1 ? "" : "s"} ${rest} mes${rest === 1 ? "" : "es"}`;
}

/* ── Próximo pago quincenal (con la regla del día hábil) ─────────────────────
 * Los pagos son el 15 y el 30. REGLA DE LA CASA:
 *  - Si el 15 o el 30 cae DOMINGO → se paga un día antes (sábado).
 *  - Si el mes termina sin 30 (febrero) → se paga el último día del mes
 *    (y si ese día cae domingo, también se adelanta al sábado).
 * Así el pago siempre sale bien y a tiempo.
 */

const DIA = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

export type PaydayInfo = {
  /** Ej. "2ª quincena · sáb 14 jun" (fecha EFECTIVA de pago, ya ajustada). */
  label: string;
  /** Fecha efectiva de pago (ajustada por domingo / mes corto). */
  date: Date;
  half: 1 | 2;
  /** Día nominal del pago (15 o 30). */
  baseDay: number;
  /** true si el pago se adelantó respecto al día nominal. */
  adjusted: boolean;
  /** Nota humana del ajuste (null si el pago cae en su día nominal). */
  adjustedNote: string | null;
  /** Días calendario desde hoy (0 = el pago es HOY). */
  daysUntil: number;
};

/** Forma cruda que devuelve GET /api/payroll/next-payday (payday-calendar.ts, backend). */
export type NextPaydayApiResult = {
  date: string; // ISO
  nominalDay: number;
  adjusted: boolean;
  adjustedReason: "SUNDAY" | "SHORT_MONTH" | null;
  half: 1 | 2;
  year: number;
  month: number;
};

/**
 * Traduce la respuesta cruda de la API a la forma que ya consume la UI
 * (label, adjustedNote, daysUntil). Pura formateo de texto — el CÁLCULO de
 * qué día es viene del backend (prompt-planilla-calendario-quincenas.md §3:
 * "las fechas vienen de la API"), esto solo las escribe bonito.
 */
export function buildPaydayInfo(raw: NextPaydayApiResult, now: Date = new Date()): PaydayInfo {
  const date = new Date(raw.date);
  const daysUntil = Math.round((date.getTime() - now.getTime()) / 86_400_000);
  const adjustedNote = raw.adjustedReason === "SUNDAY"
    ? `el ${raw.nominalDay} cae domingo: se adelanta al sábado ${date.getUTCDate()}`
    : raw.adjustedReason === "SHORT_MONTH"
      ? `el mes no tiene 30: se paga el ${date.getUTCDate()}`
      : null;
  return {
    date,
    half: raw.half,
    baseDay: raw.nominalDay,
    adjusted: raw.adjusted,
    adjustedNote,
    daysUntil,
    label: `${raw.half}ª quincena · ${DIA[date.getUTCDay()]} ${date.getUTCDate()} ${MES_CORTO[date.getUTCMonth()]}`,
  };
}

/**
 * Quincena PENDIENTE de pago de una corrida. Distinta de nextPayday()
 * (backend, vía useNextPayday/buildPaydayInfo), que responde "¿cuál es el
 * próximo día de pago?" — una pregunta de calendario que avanza sola apenas
 * pasa la fecha, sin importar si el pago se hizo. En la pantalla de
 * Planilla, lo que corresponde mostrar es qué quincena falta, no qué fecha
 * viene (prompt-planilla-calendario-quincenas.md §1).
 */
export function pendingHalf(disbursements: { period: "FIRST_HALF" | "SECOND_HALF"; status: string }[]): 1 | 2 | null {
  const firstPending = disbursements.some((d) => d.period === "FIRST_HALF" && d.status === "PENDING");
  if (firstPending) return 1;
  const secondPending = disbursements.some((d) => d.period === "SECOND_HALF" && d.status === "PENDING");
  return secondPending ? 2 : null;
}
