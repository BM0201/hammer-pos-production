import { prisma } from "@/lib/prisma";
import { getTreasuryAccountBalance } from "@/modules/treasury/service";

/**
 * Tarjetas del negocio y "presión de gastos" por cuenta: qué cuenta (con sus
 * tarjetas) carga más pagos frente a lo que le entra, para equilibrar desde
 * cuál se paga. Solo lee el libro mayor; no mueve dinero.
 */

const MANAGUA_OFFSET_MS = 6 * 3600 * 1000;
export const PRESSURE_WINDOW_DAYS = 30;

/** Próxima fecha (hoy o después, hora Managua) con ese día del mes; en meses cortos, el último día. */
export function nextMonthDay(day: number, now: Date = new Date()): { date: string; daysUntil: number } {
  const local = new Date(now.getTime() - MANAGUA_OFFSET_MS);
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), today = Date.UTC(y, m, local.getUTCDate());
  const at = (yy: number, mm: number) => Date.UTC(yy, mm, Math.min(day, new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate()));
  let target = at(y, m);
  if (target < today) target = at(y, m + 1);
  return { date: new Date(target).toISOString().slice(0, 10), daysUntil: Math.round((target - today) / 86_400_000) };
}

export type PressureInput = { accountId: string; label: string; currencyCode: string; spent: number; received: number; balance: number };
export type PressureRow = PressureInput & {
  /** Parte del gasto total de esa moneda que sale de esta cuenta (0–1). */
  share: number;
  /** Gasto ÷ lo que entró en el período; >1 = gasta más de lo que le entra. null si no entró nada. */
  pressure: number | null;
  /** Días que el saldo aguanta al ritmo de gasto del período; null si no gastó. */
  daysOfCover: number | null;
};

export function rankSpendingPressure(rows: PressureInput[], windowDays = PRESSURE_WINDOW_DAYS): { rows: PressureRow[]; suggestion: string | null } {
  const totalByCurrency = new Map<string, number>();
  for (const r of rows) totalByCurrency.set(r.currencyCode, (totalByCurrency.get(r.currencyCode) ?? 0) + r.spent);
  const ranked: PressureRow[] = rows
    .map((r) => {
      const total = totalByCurrency.get(r.currencyCode) ?? 0;
      return {
        ...r,
        share: total > 0 ? r.spent / total : 0,
        pressure: r.received > 0 ? r.spent / r.received : null,
        daysOfCover: r.spent > 0 ? Math.max(0, Math.floor(r.balance / (r.spent / windowDays))) : null,
      };
    })
    .sort((a, b) => b.spent - a.spent);

  // Peor: la que más gasta frente a lo que le entra (o gasta sin que le entre nada).
  const load = (r: PressureRow) => (r.spent <= 0 ? 0 : r.pressure ?? Number.POSITIVE_INFINITY);
  let suggestion: string | null = null;
  for (const currency of totalByCurrency.keys()) {
    const same = ranked.filter((r) => r.currencyCode === currency);
    const heaviest = [...same].sort((a, b) => load(b) - load(a))[0];
    const lightest = [...same].filter((r) => r.received > 0 && r !== heaviest).sort((a, b) => load(a) - load(b))[0];
    if (heaviest && lightest && load(heaviest) > 1 && load(lightest) < 1) {
      suggestion = `${heaviest.label} paga más de lo que le entra; pasa parte de esos pagos a ${lightest.label}, que tiene más holgura.`;
      break;
    }
  }
  return { rows: ranked, suggestion };
}

export async function getTreasuryCardsOverview(now: Date = new Date()) {
  const since = new Date(now.getTime() - PRESSURE_WINDOW_DAYS * 86_400_000);
  const accounts = await prisma.treasuryAccount.findMany({
    where: { type: "BANK", isActive: true },
    select: { id: true, bankName: true, accountAlias: true, currencyCode: true, cards: { where: { isActive: true }, orderBy: { label: "asc" } } },
    orderBy: [{ bankName: "asc" }, { accountAlias: "asc" }],
  });
  const ids = accounts.map((a) => a.id);
  // Los ajustes de conciliación corrigen el saldo, no son pagos ni ingresos.
  // Un traspaso cuenta como ingreso/gasto solo si la otra pata NO es otro banco propio: el depósito del
  // efectivo de las sucursales (custodia → banco) sí es lo que le entra; mover entre bancos o al ahorro, no.
  const [sums, cardSums, legs] = await Promise.all([
    prisma.treasuryEntry.groupBy({ by: ["accountId", "direction"], where: { accountId: { in: ids }, transferId: null, entryType: { not: "RECONCILIATION" }, occurredAt: { gte: since } }, _sum: { amount: true } }),
    prisma.treasuryEntry.groupBy({ by: ["cardId"], where: { accountId: { in: ids }, cardId: { not: null }, direction: "OUT", occurredAt: { gte: since } }, _sum: { amount: true } }),
    prisma.treasuryEntry.findMany({ where: { accountId: { in: ids }, transferId: { not: null }, entryType: { not: "EMERGENCY_SAVINGS" }, occurredAt: { gte: since } }, select: { transferId: true, accountId: true, direction: true, amount: true } }),
  ]);
  const otherLegs = legs.length === 0 ? [] : await prisma.treasuryEntry.findMany({
    where: { transferId: { in: legs.map((l) => l.transferId as string) }, accountId: { notIn: ids } }, select: { transferId: true },
  });
  const external = new Set(otherLegs.map((l) => l.transferId));
  const totals = new Map<string, number>();
  const add = (accountId: string, direction: string, amount: number) => totals.set(`${accountId}:${direction}`, (totals.get(`${accountId}:${direction}`) ?? 0) + amount);
  for (const s of sums) add(s.accountId, s.direction, Number(s._sum.amount ?? 0));
  for (const l of legs) if (external.has(l.transferId)) add(l.accountId, l.direction, Number(l.amount));
  const sumOf = (accountId: string, direction: "IN" | "OUT") => totals.get(`${accountId}:${direction}`) ?? 0;
  const cardSpent = new Map(cardSums.map((c) => [c.cardId as string, Number(c._sum.amount ?? 0)]));
  const balances = await Promise.all(ids.map((id) => getTreasuryAccountBalance(id)));

  const label = (a: (typeof accounts)[number]) => `${a.bankName} ${a.accountAlias}`.trim();
  const { rows, suggestion } = rankSpendingPressure(accounts.map((a, i) => ({
    accountId: a.id, label: label(a), currencyCode: a.currencyCode,
    spent: sumOf(a.id, "OUT"), received: sumOf(a.id, "IN"), balance: balances[i].balance,
  })));

  const cards = accounts.flatMap((a) => a.cards.map((c) => ({
    id: c.id, label: c.label, brand: c.brand, last4: c.last4, cardType: c.cardType,
    statementDay: c.statementDay, paymentDueDay: c.paymentDueDay,
    accountId: a.id, accountLabel: label(a), currencyCode: a.currencyCode,
    spentLast30: cardSpent.get(c.id) ?? 0,
    nextStatement: c.statementDay ? nextMonthDay(c.statementDay, now) : null,
    nextPayment: c.paymentDueDay ? nextMonthDay(c.paymentDueDay, now) : null,
  })));

  return { windowDays: PRESSURE_WINDOW_DAYS, cards, pressure: rows, suggestion };
}
