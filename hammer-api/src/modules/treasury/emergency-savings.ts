import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { createInternalTransferTx, getTreasuryAccountBalance } from "@/modules/treasury/service";

/**
 * Ahorro de emergencia: al confirmar cada día operativo se aparta solo un % de
 * la venta de ese día, como traspaso de la cuenta origen a la de emergencia.
 * Si el día se reabre y se vuelve a confirmar con otra venta, se traspasa solo
 * la diferencia (nunca dos veces).
 */

const SETTING_KEY = "treasury_emergency_savings";

export type EmergencySavingsConfig = { percent: number; sourceAccountId: string | null; emergencyAccountId: string | null };
const OFF: EmergencySavingsConfig = { percent: 0, sourceAccountId: null, emergencyAccountId: null };

const round2 = (n: number) => Math.round(n * 100) / 100;
const dayReference = (operationalDayId: string) => `ahorro-dia:${operationalDayId}`;

/** Cuánto falta traspasar (positivo) o devolver (negativo) para que lo apartado de ese día sea el % de su venta. */
export function emergencySavingsDelta(salesTotal: number, percent: number, alreadySaved: number): number {
  const target = percent > 0 && salesTotal > 0 ? round2((salesTotal * percent) / 100) : 0;
  return round2(target - alreadySaved);
}

export async function readConfig(db: Prisma.TransactionClient | typeof prisma): Promise<EmergencySavingsConfig> {
  const row = await db.systemSetting.findUnique({ where: { key: SETTING_KEY } });
  if (!row) return OFF;
  try {
    const v = JSON.parse(row.value) as Partial<EmergencySavingsConfig>;
    return { percent: Number(v.percent) || 0, sourceAccountId: v.sourceAccountId ?? null, emergencyAccountId: v.emergencyAccountId ?? null };
  } catch {
    return OFF;
  }
}

export async function setEmergencySavingsConfig(input: EmergencySavingsConfig & { actorUserId: string }) {
  const config: EmergencySavingsConfig = { percent: round2(input.percent), sourceAccountId: input.sourceAccountId, emergencyAccountId: input.emergencyAccountId };
  if (config.percent > 0) {
    if (!config.sourceAccountId || !config.emergencyAccountId) throw new Error("VALIDATION_ERROR: elige de qué cuenta sale el ahorro y cuál es la cuenta de emergencia.");
    if (config.sourceAccountId === config.emergencyAccountId) throw new Error("VALIDATION_ERROR: la cuenta de emergencia tiene que ser otra cuenta.");
    const accounts = await prisma.treasuryAccount.findMany({ where: { id: { in: [config.sourceAccountId, config.emergencyAccountId] }, isActive: true }, select: { currencyCode: true } });
    if (accounts.length !== 2) throw new Error("VALIDATION_ERROR: alguna de las cuentas no existe o está inactiva.");
    // La venta del día está en córdobas: las dos cuentas tienen que ser en córdobas.
    if (accounts.some((a) => a.currencyCode !== "NIO")) throw new Error("VALIDATION_ERROR: el ahorro sale de la venta en córdobas; usa dos cuentas en córdobas.");
  }
  await prisma.systemSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value: JSON.stringify(config), updatedByUserId: input.actorUserId },
    update: { value: JSON.stringify(config), updatedByUserId: input.actorUserId },
  });
  await logAuditEvent({ actorUserId: input.actorUserId, module: "treasury", action: "EMERGENCY_SAVINGS_CONFIG_CHANGED", entityType: "SystemSetting", entityId: SETTING_KEY, metadataJson: config });
  return config;
}

/** Dentro de la transacción que confirma el día. Nunca impide confirmar: si la configuración no sirve, no aparta nada. */
export async function applyEmergencySavingsTx(tx: Prisma.TransactionClient, input: { operationalDayId: string; salesTotal: number; actorUserId: string }) {
  const config = await readConfig(tx);
  if (!config.sourceAccountId || !config.emergencyAccountId || config.sourceAccountId === config.emergencyAccountId) return null;
  const accounts = await tx.treasuryAccount.findMany({ where: { id: { in: [config.sourceAccountId, config.emergencyAccountId] }, isActive: true, currencyCode: "NIO" }, select: { id: true } });
  if (accounts.length !== 2) return null;

  const reference = dayReference(input.operationalDayId);
  const prior = await tx.treasuryEntry.groupBy({ by: ["direction"], where: { accountId: config.emergencyAccountId, reference, entryType: "EMERGENCY_SAVINGS" }, _sum: { amount: true } });
  const saved = prior.reduce((acc, p) => acc + (p.direction === "IN" ? 1 : -1) * Number(p._sum.amount ?? 0), 0);
  const delta = emergencySavingsDelta(input.salesTotal, config.percent, saved);
  if (Math.abs(delta) < 0.01) return null;

  const toEmergency = delta > 0;
  await createInternalTransferTx(tx, {
    fromAccountId: toEmergency ? config.sourceAccountId : config.emergencyAccountId,
    toAccountId: toEmergency ? config.emergencyAccountId : config.sourceAccountId,
    fromAmount: Math.abs(delta),
    entryType: "EMERGENCY_SAVINGS",
    counterpartyType: "INTERNAL",
    counterpartyName: "Ahorro de emergencia",
    reference,
    notes: toEmergency
      ? `${config.percent}% de la venta del día (C$${round2(input.salesTotal)})`
      : `Ajuste: la venta del día cambió a C$${round2(input.salesTotal)}`,
    createdByUserId: input.actorUserId,
  });
  return delta;
}

export async function getEmergencySavingsStatus() {
  const config = await readConfig(prisma);
  if (!config.emergencyAccountId) return { config, emergencyBalance: null, savedLast30: 0 };
  const since = new Date(Date.now() - 30 * 86_400_000);
  const [balance, last30] = await Promise.all([
    getTreasuryAccountBalance(config.emergencyAccountId),
    prisma.treasuryEntry.groupBy({ by: ["direction"], where: { accountId: config.emergencyAccountId, entryType: "EMERGENCY_SAVINGS", occurredAt: { gte: since } }, _sum: { amount: true } }),
  ]);
  const savedLast30 = round2(last30.reduce((acc, p) => acc + (p.direction === "IN" ? 1 : -1) * Number(p._sum.amount ?? 0), 0));
  return { config, emergencyBalance: balance.balance, savedLast30 };
}
