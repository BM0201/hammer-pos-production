import { prisma } from "@/lib/prisma";
import type { SessionPayload } from "@/types/auth";
import { approvalService } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { canInBranch, CAPABILITIES } from "@/modules/rbac/policies";
import { createEmployeeLoan, type LoanInstallmentFrequency } from "./employee-loans-service";
import { applyNewLoanToPayroll } from "./payroll-service";

/**
 * Solicitud de préstamo desde la sucursal: el supervisor la pide, queda en la
 * cola de aprobaciones (ApprovalRequest, referenceType EMPLOYEE_LOAN) y solo
 * Master la aprueba o rechaza. Aprobar crea el préstamo real
 * (createEmployeeLoan); hasta entonces no toca la planilla.
 */
export const EMPLOYEE_LOAN_REFERENCE = "EMPLOYEE_LOAN";

export type EmployeeLoanRequestPayload = {
  employeeId: string;
  employeeName: string;
  amount: number;
  installmentAmount: number | null;
  installmentFrequency: LoanInstallmentFrequency;
  activeLoanBalance: number;
};

export type RequestEmployeeLoanInput = {
  employeeId: string;
  amount: number;
  installmentAmount?: number | null;
  installmentFrequency?: LoanInstallmentFrequency;
  reason: string;
};

async function activeLoanBalance(employeeId: string) {
  const agg = await prisma.employeeLoan.aggregate({
    where: { employeeId, status: "ACTIVE" },
    _sum: { outstandingBalance: true },
  });
  return Number(agg._sum.outstandingBalance ?? 0);
}

export async function requestEmployeeLoan(input: RequestEmployeeLoanInput, session: SessionPayload) {
  if (!Number.isFinite(input.amount) || input.amount <= 0) throw new Error("INVALID_INPUT: El monto debe ser mayor a 0");
  if (input.installmentAmount != null && (!Number.isFinite(input.installmentAmount) || input.installmentAmount <= 0)) {
    throw new Error("INVALID_INPUT: La cuota debe ser mayor a 0");
  }
  if (input.installmentAmount != null && input.installmentAmount > input.amount) {
    throw new Error("INVALID_INPUT: La cuota no puede ser mayor que el préstamo");
  }
  const reason = input.reason.trim();
  if (reason.length < 3) throw new Error("INVALID_INPUT: Escribe para qué es el préstamo");

  const employee = await prisma.employee.findUnique({
    where: { id: input.employeeId },
    select: { id: true, fullName: true, branchId: true, isActive: true },
  });
  if (!employee || !employee.isActive) throw new Error("EMPLOYEE_NOT_FOUND");
  if (!canInBranch(session, employee.branchId, CAPABILITIES.EMPLOYEE_LOAN_REQUEST)) throw new Error("FORBIDDEN_BRANCH");

  const payload: EmployeeLoanRequestPayload = {
    employeeId: employee.id,
    employeeName: employee.fullName,
    amount: input.amount,
    installmentAmount: input.installmentFrequency === "ADVANCE" ? null : (input.installmentAmount ?? null),
    installmentFrequency: input.installmentFrequency === "BIWEEKLY" || input.installmentFrequency === "ADVANCE" ? input.installmentFrequency : "MONTHLY",
    activeLoanBalance: await activeLoanBalance(employee.id),
  };

  // createRequest ya evita duplicados: una sola solicitud abierta por empleado.
  return approvalService.createRequest({
    type: APPROVAL_REQUEST_TYPES.OPERATION_OVERRIDE,
    branchId: employee.branchId,
    referenceType: EMPLOYEE_LOAN_REFERENCE,
    referenceId: employee.id,
    reason,
    payloadJson: payload,
    requestedByUserId: session.userId,
  });
}

/** Empleados activos de la sucursal (sin salarios) + sus solicitudes recientes, para el panel de la sucursal. */
export async function getLoanRequestContext(branchId: string) {
  const [employees, requests] = await Promise.all([
    prisma.employee.findMany({
      where: { branchId, isActive: true },
      select: { id: true, fullName: true, position: true },
      orderBy: { fullName: "asc" },
    }),
    prisma.approvalRequest.findMany({
      where: { branchId, referenceType: EMPLOYEE_LOAN_REFERENCE },
      select: { id: true, status: true, reason: true, payloadJson: true, createdAt: true, resolvedAt: true, resolutionNotes: true },
      orderBy: { createdAt: "desc" },
      take: 15,
    }),
  ]);
  return { employees, requests };
}

/** Aprobada por Master: crea el préstamo con lo pedido. */
export async function executeApprovedEmployeeLoan(input: { payloadJson: unknown; requestId: string; reason: string; actorUserId: string }) {
  const payload = input.payloadJson as EmployeeLoanRequestPayload | null;
  if (!payload?.employeeId || !(payload.amount > 0)) throw new Error("EMPLOYEE_LOAN_PAYLOAD_MISSING");
  const employee = await prisma.employee.findUnique({ where: { id: payload.employeeId }, select: { branchId: true } });
  if (!employee) throw new Error("EMPLOYEE_NOT_FOUND");
  const loan = await createEmployeeLoan(
    {
      employeeId: payload.employeeId,
      branchId: employee.branchId,
      principalAmount: payload.amount,
      installmentAmount: payload.installmentAmount,
      installmentFrequency: payload.installmentFrequency,
      notes: `Solicitud aprobada: ${input.reason}`,
    },
    input.actorUserId,
  );
  await applyNewLoanToPayroll(loan.id, input.actorUserId);
  return loan;
}
