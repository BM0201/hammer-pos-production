import { Prisma } from "@prisma/client";

const INBOUND_TYPES = new Set([
  "PURCHASE_IN",
  "RETURN_IN",
  "ADJUSTMENT_IN",
  "TRANSFER_IN",
  "TIMBER_INTAKE_IN",
  "PRODUCTION_OUTPUT",
  "PRODUCTION_REVERSAL_IN",
  // prompt-codigos-y-duplicados.md Fase 3 — unificar productos duplicados: el
  // stock entra al producto que sobrevive con este tipo.
  "PRODUCT_MERGE_IN",
] as const);

export function isInboundMovement(movementType: string): boolean {
  return INBOUND_TYPES.has(movementType as never);
}

/**
 * Anulación o devolución de una venta cuando el WAC es 0 ("no se sabe"): la
 * entrada se anota a su costo (para que Finanzas cuadre con la venta) pero no
 * mueve el WAC; promediarla contra existencia a 0 dejaría un costo falso.
 */
export function isSaleReversalOnZeroWac(referenceType: string, currentWac: Prisma.Decimal): boolean {
  return currentWac.eq(0) && (referenceType === "SALE_CANCELLATION" || referenceType === "SALE_RETURN");
}

/* ────────────────────────────────────────────────────────────────
 * WAC-specific validation errors
 * ──────────────────────────────────────────────────────────────── */
export class WacValidationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WacValidationError";
  }
}

/* ────────────────────────────────────────────────────────────────
 * Validate movement inputs before WAC calculation
 * ──────────────────────────────────────────────────────────────── */
function validateMovementInputs(input: {
  movementQty: Prisma.Decimal;
  movementUnitCost: Prisma.Decimal;
  inbound: boolean;
}) {
  const zero = new Prisma.Decimal(0);

  // Quantity must always be strictly positive
  if (input.movementQty.lte(zero)) {
    throw new WacValidationError(
      "INVALID_MOVEMENT_QUANTITY",
      "Movement quantity must be greater than zero.",
    );
  }

  // Unit cost must never be negative
  if (input.movementUnitCost.lt(zero)) {
    throw new WacValidationError(
      "NEGATIVE_UNIT_COST",
      "Unit cost cannot be negative.",
    );
  }

  // Inbound movements MUST have a positive unit cost (zero cost skews WAC)
  if (input.inbound && input.movementUnitCost.eq(zero)) {
    throw new WacValidationError(
      "ZERO_COST_INBOUND",
      "Inbound movements must have a positive unit cost to preserve WAC integrity.",
    );
  }
}

/* ────────────────────────────────────────────────────────────────
 * Guard: detect the "paquete cost entered as unit cost" mistake
 * ────────────────────────────────────────────────────────────────
 * Root cause of the "Finanzas todo en negativo" incident: staff typed
 * the cost of a WHOLE PACKAGE (e.g. a "HIERRO" = 14 varillas, a metro/
 * lata of arena/piedrín) into the per-unit cost field of an inbound
 * movement. That inflated the WAC ~conversionFactor× and ballooned COGS
 * on every subsequent sale, turning gross profit red.
 *
 * This guard fires ONLY on inbound movements for packaged products that
 * already have a real reference WAC. It flags a unit cost that looks like
 * it was multiplied by (roughly) the package factor. It is intentionally
 * conservative (RATIO 0.6, MIN_FACTOR 4) so normal price increases and
 * spikes pass; only clearly package-sized costs are blocked.
 *
 * Limitation: it cannot catch the FIRST entry of a brand-new product
 * (no reference WAC yet). It covers the common re-entry case seen in the
 * production data. A legitimate large jump can be forced through by
 * passing allowHighUnitCost = true.
 */
export function detectPackageCostAsUnitCost(input: {
  inbound: boolean;
  baseMovementUnitCost: Prisma.Decimal;
  existingWac: Prisma.Decimal;
  packageFactor: Prisma.Decimal;
  allowHighUnitCost?: boolean;
}): void {
  if (input.allowHighUnitCost) return;
  if (!input.inbound) return;

  const FLOOR = new Prisma.Decimal(2); // ignora WAC placeholder ~C$1-2
  const MIN_FACTOR = new Prisma.Decimal(4); // metales/agregados; ignora presentaciones sueltas
  const RATIO = new Prisma.Decimal("0.6"); // margen para alzas normales de precio

  if (input.packageFactor.lt(MIN_FACTOR)) return;
  if (input.existingWac.lte(FLOOR)) return;

  const threshold = input.existingWac.mul(input.packageFactor).mul(RATIO);
  if (input.baseMovementUnitCost.gte(threshold)) {
    const factorStr = input.packageFactor.toFixed(0);
    throw new WacValidationError(
      "SUSPECTED_PACKAGE_COST_AS_UNIT_COST",
      `El costo por unidad ingresado (C$${input.baseMovementUnitCost.toFixed(2)}) parece ser el costo del ` +
        `PAQUETE completo, no el de una sola unidad. El costo de referencia por unidad es ~C$${input.existingWac.toFixed(2)} ` +
        `y este producto trae ${factorStr} unidades por paquete. Divida el costo del paquete entre ${factorStr} e ingrese ` +
        `el costo por unidad. Si de verdad es el costo correcto, reintente autorizando costo alto (allowHighUnitCost).`,
    );
  }
}

/**
 * "que el WAC deje de moverse sin que nadie lo decida... un tope al salto
 * del WAC" — protección independiente de CUÁL camino causó el salto
 * (compra, ajuste, saldo inicial): si el WAC resultante de un solo
 * movimiento se dispara muy por encima del WAC actual, es casi siempre el
 * mismo error de siempre (costo de paquete tecleado como costo de unidad,
 * o unidad de medida equivocada) — no una subida de precio real, por
 * fuerte que sea. +50% es deliberadamente holgado: deja pasar alzas
 * reales, incluidas fuertes, y atrapa solo lo que no se explica de otra
 * forma. Si en la práctica resulta muy estrecho, se sube el umbral — pero
 * que sea una decisión explícita, no la ausencia de un límite.
 *
 * Sin inventario previo (currentQty=0) o con un WAC de relleno
 * (currentWac<=2, el mismo FLOOR que detectPackageCostAsUnitCost) no hay
 * contra qué comparar un salto — ese hueco es el que cubre el guard de
 * primera entrada más abajo (detectSuspectedPackageCostOnFirstEntry),
 * usando el precio de venta como referencia en su lugar.
 */
export function detectExcessiveWacJump(input: {
  currentWac: Prisma.Decimal;
  newWac: Prisma.Decimal;
  currentQty: Prisma.Decimal;
  allowLargeWacJump?: boolean;
}): void {
  if (input.allowLargeWacJump) return;

  const FLOOR = new Prisma.Decimal(2);
  if (input.currentQty.lte(0) || input.currentWac.lte(FLOOR)) return;

  const JUMP_RATIO = new Prisma.Decimal("1.5"); // +50%
  const threshold = input.currentWac.mul(JUMP_RATIO);
  if (input.newWac.gt(threshold)) {
    const deltaPercent = input.newWac.sub(input.currentWac).div(input.currentWac).mul(100);
    throw new WacValidationError(
      "EXCESSIVE_WAC_JUMP",
      `El costo promedio de este producto pasaría de C$${input.currentWac.toFixed(2)} a C$${input.newWac.toFixed(2)} ` +
        `(+${deltaPercent.toFixed(1)}%) en un solo movimiento. Revise si el costo ingresado es por unidad o por el ` +
        `paquete completo. Si el aumento es correcto, reintente autorizando el salto (allowLargeWacJump).`,
    );
  }
}

/**
 * Parte D — extiende la sospecha de "costo de paquete como costo de
 * unidad" a la PRIMERA entrada de un producto, el hueco que
 * detectPackageCostAsUnitCost declara explícitamente que no puede cubrir
 * (sin WAC de referencia, no hay contra qué comparar). Un saldo inicial
 * ES, por definición, la primera entrada — y es justo ahí donde el error
 * más caro pasa desapercibido: nadie lo compara contra nada porque el
 * sistema tampoco tiene con qué compararlo.
 *
 * Referencia alternativa: el precio de venta del canónico. Nadie compra
 * por unidad más caro de lo que vende por unidad — no es una regla
 * perfecta (hay productos que se venden bajo costo a propósito) pero
 * convierte un error silencioso en una pregunta. Mismo código que el
 * guard hermano (SUSPECTED_PACKAGE_COST_AS_UNIT_COST) y mismo escape
 * (allowHighUnitCost) — es la misma sospecha, solo con otra referencia.
 */
/**
 * Precio de venta POR UNIDAD BASE contra el que se compara la primera
 * entrada. Antes era siempre el standardSalePrice GLOBAL del canónico —
 * viejo o un relleno de C$1 (LATA) bloqueaba costos correctos. Ahora: el
 * precio nuevo que trae la misma entrada (por unidad del producto
 * cargado ÷ su factor) gana; si no, el de ESA sucursal del canónico
 * (branchPrice ?? standardSalePrice, la misma regla que effectivePrice).
 */
export function referenceSalePricePerBaseUnit(input: {
  newSalePrice?: number | null;
  productFactor: Prisma.Decimal | number;
  canonicalBranchPrice: Prisma.Decimal | null;
  canonicalStandardSalePrice: Prisma.Decimal | null;
}): Prisma.Decimal | null {
  const factor = new Prisma.Decimal(input.productFactor);
  if (input.newSalePrice != null && input.newSalePrice > 0 && factor.gt(0)) return new Prisma.Decimal(input.newSalePrice).div(factor);
  return input.canonicalBranchPrice ?? input.canonicalStandardSalePrice;
}

/** Precio <= C$2 = relleno, no un precio real (mismo FLOOR que los otros dos guards). */
const PLACEHOLDER_PRICE_FLOOR = new Prisma.Decimal(2);

/** La regla en sí, sin lanzar — la vista previa la usa para avisar ANTES de guardar, el guardado para bloquear. */
export function isSuspectedPackageCostOnFirstEntry(input: {
  baseMovementUnitCost: Prisma.Decimal;
  referenceSalePrice: Prisma.Decimal | null;
  packageFactor: Prisma.Decimal;
}): boolean {
  if (input.packageFactor.lt(4)) return false;
  if (input.referenceSalePrice === null || input.referenceSalePrice.lte(PLACEHOLDER_PRICE_FLOOR)) return false;
  return input.baseMovementUnitCost.gt(input.referenceSalePrice);
}

export function detectSuspectedPackageCostOnFirstEntry(input: {
  inbound: boolean;
  hasExistingWacReference: boolean;
  baseMovementUnitCost: Prisma.Decimal;
  referenceSalePrice: Prisma.Decimal | null;
  packageFactor: Prisma.Decimal;
  allowHighUnitCost?: boolean;
}): void {
  if (input.allowHighUnitCost) return;
  if (!input.inbound) return;
  if (input.hasExistingWacReference) return; // ese caso ya lo cubre detectPackageCostAsUnitCost
  if (!isSuspectedPackageCostOnFirstEntry(input)) return;

  throw new WacValidationError(
    "SUSPECTED_PACKAGE_COST_AS_UNIT_COST",
    `El costo por unidad ingresado (C$${input.baseMovementUnitCost.toFixed(2)}) es MAYOR que el precio de venta ` +
      `por unidad de este producto (C$${input.referenceSalePrice!.toFixed(2)}). Nadie compra por unidad más ` +
      `caro de lo que vende — esto suele significar que se tecleó el costo del PAQUETE completo (este producto ` +
      `trae ${input.packageFactor.toFixed(0)} unidades por paquete). Si de verdad es el costo correcto (venta bajo ` +
      `costo intencional), reintente autorizando costo alto (allowHighUnitCost).`,
  );
}

/**
 * "asegura el motor de mejor manera" (catalog/service.ts → updateProduct)
 * — el mismo guard de arriba, aplicado a la edición directa del costo del
 * CANÓNICO (Precios y costos), no solo a movimientos de inventario. Pura
 * — separada para poder probarla sin base de datos: decide con qué factor
 * comparar (el mayor entre los miembros DERIVADOS activos del grupo) y si
 * siquiera vale la pena chequear (MIN_FACTOR=4, igual que arriba — una
 * presentación suelta de factor 2-3 no tiene con qué confundirse).
 */
export function maxPackageFactorForSanityCheck(siblingFactors: Prisma.Decimal[]): Prisma.Decimal | null {
  const max = siblingFactors.reduce(
    (best, factor) => (factor.gt(best) ? factor : best),
    new Prisma.Decimal(1),
  );
  return max.gte(4) ? max : null;
}

/* ────────────────────────────────────────────────────────────────
 * Core WAC recalculation with validations
 * ──────────────────────────────────────────────────────────────── */
export function recalculateWeightedAverage(input: {
  currentQty: Prisma.Decimal;
  currentWac: Prisma.Decimal;
  movementQty: Prisma.Decimal;
  movementUnitCost: Prisma.Decimal;
  inbound: boolean;
}) {
  const zero = new Prisma.Decimal(0);
  const currentQty = input.currentQty;
  const currentWac = input.currentWac;

  // Pre-calculation validations
  validateMovementInputs({
    movementQty: input.movementQty,
    movementUnitCost: input.movementUnitCost,
    inbound: input.inbound,
  });

  // Validate current state consistency
  if (currentQty.lt(zero)) {
    throw new WacValidationError(
      "NEGATIVE_CURRENT_QUANTITY",
      "Current quantity on hand is negative — data inconsistency detected.",
    );
  }
  if (currentWac.lt(zero)) {
    throw new WacValidationError(
      "NEGATIVE_CURRENT_WAC",
      "Current WAC is negative — data inconsistency detected.",
    );
  }

  if (input.inbound) {
    const newQty = currentQty.plus(input.movementQty);
    if (newQty.lte(zero)) {
      throw new WacValidationError(
        "INVALID_INBOUND_QUANTITY",
        "Resulting quantity after inbound movement is not positive.",
      );
    }

    const incomingCost = input.movementQty.mul(input.movementUnitCost);
    const existingCost = currentQty.mul(currentWac);
    const newWac = existingCost.plus(incomingCost).div(newQty);

    // Post-calculation WAC sanity check
    if (newWac.lt(zero)) {
      throw new WacValidationError(
        "NEGATIVE_RESULTING_WAC",
        "Calculated WAC is negative — this should never happen with valid inputs.",
      );
    }

    const inventoryValue = newQty.mul(newWac);
    return { newQty, newWac, inventoryValue };
  }

  // Outbound: ensure sufficient stock
  if (currentQty.lt(input.movementQty)) {
    throw new Error("INSUFFICIENT_STOCK");
  }

  const newQty = currentQty.minus(input.movementQty);
  const newWac = currentWac; // WAC is preserved on outbound
  const inventoryValue = newQty.mul(newWac);

  // Post-calculation sanity: inventory value must not be negative
  if (inventoryValue.lt(zero)) {
    throw new WacValidationError(
      "NEGATIVE_INVENTORY_VALUE",
      "Resulting inventory value is negative — data inconsistency.",
    );
  }

  return { newQty, newWac, inventoryValue };
}
