import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionPayload } from "@/types/auth";
import { can, CAPABILITIES } from "@/modules/rbac/policies";
import { requestEmployeeLoan } from "./employee-loan-requests-service";

test("préstamos: el supervisor de sucursal puede pedir; cajero y vendedor no", () => {
  assert.equal(can("BRANCH_ADMIN", CAPABILITIES.EMPLOYEE_LOAN_REQUEST), true);
  assert.equal(can("MASTER", CAPABILITIES.EMPLOYEE_LOAN_REQUEST), true);
  assert.equal(can("CASHIER", CAPABILITIES.EMPLOYEE_LOAN_REQUEST), false);
  assert.equal(can("SALES", CAPABILITIES.EMPLOYEE_LOAN_REQUEST), false);
});

test("requestEmployeeLoan rechaza monto, cuota y motivo inválidos antes de tocar la base", async () => {
  const session = { userId: "u1", globalRoles: [], branchMemberships: [] } as unknown as SessionPayload;
  const base = { employeeId: "e1", amount: 1000, reason: "Emergencia" };
  await assert.rejects(requestEmployeeLoan({ ...base, amount: 0 }, session), /monto/);
  await assert.rejects(requestEmployeeLoan({ ...base, installmentAmount: 2000 }, session), /cuota no puede ser mayor/);
  await assert.rejects(requestEmployeeLoan({ ...base, reason: " a " }, session), /para qué/);
});
