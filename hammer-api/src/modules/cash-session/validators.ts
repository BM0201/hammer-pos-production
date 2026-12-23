import { z } from "zod";
import { nonNegativeMoneySchema } from "@/modules/shared/validators";

export const openCashSessionSchema = z.object({
  branchId: z.string().cuid(),
  physicalCashBoxId: z.string().cuid(),
  openingAmount: nonNegativeMoneySchema,
  notes: z.string().max(500).optional().nullable(),
});

export const getActiveCashSessionSchema = z.object({
  branchId: z.string().cuid(),
  physicalCashBoxId: z.string().cuid().optional().nullable(),
});

export const requestCloseCashSessionSchema = z.object({
  cashSessionId: z.string().cuid(),
  notes: z.string().max(500).optional().nullable(),
});

export const closeCashSessionSchema = z.object({
  cashSessionId: z.string().cuid(),
  closingAmount: nonNegativeMoneySchema,
  /** Dólares contados: aparte, no suman a closingAmount (córdobas). */
  countedUsdAmount: nonNegativeMoneySchema.optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
  /** Sencillo contado: se queda en la gaveta y con eso se abre mañana; el resto queda guardado en la sucursal. */
  cashFundAmount: nonNegativeMoneySchema.optional().nullable(),
  cashFundNote: z.string().trim().max(500).optional().nullable(),
});

export const reviewAutoClosedCashSessionSchema = z.object({
  cashSessionId: z.string().cuid(),
  countedCashAmount: nonNegativeMoneySchema.optional(),
  /** Dólares contados: obligatorio cuando la caja tenía dólares al cerrarse sola. */
  countedUsdAmount: nonNegativeMoneySchema.optional().nullable(),
  note: z.string().trim().max(1000).optional().nullable(),
  /** Sencillo contado en la revisión: con esto se abre mañana, igual que en un cierre a mano. */
  cashFundAmount: nonNegativeMoneySchema.optional().nullable(),
  cashFundNote: z.string().trim().max(500).optional().nullable(),
}).superRefine((value, ctx) => {
  if (value.countedCashAmount === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["countedCashAmount"],
      message: "El monto contado es obligatorio.",
    });
  }
  if (!value.note || value.note.trim().length < 5) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["note"],
      message: "La nota de revision es obligatoria.",
    });
  }
});
