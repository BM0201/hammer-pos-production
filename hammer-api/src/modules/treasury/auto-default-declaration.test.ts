import test from "node:test";
import assert from "node:assert/strict";
import { createAutoDefaultedDeclarationTx } from "@/modules/treasury/service";

/** Caja cerrada sola: al revisarla, el sencillo contado debe quedar como el de un cierre a mano. */
function buildFakeTx(configuredFund: number) {
  const created: Record<string, unknown>[] = [];
  const tx = {
    cashDestinationDeclaration: {
      findUnique: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: "decl-1", ...data };
        created.push(row);
        return row;
      },
    },
    branch: { findUniqueOrThrow: async () => ({ cashFundAmount: configuredFund }) },
    treasuryAccount: { findFirst: async () => null },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
  return { tx, created };
}

const base = { cashSessionId: "s1", branchId: "b1", countedCashAmount: 11300, actorUserId: "u1" };

test("con sencillo contado: ese sencillo abre mañana y la declaración cuenta como hecha a mano", async () => {
  const { tx, created } = buildFakeTx(400);
  await createAutoDefaultedDeclarationTx(tx, { ...base, cashFundAmount: 150, notes: "3 × C$50" });
  assert.equal(created[0].retainCashFundPortion, 150);
  assert.equal(created[0].retainAwaitingDepositPortion, 11150);
  assert.equal(created[0].isAutoDefaulted, false);
  assert.equal(created[0].notes, "3 × C$50");
});

test("sin sencillo contado: usa el fondo configurado y queda marcada como automática", async () => {
  const { tx, created } = buildFakeTx(400);
  await createAutoDefaultedDeclarationTx(tx, base);
  assert.equal(created[0].retainCashFundPortion, 400);
  assert.equal(created[0].retainAwaitingDepositPortion, 10900);
  assert.equal(created[0].isAutoDefaulted, true);
});
