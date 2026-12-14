/**
 * Cálculo de nómina de Nicaragua — módulo PURO (sin DB).
 *
 * Fuente única de las fórmulas legales:
 *  - INSS (Decreto 06-2019): tasas laboral/patronal POR RÉGIMEN (Integral o
 *    IVM-RP) y por tamaño de empresa (<50 / ≥50 trabajadores activos, conteo
 *    GLOBAL de la empresa, no por sucursal). Sin techo de cotización.
 *  - INATEC: 2% patronal sobre planilla bruta (ambos regímenes), constante.
 *  - IR salarial (tabla progresiva ANUAL del art. 23, Ley 822) — constante
 *    versionada en código, NO en DB: la tarifa solo cambia por reforma de ley.
 *  - Prestaciones sociales OBLIGATORIAS (aguinaldo Arts. 93–99 CT, vacaciones
 *    Arts. 76–82 CT, indemnización Art. 45 CT): cada una con su modo de
 *    reconocimiento (provisión mensual o al pago) — NUNCA desactivables.
 *    Las fórmulas de acumulación viven en prestaciones-sociales.ts.
 *
 * Lo consume payroll-service (persistencia por PayrollLine) y los tests
 * unitarios importan estas mismas funciones (convención del repo: lógica de
 * cálculo pura y testeable sin base de datos).
 */

/* ── INSS (Decreto 06-2019, vigente desde feb 2019) ─────────────────────────── */

export type InssRegime = "INTEGRAL" | "IVM_RP";

const INSS_INTEGRAL_LABORAL = 0.07;
const INSS_INTEGRAL_PATRONAL_LT50 = 0.215;
const INSS_INTEGRAL_PATRONAL_GTE50 = 0.225;
const INSS_IVM_RP_LABORAL = 0.05;
const INSS_IVM_RP_PATRONAL_LT50 = 0.155;
const INSS_IVM_RP_PATRONAL_GTE50 = 0.165;

/** INATEC: 2% patronal sobre planilla bruta, ambos regímenes (constante legal). */
const INATEC_RATE = 0.02;

/** Umbral de trabajadores activos que cambia la tasa patronal (≥50 sube). */
const INSS_EMPLOYER_SIZE_THRESHOLD = 50;

/**
 * Tabla progresiva ANUAL del IR salarial (Ley 822, art. 23), en córdobas.
 * `base` es el impuesto acumulado de los tramos anteriores; `rate` aplica
 * sobre el exceso de `from`.
 */
export type IrBracket = { from: number; base: number; rate: number };

export const IR_TABLE_ANNUAL: readonly IrBracket[] = [
  { from: 0, base: 0, rate: 0.0 },
  { from: 100_000, base: 0, rate: 0.15 },
  { from: 200_000, base: 15_000, rate: 0.2 },
  { from: 350_000, base: 45_000, rate: 0.25 },
  { from: 500_000, base: 82_500, rate: 0.3 },
];

/**
 * prompt-nomina-config.md Fase 2 — el conjunto completo de tasas legales
 * versionables (PayrollLegalRateVersion). Mismos campos que la tabla, en
 * `number` — sin ella (o sin ninguna versión vigente para el período) rige
 * DEFAULT_LEGAL_RATES, construido con las constantes de arriba.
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
  irTableAnnual: readonly IrBracket[];
};

export const DEFAULT_LEGAL_RATES: LegalRates = {
  inssIntegralLaboral: INSS_INTEGRAL_LABORAL,
  inssIntegralPatronalLt50: INSS_INTEGRAL_PATRONAL_LT50,
  inssIntegralPatronalGte50: INSS_INTEGRAL_PATRONAL_GTE50,
  inssIvmRpLaboral: INSS_IVM_RP_LABORAL,
  inssIvmRpPatronalLt50: INSS_IVM_RP_PATRONAL_LT50,
  inssIvmRpPatronalGte50: INSS_IVM_RP_PATRONAL_GTE50,
  inssEmployerSizeThreshold: INSS_EMPLOYER_SIZE_THRESHOLD,
  inatecRate: INATEC_RATE,
  irTableAnnual: IR_TABLE_ANNUAL,
};

/**
 * Tasas INSS vigentes según régimen y tamaño de empresa. El conteo de activos
 * es GLOBAL (todas las sucursales): la tasa por tamaño aplica a toda la
 * planilla, no por sucursal.
 *
 * prompt-nomina-config.md Fase 2 — `legal` es opcional y por defecto usa
 * DEFAULT_LEGAL_RATES (las mismas constantes de siempre), así que todo
 * llamador existente que no pase el parámetro se comporta IGUAL. Cuando
 * payroll-rate-config.ts resuelve una PayrollLegalRateVersion vigente para
 * el período, pasa esas tasas acá en vez de las constantes.
 */
export function resolveInssRates(
  regime: InssRegime,
  activeEmployeeCount: number,
  legal: LegalRates = DEFAULT_LEGAL_RATES,
): { laboral: number; patronal: number } {
  const large = activeEmployeeCount >= legal.inssEmployerSizeThreshold;
  if (regime === "IVM_RP") {
    return { laboral: legal.inssIvmRpLaboral, patronal: large ? legal.inssIvmRpPatronalGte50 : legal.inssIvmRpPatronalLt50 };
  }
  return { laboral: legal.inssIntegralLaboral, patronal: large ? legal.inssIntegralPatronalGte50 : legal.inssIntegralPatronalLt50 };
}

/* ── Prestaciones sociales: modos de reconocimiento ─────────────────────────── */

/**
 * Aguinaldo, vacaciones e indemnización son obligaciones LEGALES: no existe un
 * modo "OFF". Solo cambia CUÁNDO se reflejan en el costo mensual:
 *  - ACCRUE_MONTHLY: se provisiona la fracción del mes (1/12, 2.5 días, tramo
 *    Art. 45) dentro del costo empresa.
 *  - ON_PAYMENT: el gasto se reconoce al pagar (diciembre / goce / liquidación).
 */
export type BenefitAccrualMode = "ACCRUE_MONTHLY" | "ON_PAYMENT";

/** Aguinaldo: 1/12 del salario mensual por mes trabajado (Art. 93 CT). */
const AGUINALDO_MONTHLY_RATE = 1 / 12;
/** Vacaciones: 2.5 días/mes × (salario/30) = 1/12 del salario (Art. 76 CT). */
const VACACIONES_MONTHLY_RATE = 2.5 / 30;
/** Indemnización Art. 45, años 1–3: 1 mes por año → 1/12 mensual. */
export const INDEMNIZACION_RATE_Y1_3 = 1 / 12;
/** Indemnización Art. 45, años 4–6: 20 días por año → (20/30)/12 mensual. */
export const INDEMNIZACION_RATE_Y4_6 = 20 / 30 / 12;

/* ── Configuración de nómina (PayrollRateConfig + conteo global) ────────────── */

export type PayrollRates = {
  inssRegime: InssRegime;
  /** Trabajadores activos de TODA la empresa (define la tasa patronal). */
  activeEmployeeCount: number;
  /**
   * prompt-nomina-config.md Fase 2 — se mantiene por compatibilidad (varios
   * consumidores, backend y frontend, todavía leen rates.inatecRate
   * directamente) pero deja de ser la fuente: siempre espejea
   * legal.inatecRate. computePayrollLineBreakdown ya lee de `legal`
   * directo, no de acá.
   */
  inatecRate: number;
  aguinaldoMode: BenefitAccrualMode;
  vacacionesMode: BenefitAccrualMode;
  indemnizacionMode: BenefitAccrualMode;
  /** Salario mínimo sectorial: solo para ADVERTIR salarios por debajo (no bloquea). */
  salarioMinimoSectorial: number;
  /** Tasas legales vigentes para el período de este cálculo (ver payroll-rate-config.ts). */
  legal: LegalRates;
};

/** Config por defecto: régimen Integral, empresa <50, todo provisionado mensual, tasas legales actuales. */
export const DEFAULT_PAYROLL_RATES: PayrollRates = {
  inssRegime: "INTEGRAL",
  activeEmployeeCount: 0,
  inatecRate: INATEC_RATE,
  aguinaldoMode: "ACCRUE_MONTHLY",
  vacacionesMode: "ACCRUE_MONTHLY",
  indemnizacionMode: "ACCRUE_MONTHLY",
  salarioMinimoSectorial: 0,
  legal: DEFAULT_LEGAL_RATES,
};

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * IR anual según la tabla progresiva para una renta neta anual dada.
 * prompt-nomina-config.md Fase 2 — `table` opcional, por defecto
 * DEFAULT_LEGAL_RATES.irTableAnnual (la tabla de siempre): todo llamador
 * existente que no la pase se comporta igual.
 */
export function computeAnnualIr(annualTaxable: number, table: readonly IrBracket[] = DEFAULT_LEGAL_RATES.irTableAnnual): number {
  if (!Number.isFinite(annualTaxable) || annualTaxable <= 0) return 0;
  let bracket = table[0];
  for (const b of table) {
    if (annualTaxable > b.from) bracket = b;
  }
  return Math.max(0, bracket.base + (annualTaxable - bracket.from) * bracket.rate);
}

export type PayrollLineBreakdownInput = {
  /** Salario mensual completo (base para anualizar el IR). */
  monthlySalary: number;
  /** Salario bruto del período, YA prorrateado por días trabajados. */
  grossSalary: number;
  daysWorked: number;
  totalDays: number;
  loanDeductions?: number;
  otherDeductions?: number;
  rates?: PayrollRates;
  /**
   * Tasa de provisión de indemnización vigente para ESTE empleado según su
   * antigüedad (indemnizacionAccrualRate en prestaciones-sociales.ts):
   * 1/12 (años 1–3), (20/30)/12 (años 4–6) o 0 (tope de 5 meses alcanzado).
   * Sin dato de antigüedad se asume el primer tramo.
   */
  indemnizacionRate?: number;
  /**
   * Retener IR salarial a este empleado (Employee.applyIrRetention). Varía
   * POR TRABAJADOR: quienes tributan por su cuenta no llevan retención.
   * Default true a nivel de función (la fórmula legal completa); en la
   * práctica el flag del empleado decide, y su default en DB es false.
   */
  applyIrRetention?: boolean;
  /**
   * Salario COTIZABLE mensual reportado al INSS (Employee.inssSalary) — puede
   * diferir del salario real. INSS laboral/patronal e INATEC se calculan
   * sobre ESTA base (así el sistema cuadra con la factura del INSS); las
   * prestaciones sociales siempre sobre el salario real. Default: monthlySalary.
   */
  inssMonthlySalary?: number;
  /**
   * INSS laboral a mano (Employee.inssFixedLaboral), C$ por MES. null/undefined =
   * el % de ley. 0 = no asegurado: sin INSS laboral, patronal ni INATEC.
   * Mayor a 0 = monto fijo (se prorratea como el salario; patronal normal).
   */
  inssFixedLaboral?: number | null;
  /**
   * Faltas INJUSTIFICADAS del período: cada una es un día de pago menos
   * (salario diario = mensual ÷ 30). Las justificadas no se pasan aquí.
   */
  absenceDays?: number;
};

export type PayrollLineBreakdown = {
  grossSalary: number;
  /** Retención INSS laboral (sobre el bruto prorrateado). */
  inssLaboral: number;
  /** IR mensual (Ley 822), prorrateado igual que el salario. */
  ir: number;
  loanDeductions: number;
  otherDeductions: number;
  /** Total de deducciones de la línea = INSS laboral + IR + préstamos + otras. */
  totalDeductions: number;
  /** Neto a pagar (nunca negativo). */
  netPay: number;
  inssPatronal: number;
  inatec: number;
  /** Salario por día (mensual ÷ 30) — referencia para faltas y vacaciones. */
  dailyRate: number;
  /** Días de falta injustificada del período. */
  absenceDays: number;
  /** Pago NO devengado por faltas (días × salario/30, topado al bruto). */
  absenceDeduction: number;
  /** Provisión del mes de aguinaldo (0 si aguinaldoMode=ON_PAYMENT). */
  aguinaldoAccrual: number;
  /** Provisión del mes de vacaciones (0 si vacacionesMode=ON_PAYMENT). */
  vacacionesAccrual: number;
  /** Provisión del mes de indemnización según tramo (0 si ON_PAYMENT o tope). */
  indemnizacionAccrual: number;
  /** Suma de las tres provisiones del período (compatibilidad con snapshots). */
  provisions: number;
  /** Costo total empresa = bruto + patronal + INATEC + provisiones. */
  employerCost: number;
};

/**
 * Desglose completo de una línea de nómina.
 *
 * IR: se calcula sobre el mes COMPLETO — IR_anual((salario − INSS laboral) × 12) / 12 —
 * y luego se prorratea por días trabajados, igual que el salario. Anualizar el
 * bruto ya prorrateado sesgaría el tramo de la tabla hacia abajo en meses parciales.
 *
 * Prestaciones: son costo PATRONAL — nunca tocan el neto del empleado. El
 * aguinaldo y la indemnización NO generan INSS patronal ni INATEC sobre sí
 * mismos (Art. 97 CT / Art. 19.3 Ley 822): las cargas se calculan solo sobre
 * el salario bruto.
 */
export function computePayrollLineBreakdown(input: PayrollLineBreakdownInput): PayrollLineBreakdown {
  const rates = input.rates ?? DEFAULT_PAYROLL_RATES;
  const inss = resolveInssRates(rates.inssRegime, rates.activeEmployeeCount, rates.legal);
  const grossSalary = Math.max(0, input.grossSalary);
  const monthlySalary = Math.max(0, input.monthlySalary);
  const loanDeductions = round2(Math.max(0, input.loanDeductions ?? 0));
  const otherDeductions = round2(Math.max(0, input.otherDeductions ?? 0));

  const prorationFactor = input.totalDays > 0 ? Math.min(1, Math.max(0, input.daysWorked / input.totalDays)) : 1;

  // Base COTIZABLE del INSS: el salario reportado al INSS (puede diferir del
  // real). INSS laboral/patronal e INATEC salen de esta base — igual que la
  // factura oficial. Se prorratea con el mismo factor que el salario.
  const inssMonthlyBase = Math.max(0, input.inssMonthlySalary ?? monthlySalary);
  const inssBaseForPeriod = inssMonthlyBase * prorationFactor;

  const fixedLaboral = input.inssFixedLaboral == null ? null : Math.max(0, input.inssFixedLaboral);
  const notInsured = fixedLaboral === 0;
  const monthlyLaboral = fixedLaboral ?? inssMonthlyBase * inss.laboral;
  const inssLaboral = round2(monthlyLaboral * prorationFactor);

  // IR solo si a ESTE empleado se le retiene (varía por trabajador: quien
  // tributa por su cuenta no lleva retención y su neto = bruto − INSS − préstamos).
  // La base imponible resta el INSS realmente retenido (sobre base cotizable).
  const applyIr = input.applyIrRetention ?? true;
  const irMonthlyFull = applyIr ? computeAnnualIr((monthlySalary - monthlyLaboral) * 12, rates.legal.irTableAnnual) / 12 : 0;
  const ir = round2(irMonthlyFull * prorationFactor);

  // Faltas injustificadas: cada día es pago NO devengado (salario/30). No es
  // una "deducción" al estilo INSS: es salario que no se ganó — por eso baja
  // el neto Y el costo empresa (el día no trabajado no le cuesta al patrón).
  const dailyRate = round2(monthlySalary / 30);
  const absenceDays = Math.max(0, input.absenceDays ?? 0);
  const absenceDeduction = round2(Math.min(grossSalary, dailyRate * absenceDays));

  const totalDeductions = round2(inssLaboral + ir + loanDeductions + otherDeductions);
  const netPay = round2(Math.max(0, grossSalary - absenceDeduction - totalDeductions));

  const inssPatronal = notInsured ? 0 : round2(inssBaseForPeriod * inss.patronal);
  const inatec = notInsured ? 0 : round2(inssBaseForPeriod * rates.legal.inatecRate);

  const indemnizacionRate = input.indemnizacionRate ?? INDEMNIZACION_RATE_Y1_3;
  // CIERRE EXACTO: la suma se redondea UNA sola vez (3 × 10,000/12 = 2,500.00,
  // números históricos intactos) y el ÚLTIMO componente con monto absorbe el
  // residuo de redondeo, de modo que aguinaldo + vacaciones + indemnización
  // === provisions al centavo (la UI y el CSV cierran sin descuadres).
  const aguinaldoRaw = rates.aguinaldoMode === "ACCRUE_MONTHLY" ? grossSalary * AGUINALDO_MONTHLY_RATE : 0;
  const vacacionesRaw = rates.vacacionesMode === "ACCRUE_MONTHLY" ? grossSalary * VACACIONES_MONTHLY_RATE : 0;
  const indemnizacionRaw = rates.indemnizacionMode === "ACCRUE_MONTHLY" ? grossSalary * indemnizacionRate : 0;

  const provisions = round2(aguinaldoRaw + vacacionesRaw + indemnizacionRaw);
  let aguinaldoAccrual = round2(aguinaldoRaw);
  let vacacionesAccrual = round2(vacacionesRaw);
  let indemnizacionAccrual = round2(indemnizacionRaw);
  if (indemnizacionRaw > 0) {
    indemnizacionAccrual = round2(provisions - aguinaldoAccrual - vacacionesAccrual);
  } else if (vacacionesRaw > 0) {
    vacacionesAccrual = round2(provisions - aguinaldoAccrual - indemnizacionAccrual);
  } else if (aguinaldoRaw > 0) {
    aguinaldoAccrual = round2(provisions - vacacionesAccrual - indemnizacionAccrual);
  }

  // Costo empresa = suma EXACTA de los componentes ya redondeados (cierra
  // contra lo que se muestra: salario devengado + patronal + INATEC +
  // provisiones). Las faltas restan: el día no trabajado no es costo.
  const employerCost = round2(round2(grossSalary) - absenceDeduction + inssPatronal + inatec + provisions);

  return {
    grossSalary: round2(grossSalary),
    inssLaboral,
    ir,
    loanDeductions,
    otherDeductions,
    totalDeductions,
    netPay,
    inssPatronal,
    inatec,
    dailyRate,
    absenceDays,
    absenceDeduction,
    aguinaldoAccrual,
    vacacionesAccrual,
    indemnizacionAccrual,
    provisions,
    employerCost,
  };
}

/* ── Reforma legal: validación pura (prompt-nomina-config.md Fase 2) ────────── */

export type LegalRatesInput = {
  inssIntegralLaboral: number;
  inssIntegralPatronalLt50: number;
  inssIntegralPatronalGte50: number;
  inssIvmRpLaboral: number;
  inssIvmRpPatronalLt50: number;
  inssIvmRpPatronalGte50: number;
  inssEmployerSizeThreshold: number;
  inatecRate: number;
  irTableAnnual: readonly IrBracket[];
  legalBasis: string;
};

const RATE_FIELD_LABELS: [keyof LegalRatesInput, string][] = [
  ["inssIntegralLaboral", "INSS laboral (Integral)"],
  ["inssIntegralPatronalLt50", "INSS patronal Integral, empresa <50"],
  ["inssIntegralPatronalGte50", "INSS patronal Integral, empresa ≥50"],
  ["inssIvmRpLaboral", "INSS laboral (IVM-RP)"],
  ["inssIvmRpPatronalLt50", "INSS patronal IVM-RP, empresa <50"],
  ["inssIvmRpPatronalGte50", "INSS patronal IVM-RP, empresa ≥50"],
  ["inatecRate", "INATEC"],
];

/**
 * Valida una reforma legal completa ANTES de guardarla — nunca deja que un
 * error de tipeo (una tasa fuera de rango, una base de la tabla IR
 * descuadrada) llegue a afectar un cálculo de planilla real. Lista de
 * errores en español; vacía si todo está bien. Pura — sin DB, así que
 * también corre en el navegador para la vista previa antes de enviar.
 */
export function validateLegalRates(input: LegalRatesInput): string[] {
  const errors: string[] = [];

  for (const [field, label] of RATE_FIELD_LABELS) {
    const value = input[field] as number;
    if (!Number.isFinite(value) || value < 0 || value >= 1) {
      errors.push(`${label}: la tasa debe estar entre 0 y 1 (ej. 0.07 para 7%).`);
    }
  }

  if (!Number.isInteger(input.inssEmployerSizeThreshold) || input.inssEmployerSizeThreshold < 1) {
    errors.push("El umbral de tamaño de empresa debe ser un número entero mayor o igual a 1.");
  }

  if (!input.irTableAnnual || input.irTableAnnual.length === 0) {
    errors.push("La tabla de IR anual no puede estar vacía.");
  } else {
    if (input.irTableAnnual[0].from !== 0) {
      errors.push("El primer tramo de la tabla de IR debe empezar en 0.");
    }
    for (let i = 0; i < input.irTableAnnual.length; i++) {
      const bracket = input.irTableAnnual[i];
      if (!Number.isFinite(bracket.rate) || bracket.rate < 0 || bracket.rate >= 1) {
        errors.push(`Tramo ${i + 1} de IR: la tasa debe estar entre 0 y 1.`);
      }
      if (i > 0) {
        const prev = input.irTableAnnual[i - 1];
        if (!(bracket.from > prev.from)) {
          errors.push(`Tramo ${i + 1} de IR: "desde" debe ser mayor que el del tramo anterior.`);
        }
        // Consistencia de la base: cada tramo se deriva del anterior. Sin
        // esto, un error de tipeo en una base descuadraría el IR de toda la
        // planilla sin que nadie lo note hasta cerrar el mes.
        const expectedBase = prev.base + (bracket.from - prev.from) * prev.rate;
        if (Math.abs(bracket.base - expectedBase) > 0.01) {
          errors.push(`Tramo ${i + 1} de IR: la base (${bracket.base}) no es consistente con el tramo anterior — debería ser ${round2(expectedBase)}.`);
        }
      }
    }
  }

  if (!input.legalBasis || input.legalBasis.trim().length < 3) {
    errors.push("La base legal debe tener al menos 3 caracteres.");
  }

  return errors;
}
