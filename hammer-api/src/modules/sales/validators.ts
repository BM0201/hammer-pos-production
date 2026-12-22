import { PaymentMethod } from "@prisma/client";
import { z } from "zod";
import {
  nonNegativeMoneySchema,
  percentageSchema,
  positiveMoneySchema,
  quantitySchema,
} from "@/modules/shared/validators";
import { paymentTenderSchema, creditCustomerSchema } from "@/modules/payments/validators";

export const createSaleOrderSchema = z.object({
  branchId: z.string().cuid(),
  customerId: z.string().cuid().optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
});

export const addSaleOrderLineSchema = z.object({
  productId: z.string().cuid(),
  quantity: quantitySchema,
  unitPrice: positiveMoneySchema.optional(),
  discountAmount: nonNegativeMoneySchema.default(0),
  discountPercent: percentageSchema.optional(),
  overrideReason: z.string().max(500).optional(),
  brand: z.string().max(60).nullable().optional(),
});

export const updateSaleOrderLineSchema = z.object({
  quantity: quantitySchema.optional(),
  unitPrice: positiveMoneySchema.optional(),
  discountAmount: nonNegativeMoneySchema.optional(),
  discountPercent: percentageSchema.optional(),
  overrideReason: z.string().max(500).optional(),
});

const saleOrderTransportBaseSchema = z.object({
  requiresTransport: z.boolean().optional(),
  transportAmount: nonNegativeMoneySchema.optional(),
  /** Servicio de corte de madera (monto total por venta). */
  cuttingAmount: nonNegativeMoneySchema.optional(),
});

function requireTransportAmount(data: { requiresTransport?: boolean; transportAmount?: number }, ctx: z.RefinementCtx) {
  if (data.requiresTransport === true && (data.transportAmount === undefined || data.transportAmount <= 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["transportAmount"],
      message: "TRANSPORT_AMOUNT_REQUIRED",
    });
  }
}

export const saleOrderTransportSchema = saleOrderTransportBaseSchema.superRefine(requireTransportAmount);

export const saleOrderDirectSaleSchema = saleOrderTransportBaseSchema.extend({
  cashSessionId: z.string().cuid(),
  method: z.nativeEnum(PaymentMethod).optional(),
  referenceNumber: z.string().max(100).optional().nullable(),
  tenders: z.array(paymentTenderSchema).min(1).max(4).optional(),
  credit: creditCustomerSchema.optional().nullable(),
  pickupLater: z.boolean().optional(),
  /** Al crédito: el cliente se llevó este efectivo en vez de parte del producto; cashHandedLines dice de qué líneas y cuánto (eso no sale de inventario). */
  cashHandedAmount: z.coerce.number().positive().max(10_000_000).optional().nullable(),
  cashHandedLines: z.array(z.object({ lineId: z.string().min(1).max(64), quantity: z.coerce.number().positive() })).max(200).optional().nullable(),
  /** Factura con retención: % que retiene el cliente (0.5 a 10). */
  retentionPercent: z.coerce.number().min(0).max(10).optional().nullable(),
}).superRefine(requireTransportAmount);
