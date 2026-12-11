/**
 * Pagos del aguinaldo fuera de la liquidación: adelantos durante el período
 * (1-dic → 30-nov) y el pago de diciembre. Solo registra lo pagado (como el
 * ledger de vacaciones): no mueve caja ni banco. La liquidación descuenta lo
 * ya pagado del período para no pagarlo dos veces.
 */
import { prisma } from "@/lib/prisma";
import { logAuditEvent } from "@/modules/audit/service";

const AGUINALDO_PAYMENT_KINDS = ["ADELANTO", "PAGO"] as const;
type AguinaldoPaymentKind = (typeof AGUINALDO_PAYMENT_KINDS)[number];

function parseDate(iso: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error("INVALID_INPUT: date debe ser YYYY-MM-DD");
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

export async function registerAguinaldoPayment(
  input: { employeeId: string; periodYear: number; kind: AguinaldoPaymentKind; amount: number; date: string; notes?: string | null },
  actorUserId?: string,
) {
  if (!AGUINALDO_PAYMENT_KINDS.includes(input.kind)) throw new Error("INVALID_INPUT: kind debe ser ADELANTO o PAGO");
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error("INVALID_INPUT: el monto debe ser mayor a 0");
  const employee = await prisma.employee.findUnique({ where: { id: input.employeeId }, select: { branchId: true } });
  if (!employee) throw new Error("EMPLOYEE_NOT_FOUND");
  const date = parseDate(input.date);
  if (date > new Date()) throw new Error("INVALID_INPUT: no se registran pagos de fechas futuras");

  const payment = await prisma.aguinaldoPayment.create({
    data: {
      employeeId: input.employeeId,
      periodYear: input.periodYear,
      kind: input.kind,
      amount: input.amount,
      date,
      notes: input.notes?.trim() || null,
      createdByUserId: actorUserId ?? null,
    },
  });

  await logAuditEvent({
    actorUserId,
    branchId: employee.branchId,
    module: "payroll",
    action: "aguinaldo_payment.registered",
    entityType: "AguinaldoPayment",
    entityId: payment.id,
    metadataJson: { employeeId: input.employeeId, periodYear: input.periodYear, kind: input.kind, amount: input.amount, date: input.date },
  });
  return payment;
}

export async function deleteAguinaldoPayment(id: string, actorUserId?: string) {
  const payment = await prisma.aguinaldoPayment.findUnique({ where: { id }, include: { employee: { select: { branchId: true } } } });
  if (!payment) throw new Error("AGUINALDO_PAYMENT_NOT_FOUND");
  await prisma.aguinaldoPayment.delete({ where: { id } });
  await logAuditEvent({
    actorUserId,
    branchId: payment.employee.branchId,
    module: "payroll",
    action: "aguinaldo_payment.deleted",
    entityType: "AguinaldoPayment",
    entityId: id,
    metadataJson: { employeeId: payment.employeeId, periodYear: payment.periodYear, kind: payment.kind, amount: Number(payment.amount) },
  });
  return { deleted: true };
}

export async function listAguinaldoPayments(periodYear: number) {
  return prisma.aguinaldoPayment.findMany({ where: { periodYear }, orderBy: { date: "asc" } });
}
