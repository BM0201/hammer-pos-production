/**
 * Reparto quincenal del neto — módulo PURO (sin DB), fuente única de la regla.
 *
 * El INSS (y el IR y los préstamos mensuales) se cobran UNA vez al mes, no por
 * quincena. Repartir el neto 50/50 escondía media deducción en cada quincena
 * (a 6,000 de media quincena se le restaban 228.19 "invisibles" en vez de los
 * 456.37 completos una sola vez). Regla correcta:
 *
 *   1ª quincena (día 15)      = MEDIO SALARIO completo, sin deducciones.
 *   2ª quincena (fin de mes)  = neto restante = medio salario − TODAS las
 *                               deducciones mensuales (INSS + IR + préstamos).
 *
 * Si las deducciones superan medio salario, la 1ª se recorta para que la suma
 * sea EXACTAMENTE el neto del mes (la 2ª nunca es negativa).
 */

const round2 = (v: number) => Math.round(v * 100) / 100;

export function splitNetPayBiweekly(
  grossSalary: number,
  netPay: number,
  /** Lo que se descuenta en la 1ª quincena (adelantos y 1ª cuota de préstamos quincenales). */
  firstHalfDeductions = 0,
): { firstHalf: number; secondHalf: number } {
  const net = Math.max(0, netPay);
  const firstHalf = round2(Math.min(Math.max(0, round2(Math.max(0, grossSalary) / 2) - Math.max(0, firstHalfDeductions)), net));
  const secondHalf = round2(net - firstHalf);
  return { firstHalf, secondHalf };
}

/** Préstamo o adelanto pendiente, en el orden en que se dio. */
export type LoanForDeduction = {
  outstandingBalance: number;
  installmentAmount: number | null;
  /** MONTHLY (cuota a fin de mes), BIWEEKLY (una cuota cada quincena) o ADVANCE (adelanto de pago). */
  installmentFrequency: string;
  issuedAt: Date;
};

/**
 * Cuánto se descuenta de préstamos en el mes y cuánto de eso va en la 1ª quincena.
 * - ADVANCE (adelanto de pago): TODO el saldo en el siguiente pago: la 1ª si se dio
 *   antes del pago del 15, si no la 2ª.
 * - BIWEEKLY: una cuota en cada quincena (solo la 2ª si se dio después del 15).
 * - MONTHLY: la cuota (o todo el saldo sin cuota) a fin de mes.
 * Nunca pasa de medio salario en la 1ª ni del salario en el mes.
 */
export function splitLoanDeductions(
  loans: LoanForDeduction[],
  grossSalary: number,
  firstPayday: Date,
): { total: number; firstHalf: number } {
  let roomMonth = Math.max(0, grossSalary);
  let roomFirst = round2(roomMonth / 2);
  let total = 0;
  let firstHalf = 0;
  for (const loan of loans) {
    let balance = Math.max(0, loan.outstandingBalance);
    const beforeFirstPay = loan.issuedAt.getTime() < firstPayday.getTime();
    const cuota = loan.installmentAmount && loan.installmentAmount > 0 ? loan.installmentAmount : balance;
    let wantFirst = 0;
    let wantSecond = 0;
    if (loan.installmentFrequency === "ADVANCE") {
      if (beforeFirstPay) wantFirst = balance;
      else wantSecond = balance;
    } else if (loan.installmentFrequency === "BIWEEKLY") {
      if (beforeFirstPay) wantFirst = Math.min(cuota, balance);
      wantSecond = Math.min(cuota, balance - wantFirst);
    } else {
      wantSecond = Math.min(cuota, balance);
    }
    const first = round2(Math.min(wantFirst, roomFirst, roomMonth));
    roomFirst = round2(roomFirst - first);
    roomMonth = round2(roomMonth - first);
    balance -= first;
    // Lo que no cupo en la 1ª se intenta en la 2ª.
    const second = round2(Math.min(wantSecond + (wantFirst - first), balance, roomMonth));
    roomMonth = round2(roomMonth - second);
    total = round2(total + first + second);
    firstHalf = round2(firstHalf + first);
  }
  return { total, firstHalf };
}

/** Parte del descuento por faltas que sale del pago del 15: la de los días 1–15. */
export function firstHalfAbsenceAmount(absenceDeduction: number, absenceDays: number, firstHalfDays: number): number {
  if (absenceDays <= 0) return 0;
  return round2((absenceDeduction * Math.min(absenceDays, Math.max(0, firstHalfDays))) / absenceDays);
}
