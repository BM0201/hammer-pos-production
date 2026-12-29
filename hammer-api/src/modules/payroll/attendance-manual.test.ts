// Master cambia a mano la asistencia de un día ya confirmado: la falta y la marca del pase van juntas.
import { test } from "node:test";
import assert from "node:assert/strict";

type Mark = { rollCallId: string; employeeId: string; status: string; notes: string | null; arrivalAt: Date | null };
const day = new Date("2026-12-29T00:00:00Z");
const arrival = new Date("2026-12-29T13:23:00Z");
const state = {
  rollCalls: [{ id: "rc", branchId: "b", date: day, presentCount: 1, absentCount: 0 }],
  marks: [{ rollCallId: "rc", employeeId: "e", status: "PRESENT", notes: null, arrivalAt: arrival }] as Mark[],
  absences: [] as Array<{ employeeId: string; date: Date; kind: string }>,
};
const sameDay = (a: Date, b: Date) => a.getTime() === b.getTime();

// Fake mínimo del prisma global: el servicio no usa transacción.
(globalThis as unknown as { prisma: unknown }).prisma = {
  employee: { findUnique: async () => ({ id: "e", branchId: "b", fullName: "Prueba" }) },
  user: { findUnique: async () => null },
  branch: { findUnique: async () => null },
  auditLog: { create: async () => ({}) },
  attendanceRollCall: {
    findUnique: async ({ where }: { where: { branchId_date: { branchId: string; date: Date } } }) =>
      state.rollCalls.find((r) => r.branchId === where.branchId_date.branchId && sameDay(r.date, where.branchId_date.date)) ?? null,
    update: async ({ data }: { data: { presentCount: number; absentCount: number } }) => Object.assign(state.rollCalls[0], data),
  },
  attendanceMark: {
    upsert: async ({ update }: { update: Partial<Mark> }) => Object.assign(state.marks[0], update),
    findMany: async () => state.marks,
  },
  employeeAbsence: {
    deleteMany: async () => { state.absences = []; return { count: 1 }; },
    upsert: async ({ create, update }: { create: { employeeId: string; date: Date; kind: string }; update: { kind: string } }) => {
      if (state.absences[0]) Object.assign(state.absences[0], update);
      else state.absences.push({ employeeId: create.employeeId, date: create.date, kind: create.kind });
      return state.absences[0];
    },
  },
};

test("día confirmado: tarde → falta → presente, sin perder la hora de llegada", async () => {
  const { registerAbsence } = await import("./employee-absences-service");

  await registerAbsence({ employeeId: "e", date: "2026-12-29", kind: "PRESENT_LATE", notes: "20 min" });
  assert.equal(state.marks[0].status, "PRESENT_LATE");
  assert.equal(state.marks[0].arrivalAt, arrival);
  assert.equal(state.absences.length, 0);

  await registerAbsence({ employeeId: "e", date: "2026-12-29", kind: "UNJUSTIFIED" });
  assert.equal(state.marks[0].status, "UNJUSTIFIED");
  assert.equal(state.marks[0].arrivalAt, null);
  assert.equal(state.absences[0].kind, "UNJUSTIFIED");
  assert.deepEqual([state.rollCalls[0].presentCount, state.rollCalls[0].absentCount], [0, 1]);

  await registerAbsence({ employeeId: "e", date: "2026-12-29", kind: "PRESENT" });
  assert.equal(state.marks[0].status, "PRESENT");
  assert.equal(state.absences.length, 0);
  assert.deepEqual([state.rollCalls[0].presentCount, state.rollCalls[0].absentCount], [1, 0]);
});

test("día sin pase de lista: la falta se guarda, la tardanza no tiene dónde", async () => {
  const { registerAbsence } = await import("./employee-absences-service");
  await registerAbsence({ employeeId: "e", date: "2026-12-27", kind: "JUSTIFIED" });
  assert.equal(state.absences[0].kind, "JUSTIFIED");
  assert.equal(state.marks[0].status, "PRESENT"); // la marca del 29 no se toca
  await assert.rejects(registerAbsence({ employeeId: "e", date: "2026-12-27", kind: "PRESENT_LATE" }), /no se pasó lista/);
});
