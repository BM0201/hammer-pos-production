/** Toda la venta con tarjeta: misma cuenta que card-price.test.ts del API (cada producto +6%, transporte y corte igual). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cardCharge, cardInvoice } from "@/components/payments/payment-composer";

describe("cardInvoice", () => {
  const lines = [
    { quantity: 1, unitPrice: "440.00", discountAmount: "0" },
    { quantity: 3, unitPrice: "12.75", discountAmount: "0" },
  ];
  it("sube cada producto 6% y suma transporte y corte sin subirlos: 466.40 + 3×13.52 + 65", () => {
    assert.equal(cardInvoice(lines, 65), 571.96);
  });
  it("no es lo mismo que el 6% sobre el total (por el redondeo por producto y los extras)", () => {
    assert.notEqual(cardInvoice(lines, 65), cardCharge(543.25));
  });
});
