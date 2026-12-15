import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { allocateTenderReversal, reverseSaleTenderEntriesTx } from "@/modules/treasury/service";

/**
 * Auditoría 2026-12-10 #3: anular o devolver una venta por TRANSFER/CARD
 * dejaba la entrada IN en el libro mayor y el saldo del banco crecía con
 * cada anulación. Aquí se prueba la contraparte OUT con un tx en memoria
 * (mismo patrón que sale-tender-entries.test.ts).
 */

type Entry = { id: string; accountId: string; direction: "IN" | "OUT"; entryType: string; amount: number; paymentTenderId?: string | null; reference?: string | null; occurredAt: Date };

function createFakeTx(seed: { tendersByPayment: Record<string, string[]>; entries: Entry[] }) {
  const entries = [...seed.entries];
  let seq = 0;
  const tx = {
    paymentTender: {
      findMany: async ({ where }: { where: { paymentId: { in: string[] } } }) =>
        where.paymentId.in.flatMap((p) => (seed.tendersByPayment[p] ?? []).map((id) => ({ id }))),
    },
    treasuryAccount: { findUniqueOrThrow: async () => ({ currencyCode: "NIO" }) },
    treasuryEntry: {
      findMany: async ({ where }: { where: { paymentTenderId: { in: string[] }; entryType: { in: string[] } } }) =>
        entries.filter((e) => e.direction === "IN" && e.paymentTenderId && where.paymentTenderId.in.includes(e.paymentTenderId) && where.entryType.in.includes(e.entryType)),
      aggregate: async ({ where }: { where: { reference: string } }) => ({
        _sum: { amount: entries.filter((e) => e.direction === "OUT" && e.reference === where.reference).reduce((s, e) => s + e.amount, 0) || null },
      }),
      create: async ({ data }: { data: Entry }) => {
        seq += 1;
        const row = { ...data, id: `out-${seq}` };
        entries.push(row);
        return row;
      },
    },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, entries };
}

const AT = new Date("2026-12-10T15:00:00Z");
const IN_TRANSFER: Entry = { id: "in-1", accountId: "bac", direction: "IN", entryType: "SALE_TRANSFER", amount: 5000, paymentTenderId: "t-1", occurredAt: AT };
const IN_CARD: Entry = { id: "in-2", accountId: "settlement", direction: "IN", entryType: "SALE_CARD", amount: 1200, paymentTenderId: "t-2", occurredAt: AT };

test("allocateTenderReversal: sin monto revierte todo; con monto corta en orden", () => {
  const entries = [{ accountId: "bac", amount: 5000 }, { accountId: "settlement", amount: 1200 }];
  assert.deepEqual(allocateTenderReversal(entries), entries);
  assert.deepEqual(allocateTenderReversal(entries, 5300), [{ accountId: "bac", amount: 5000 }, { accountId: "settlement", amount: 300 }]);
  assert.deepEqual(allocateTenderReversal(entries, 0), []);
});

test("anulación: cada IN de TRANSFER/CARD de la orden tiene su OUT en la misma cuenta", async () => {
  const { tx, entries } = createFakeTx({ tendersByPayment: { "pay-1": ["t-1", "t-2"] }, entries: [IN_TRANSFER, IN_CARD] });
  await reverseSaleTenderEntriesTx(tx, { paymentIds: ["pay-1"], orderNumber: "SO-1", occurredAt: AT, createdByUserId: "u", notes: "Anulación orden SO-1" });
  const outs = entries.filter((e) => e.direction === "OUT");
  assert.deepEqual(outs.map((o) => [o.accountId, o.amount, o.entryType, o.reference]), [["bac", 5000, "RECONCILIATION", "SO-1"], ["settlement", 1200, "RECONCILIATION", "SO-1"]]);
});

test("devolución parcial por TRANSFER saca solo ese monto de la cuenta de la transferencia; una anulación posterior revierte el resto", async () => {
  const { tx, entries } = createFakeTx({ tendersByPayment: { "pay-1": ["t-1", "t-2"] }, entries: [IN_TRANSFER, IN_CARD] });
  await reverseSaleTenderEntriesTx(tx, { paymentIds: ["pay-1"], orderNumber: "SO-1", amount: 800, method: "TRANSFER", occurredAt: AT, createdByUserId: "u", notes: "Devolución DEV-1" });
  assert.deepEqual(entries.filter((e) => e.direction === "OUT").map((o) => [o.accountId, o.amount]), [["bac", 800]]);

  await reverseSaleTenderEntriesTx(tx, { paymentIds: ["pay-1"], orderNumber: "SO-1", occurredAt: AT, createdByUserId: "u", notes: "Anulación orden SO-1" });
  const totalOut = entries.filter((e) => e.direction === "OUT").reduce((s, e) => s + e.amount, 0);
  assert.equal(totalOut, 6200, "IN total 6200 = OUT total; nunca más de lo que entró");
});

test("venta en efectivo: no hay entradas IN, no escribe nada y no lanza", async () => {
  const { tx, entries } = createFakeTx({ tendersByPayment: { "pay-1": ["t-cash"] }, entries: [] });
  await reverseSaleTenderEntriesTx(tx, { paymentIds: ["pay-1"], orderNumber: "SO-2", occurredAt: AT, createdByUserId: "u", notes: "Anulación orden SO-2" });
  assert.equal(entries.length, 0);
});
