// Una sola gaveta por sucursal: quien tiene rol de caja ahí usa la caja abierta aunque la abrió otro.
import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma, RoleCode } from "@prisma/client";
import { userCanOperateCashSessionTx } from "@/modules/cash-session/service";

function fakeTx(opts: { roles: RoleCode[]; operator?: boolean; disabled?: RoleCode[]; active?: boolean }) {
  return {
    user: { findUnique: async () => ({ globalRole: null, isActive: opts.active ?? true }) },
    cashSessionOperator: { findFirst: async () => (opts.operator ? { id: "op" } : null) },
    userBranchRole: { findMany: async () => opts.roles.map((roleCode) => ({ roleCode })) },
    branchRoleConfig: { findMany: async () => (opts.disabled ?? []).map((role) => ({ role })) },
  } as unknown as Prisma.TransactionClient;
}
const input = { cashSessionId: "cs", userId: "u", branchId: "b" };

test("cajera que no abrió la caja la puede usar", async () => {
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["CASHIER", "SALES"] }), input), true);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["BRANCH_ADMIN"] }), input), true);
});

test("solo vendedora, rol de caja apagado o usuario inactivo: no", async () => {
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"] }), input), false);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["CASHIER"], disabled: ["CASHIER"] }), input), false);
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["CASHIER"], active: false }), input), false);
});

test("operador asignado a mano sigue valiendo", async () => {
  assert.equal(await userCanOperateCashSessionTx(fakeTx({ roles: ["SALES"], operator: true }), input), true);
});
