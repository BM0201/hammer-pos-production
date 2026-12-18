import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";
import { getActiveCashSession } from "@/modules/cash-session/service";
import { createOperatingExpense } from "@/modules/pricing/service";
import { recordAccountPaymentTx } from "@/modules/treasury/service";

/**
 * Camiones (2026-12-18): ficha del camión (especificaciones y cómo se paga) y
 * sus pagos. Un pago NO es un sistema nuevo: es un gasto de Transporte con
 * truckId, pagado por los caminos que ya existen — gaveta abierta
 * (createOperatingExpense + EXPENSE_OUT) o cuenta de banco (mismo patrón que el
 * gasto con efectivo retenido: OperatingExpense + TreasuryEntry con
 * expensePaymentId). Así Finanzas y Tesorería lo cuentan igual que cualquier gasto.
 * "A crédito" es solo cómo se paga en la ficha: el dinero sale cuando se le paga al proveedor.
 */

const optText = (max: number) => z.string().trim().max(max).optional().nullable();
const optId = z.string().min(1).optional().nullable();

export const truckSchema = z.object({
  name: z.string().trim().min(1, "Ponle un nombre al camión").max(120),
  plate: optText(32),
  fuelEfficiencyKmPerGallon: z.coerce.number().positive().optional().nullable(),
  maintenanceCostPerKm: z.coerce.number().nonnegative().optional().nullable(),
  notes: optText(1000),
  brand: optText(60),
  model: optText(60),
  year: z.coerce.number().int().min(1950).max(2100).optional().nullable(),
  capacity: z.coerce.number().positive().optional().nullable(),
  capacityUnit: z.enum(["TON", "M3"]).optional().nullable(),
  truckType: optText(60),
  branchId: optId,
  driverEmployeeId: optId,
  ownership: z.enum(["OWN", "RENTED"]).optional(),
  payee: optText(120),
  paymentMethod: z.enum(["CASH", "BANK", "CREDIT"]).optional().nullable(),
  paymentAmount: z.coerce.number().nonnegative().optional().nullable(),
  paymentFrequency: z.enum(["MONTHLY", "PER_TRIP", "OTHER"]).optional().nullable(),
  isActive: z.boolean().optional(),
});
export type TruckInput = z.infer<typeof truckSchema>;

export const truckPaymentSchema = z
  .object({
    method: z.enum(["CASH_DRAWER", "BANK"]),
    amount: z.coerce.number().positive("El monto debe ser mayor que 0"),
    conceptId: z.string().min(1, "Elige qué se pagó"),
    branchId: optId,
    accountId: optId,
    cardId: optId,
    description: optText(200),
    payee: optText(160),
    receiptNumber: optText(80),
  })
  .refine((d) => d.method !== "BANK" || Boolean(d.accountId), { path: ["accountId"], message: "Elige la cuenta de banco" });
export type TruckPaymentInput = z.infer<typeof truckPaymentSchema>;

const round2 = (v: number) => Math.round(v * 100) / 100;
const dec = (v: number | null | undefined) => (v == null ? null : new Prisma.Decimal(v));
const textOrNull = (v: string | null | undefined) => (v?.trim() ? v.trim() : null);

/** Convierte la entrada (completa o parcial) a columnas; lo que no viene no se toca. */
function truckData(input: Partial<TruckInput>) {
  const data: Record<string, unknown> = {};
  const set = <K extends keyof TruckInput>(key: K, value: unknown) => {
    if (input[key] !== undefined) data[key] = value;
  };
  set("name", input.name?.trim());
  for (const key of ["plate", "notes", "brand", "model", "truckType", "payee"] as const) set(key, textOrNull(input[key]));
  set("fuelEfficiencyKmPerGallon", dec(input.fuelEfficiencyKmPerGallon));
  set("maintenanceCostPerKm", new Prisma.Decimal(input.maintenanceCostPerKm ?? 0));
  set("capacity", dec(input.capacity));
  set("paymentAmount", dec(input.paymentAmount == null ? null : round2(input.paymentAmount)));
  for (const key of ["year", "capacityUnit", "branchId", "driverEmployeeId", "paymentMethod", "paymentFrequency"] as const) set(key, input[key] || null);
  set("ownership", input.ownership);
  set("isActive", input.isActive);
  return data;
}

export async function createTruck(input: TruckInput, actorUserId: string) {
  const truck = await prisma.truck.create({ data: truckData(input) as Prisma.TruckUncheckedCreateInput });
  await logAuditEvent({ actorUserId, module: "internal-freight", action: "truck.created", entityType: "Truck", entityId: truck.id, metadataJson: { plate: truck.plate } });
  return truck;
}

/** Editar o dar de baja (isActive=false). Nunca borra: los viajes y pagos siguen ligados. */
export async function updateTruck(id: string, input: Partial<TruckInput>, actorUserId: string) {
  const truck = await prisma.truck.update({ where: { id }, data: truckData(input) as Prisma.TruckUncheckedUpdateInput });
  await logAuditEvent({ actorUserId, module: "internal-freight", action: "truck.updated", entityType: "Truck", entityId: id, metadataJson: { fields: Object.keys(input) } });
  return truck;
}

/** Lista con sucursal, chofer y total pagado por camión. */
export async function listTrucks() {
  const [trucks, totals] = await Promise.all([
    prisma.truck.findMany({
      orderBy: [{ isActive: "desc" }, { name: "asc" }],
      include: { branch: { select: { code: true, name: true } }, driver: { select: { fullName: true } } },
    }),
    prisma.operatingExpense.groupBy({
      by: ["truckId"],
      where: { truckId: { not: null }, isActive: true, kind: "PAID" },
      _sum: { amount: true },
    }),
  ]);
  const paid = new Map(totals.map((t) => [t.truckId, t._sum.amount ?? new Prisma.Decimal(0)]));
  return trucks.map((t) => ({ ...t, totalPaid: paid.get(t.id) ?? new Prisma.Decimal(0) }));
}

type PaymentExpense = {
  id: string;
  amount: Prisma.Decimal;
  paidAt: Date | null;
  createdAt: Date;
  description: string;
  payee: string | null;
  receiptNumber: string | null;
  cashMovementId: string | null;
  concept: { name: string } | null;
  branch: { code: string };
};
type PaymentEntry = { expensePaymentId: string | null; account: { bankName: string; accountAlias: string }; card: { label: string } | null };

/** Puro: cada gasto del camión con "con qué se pagó", y el total. */
export function buildTruckPaymentRows(expenses: PaymentExpense[], entries: PaymentEntry[]) {
  const entryByExpense = new Map(entries.map((e) => [e.expensePaymentId, e]));
  const rows = expenses.map((e) => {
    const entry = entryByExpense.get(e.id);
    const method = e.cashMovementId
      ? `Gaveta de caja (${e.branch.code})`
      : entry
        ? `Banco: ${entry.account.accountAlias || entry.account.bankName}${entry.card ? ` · ${entry.card.label}` : ""}`
        : "Sin salida de dinero";
    return {
      id: e.id,
      date: e.paidAt ?? e.createdAt,
      concept: e.concept?.name ?? "Transporte",
      description: e.description,
      payee: e.payee,
      receiptNumber: e.receiptNumber,
      amount: Number(e.amount),
      method,
    };
  });
  return { rows, total: round2(rows.reduce((sum, r) => sum + r.amount, 0)) };
}

export async function listTruckPayments(truckId: string) {
  const expenses = await prisma.operatingExpense.findMany({
    where: { truckId, isActive: true, kind: "PAID" },
    orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      amount: true,
      paidAt: true,
      createdAt: true,
      description: true,
      payee: true,
      receiptNumber: true,
      cashMovementId: true,
      concept: { select: { name: true } },
      branch: { select: { code: true } },
    },
  });
  const entries = await prisma.treasuryEntry.findMany({
    where: { expensePaymentId: { in: expenses.map((e) => e.id) } },
    select: { expensePaymentId: true, account: { select: { bankName: true, accountAlias: true } }, card: { select: { label: true } } },
  });
  return buildTruckPaymentRows(expenses, entries);
}

export async function recordTruckPayment(truckId: string, input: TruckPaymentInput, actorUserId: string) {
  const truck = await prisma.truck.findUnique({ where: { id: truckId } });
  if (!truck || !truck.isActive) throw new Error("VALIDATION_ERROR: el camión no existe o está dado de baja");
  const branchId = input.branchId || truck.branchId;
  if (!branchId) throw new Error("VALIDATION_ERROR: elige la sucursal que paga (el camión no tiene sucursal asignada)");
  const concept = await prisma.expenseConcept.findUnique({ where: { id: input.conceptId }, select: { name: true, category: true } });
  if (!concept || concept.category !== "TRANSPORT") throw new Error("VALIDATION_ERROR: elige qué se pagó");

  const amount = round2(input.amount);
  const description = textOrNull(input.description) ?? `${concept.name} — ${truck.name}${truck.plate ? ` (${truck.plate})` : ""}`;
  const payee = textOrNull(input.payee) ?? truck.payee;
  const receiptNumber = textOrNull(input.receiptNumber);

  let expenseId: string;
  let treasuryEntryId: string | null = null;
  if (input.method === "CASH_DRAWER") {
    if (!(await getActiveCashSession({ branchId }))) {
      throw new Error("VALIDATION_ERROR: esa sucursal no tiene la caja abierta; ábrela o paga desde una cuenta de banco");
    }
    const expense = await createOperatingExpense(
      { branchId, category: "TRANSPORT", description, amount, conceptId: input.conceptId, payee: payee ?? undefined, receiptNumber: receiptNumber ?? undefined },
      actorUserId,
      { registerCashMovement: true, truckId },
    );
    expenseId = expense.id;
  } else {
    const result = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const expense = await tx.operatingExpense.create({
        data: {
          branchId,
          category: "TRANSPORT",
          description,
          amount: new Prisma.Decimal(amount),
          // Desembolso puntual, igual que el gasto con efectivo retenido: no es presupuesto mensual.
          effectiveFrom: now,
          effectiveTo: now,
          paidAt: now,
          kind: "PAID",
          conceptId: input.conceptId,
          payee,
          receiptNumber,
          createdByUserId: actorUserId,
          truckId,
        },
      });
      const entry = await recordAccountPaymentTx(tx, {
        accountId: input.accountId!,
        amount,
        entryType: "EXPENSE",
        counterpartyType: "SUPPLIER",
        counterpartyName: payee,
        cardId: input.cardId ?? null,
        reference: receiptNumber,
        notes: description,
        expensePaymentId: expense.id,
        createdByUserId: actorUserId,
      });
      return { expenseId: expense.id, treasuryEntryId: entry.id };
    });
    expenseId = result.expenseId;
    treasuryEntryId = result.treasuryEntryId;
  }

  await logAuditEvent({
    actorUserId,
    branchId,
    module: "internal-freight",
    action: "truck.payment_recorded",
    entityType: "Truck",
    entityId: truckId,
    metadataJson: { expenseId, treasuryEntryId, amount, method: input.method, concept: concept.name },
  });
  return { expenseId, treasuryEntryId };
}
