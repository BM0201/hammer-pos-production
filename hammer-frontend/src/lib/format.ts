/**
 * Utilidades de formateo reutilizables — moneda, cantidades, fechas.
 * Centraliza lógica duplicada en múltiples componentes.
 */

const moneyFormatter = new Intl.NumberFormat("es-NI", {
  style: "currency",
  currency: "NIO",
  maximumFractionDigits: 2,
});

const qtyFormatter = new Intl.NumberFormat("es-NI", {
  maximumFractionDigits: 4,
});

/** Formatea un valor numérico como moneda nicaragüense (C$). */
export function money(value: number | string | null | undefined): string {
  const num = Number(value ?? 0);
  return moneyFormatter.format(Number.isFinite(num) ? num : 0);
}

/** Dólares: "US$45.00" (los dólares de la gaveta se anotan aparte de los córdobas). */
export function usdMoney(value: number | string | null | undefined): string {
  return `US$${numFixed(value, 2)}`;
}

/** Formatea una cantidad numérica con hasta 4 decimales. */
export function qty(value: number | string | null | undefined): string {
  const num = Number(value ?? 0);
  return qtyFormatter.format(Number.isFinite(num) ? num : 0);
}

/** Formatea una fecha ISO a string legible en español-NI. */
export function fmtDate(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleDateString("es-NI", { year: "numeric", month: "short", day: "numeric" });
}

/** Formatea una fecha ISO a string con hora. */
export function fmtDateTime(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleString("es-NI");
}

/** Fecha + hora compacta ("15/3/26, 2:30 p. m.") — duplicada en ~6 archivos
 * (brain, sales, cameras, security, users/activity) antes de esta función. */
export function fmtDateTimeShort(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleString("es-NI", { dateStyle: "short", timeStyle: "short" });
}

/** Fecha + hora con mes en letras ("15 mar 2026, 2:30 p. m.") — duplicada
 * en 3 archivos (brain/decision-center, decision-detail-drawer, account/mfa)
 * antes de esta función. */
export function fmtDateTimeMedium(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleString("es-NI", { dateStyle: "medium", timeStyle: "short" });
}

/** Fecha + hora numérica ("15/03/2026, 02:30") — duplicada en
 * master/audit/print-logs y master/history antes de esta función. */
export function fmtDateTimeNumeric(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleString("es-NI", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

/** Fecha con día de la semana ("lunes, 15 mar") — duplicada en
 * cash-indicator-panel y cash-accumulation-bar antes de esta función. */
export function fmtWeekdayDate(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleDateString("es-NI", { weekday: "long", day: "2-digit", month: "short" });
}

/**
 * Fecha con día siempre a 2 dígitos ("04 mar 2026") — duplicada en
 * retained-cash-expense-list y master/pricing antes de esta función.
 * NO es lo mismo que fmtDate() de este archivo (day:"numeric", sin
 * relleno — "4 mar 2026") ni que fmtDateShort() de payroll-calc.ts
 * (construida a mano en UTC, sin relleno tampoco) — nombrada distinto
 * a propósito para no invitar a confundirlas.
 */
export function fmtDatePadded(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleDateString("es-NI", { day: "2-digit", month: "short", year: "numeric" });
}

/** Fecha numérica por defecto del motor ("5/3/2026") — sin opciones,
 * duplicada en 6 archivos antes de esta función. NO es lo mismo que
 * fmtDate() de este archivo ("5 mar 2026", con mes en letras). */
export function fmtDateNumeric(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleDateString("es-NI");
}

/** Día y mes abreviado, sin año ("05-mar") — duplicada en login y
 * branch/cash-destination antes de esta función. */
export function fmtDayMonth(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleDateString("es-NI", { day: "2-digit", month: "short" });
}

/**
 * Día y mes abreviado, leído en UTC (no cambia de día por la zona
 * horaria del navegador) — duplicada en expense-manager.tsx (x2) y
 * master/operations/page.tsx antes de esta función. NO es lo mismo que
 * fmtDayMonth() (esa lee en la zona horaria local del navegador, esta
 * fuerza UTC a propósito para fechas de negocio "puras").
 */
export function fmtDayMonthUTC(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleDateString("es-NI", { day: "numeric", month: "short", timeZone: "UTC" });
}

/** Solo hora, "hh:mm am/pm" en hora local del dispositivo — duplicada en
 * audit-log-viewer, attendance-panel y attendance-calendar (las dos
 * últimas con el mismo fmtTime() byte a byte, mismo comentario incluso)
 * antes de esta función. */
export function fmtTimeNumeric(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleTimeString("es-NI", { hour: "numeric", minute: "2-digit" });
}

/** Solo hora, con hora SIEMPRE a 2 dígitos ("02:30 p. m.", no "2:30 p. m.")
 * — duplicada en branch/cash-destination, sales-dashboard y
 * master/operations antes de esta función. NO es lo mismo que
 * fmtTimeNumeric() (esa no rellena la hora). */
export function fmtTimeShort(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  return d.toLocaleTimeString("es-NI", { hour: "2-digit", minute: "2-digit" });
}

/** Convierte una proporción (0-1) a porcentaje con 1 decimal ("15.5%"),
 * "—" si es null/undefined — duplicada byte a byte en
 * master/production/recipes/[id] y master/production/batches/[id] antes
 * de esta función. */
export function fmtRatioPercent(value: number | null | undefined): string {
  return value == null ? "—" : `${(value * 100).toFixed(1)}%`;
}

/**
 * money() sin decimales, redondeado con Math.round (no vía Intl) — para
 * etiquetas compactas donde 2 decimales sobran (ej. barra de composición
 * de nómina). Se usa Math.round explícito en vez de maximumFractionDigits:0
 * porque no se puede garantizar el mismo modo de redondeo en el borde .5
 * entre Math.round (siempre hacia arriba) y el redondeo que use Intl según
 * el motor — moverla acá es un relocate literal de fmtC0, sin ese riesgo.
 */
export function moneyRounded(value: number): string {
  return `C$${Math.round(value).toLocaleString("es-NI")}`;
}

/**
 * money() sin decimales, vía Intl directo (maximumFractionDigits: 0) — NO
 * intercambiable con moneyRounded(): difieren en negativos (Math.round(-0.5)
 * = -0 → "C$-0"; Intl redondea -0.5 lejos de cero → "-C$1"). Usada en
 * dashboards de reportes de ventas (siempre valores ≥ 0 en la práctica, pero
 * se mantiene separada de moneyRounded por si alguna vez no lo son).
 */
const money0Formatter = new Intl.NumberFormat("es-NI", { style: "currency", currency: "NIO", maximumFractionDigits: 0 });
export function money0(value: number): string {
  return money0Formatter.format(value);
}

/**
 * prompt-inventario-inicio-fix.md Commit 2 §1 — "el número con clamp() y
 * nunca cortado: si no entra, formato compacto ('C$ 135.0 mil') con el
 * exacto en el tooltip". El KPI muestra SIEMPRE esta versión (el valor
 * completo va en el title/tooltip del elemento, no acá) — así el número
 * nunca obliga a la tarjeta a crecer o a recortarse.
 */
export function moneyCompact(value: number): string {
  const num = Number.isFinite(value) ? value : 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? "-" : "";
  if (abs < 1000) return money0(num);
  if (abs < 1_000_000) return `${sign}C$ ${(abs / 1000).toFixed(1)} mil`;
  return `${sign}C$ ${(abs / 1_000_000).toFixed(1)} M`;
}

/**
 * Cantidad con N decimales EXACTOS (rellena con ceros) — a diferencia de
 * qty(), que recorta ceros de sobra (maximumFractionDigits sin minimum).
 * decimals=2 por default. Usada donde varios campos comparten un mismo
 * formateador con distinto N (ej. pies, costo por pie, gastos de viaje).
 */
export function numFixed(value: number | string | null | undefined, decimals = 2): string {
  const num = value === null || value === undefined ? 0 : typeof value === "number" ? value : Number(value);
  return num.toLocaleString("es-NI", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/**
 * Cantidad con hasta 2 decimales, sin símbolo (recorta ceros de sobra,
 * como qty() pero con 2 en vez de 4) — usada para cantidades de
 * paquete/suelto en fusión de inventario.
 */
export function qty2(value: number): string {
  return value.toLocaleString("es-NI", { maximumFractionDigits: 2 });
}

/**
 * Últimos 4 dígitos visibles, el resto enmascarado — el usuario reconoce la
 * cuenta por el banco y esos dígitos, no por el número completo en pantalla.
 * Movida acá desde branch/cash-destination/page.tsx (prompt-tesoreria-
 * depositos.md Fase 2) para que formatBankAccountOption la reuse.
 */
export function maskAccountNumber(accountNumber: string): string {
  return accountNumber.length <= 4 ? accountNumber : `····${accountNumber.slice(-4)}`;
}

const CURRENCY_LABELS: Record<string, { symbol: string; name: string }> = {
  NIO: { symbol: "C$", name: "Córdobas" },
  USD: { symbol: "US$", name: "Dólares" },
};

/**
 * prompt-tesoreria-depositos.md Fase 2 (Bug 2) — los selectores de cuenta
 * bancaria mostraban "banco · alias · número" sin moneda, y un depósito de
 * efectivo en córdobas podía confirmarse contra una cuenta en dólares sin
 * ninguna señal visual. Un solo formato para TODOS los selectores, con la
 * moneda SIEMPRE visible: "BAC · Operaciones · ····4821 · C$ Córdobas".
 * `balance` opcional agrega el saldo, en la moneda propia de la cuenta
 * (nunca convertido).
 */
export function formatBankAccountOption(
  account: { bankName: string; accountAlias: string; accountNumber: string; currencyCode: string },
  opts?: { balance?: number },
): string {
  const currency = CURRENCY_LABELS[account.currencyCode] ?? { symbol: account.currencyCode, name: account.currencyCode };
  const base = `${account.bankName} · ${account.accountAlias} · ${maskAccountNumber(account.accountNumber)} · ${currency.symbol} ${currency.name}`;
  if (opts?.balance === undefined) return base;
  const amount = opts.balance.toLocaleString("es-NI", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${base} · ${currency.symbol}${amount}`;
}

/** "YYYY-MM-DD" del día LOCAL del dispositivo (Managua). toISOString() da el día UTC: después de las 6 pm ya es "mañana". */
export function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
