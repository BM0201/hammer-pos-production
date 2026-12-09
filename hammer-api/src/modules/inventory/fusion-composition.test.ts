import assert from "node:assert/strict";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { consumeSharedStockForSaleTx, createInventoryMovementTx } from "@/modules/inventory/service";
import { createFusionFakeTx, type FusionWorldConfig } from "@/modules/inventory/fusion-test-support";

/**
 * Fusión de Inventario v2, Fase 1.1 — la primitiva única de composición
 * (createInventoryMovementTx con composition: BASE_AUTO) reemplaza la lógica
 * que antes vivía duplicada en consumeSharedStockForSaleTx.
 *
 * Escenario: "Clavo acero 2\"" — 1 caja = 25 libras (factor elegido para el
 * caso de prueba; el proyecto real usa factores por preset).
 */
const BASE_CONFIG: FusionWorldConfig = {
  branchId: "branch-mga",
  stockGroupId: "group-clavos",
  tracksPackages: true,
  packageUnit: "CAJA",
  baseUnit: "LIBRA",
  conversionFactorToBase: 25,
  minimumClosedPackageReserve: 1,
  autoOpenForUnitSale: true,
  canonicalProductId: "prod-clavo-suelto",
  packageProductId: "prod-clavo-caja",
  packageConversionFactor: 25,
  initialCanonicalBalance: { quantityOnHand: 0, closedPackageQuantity: 0, looseUnitQuantity: 0, weightedAverageCost: 10 },
};

/** createFusionFakeTx + lo que lee la cadena de costo: costo general del canónico y precio C$8 por unidad base. */
function fakeTxWithGlobalCost(config: FusionWorldConfig, globalCost: number | null = 10) {
  const fake = createFusionFakeTx(config);
  const db = fake.tx as any;
  const product = (id: string) => ({ id, standardSalePrice: new Prisma.Decimal(8), globalCost: globalCost === null || id !== config.canonicalProductId ? null : new Prisma.Decimal(globalCost), averageCost: null, lastPurchaseCost: null });
  db.product = { findUnique: async (args: any) => product(args.where.id), findMany: async (args: any) => args.where.id.in.map(product) };
  db.branchProductSetting.findMany = async () => [];
  db.inventoryBalance.findMany = async () => [fake.getBalance()];
  db.productStockGroupMember.findMany = async (args: any) =>
    Promise.all((args.where.productId?.in ?? []).map((productId: string) => db.productStockGroupMember.findFirst({ where: { productId } })));
  return fake;
}

test("Test 1 — Vender 2 cajas y cancelar: el balance vuelve a EXACTAMENTE la composicion previa (cajas como cajas)", async () => {
  // Reproduce el mecanismo que ahora usa cancelSaleOrderTx (Fase 1.2): la
  // venta se registra con composition PACKAGES; la cancelacion lee
  // closedPackageBefore/After del propio movimiento de venta y revierte con
  // composition EXPLICIT usando ese delta exacto — sin este fix, la reversion
  // sumaba las 2 cajas como sueltas (50 lb) en vez de restaurarlas como cajas.
  const { tx, getBalance } = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 12 * 25 + 8, closedPackageQuantity: 12, looseUnitQuantity: 8, weightedAverageCost: 10 },
  });
  const balanceBeforeSale = { ...getBalance() };

  // Venta de 2 cajas directo (composition PACKAGES — igual que
  // consumeSharedStockForSaleTx cuando el producto vendido es la
  // presentacion cerrada).
  const sale = await createInventoryMovementTx(tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.packageProductId!,
    movementType: "SALE_OUT",
    quantity: 2,
    unitCost: 250, // costo por caja (25 lb x 10/lb)
    referenceType: "SALE",
    referenceId: "order-1",
    composition: { kind: "PACKAGES" },
  });

  const afterSale = getBalance();
  assert.equal(afterSale.closedPackageQuantity.toNumber(), 10, "12 - 2 cajas vendidas = 10");
  assert.equal(afterSale.looseUnitQuantity.toNumber(), 8, "las sueltas no deben tocarse al vender cajas directo");

  // Cancelacion: mismo mecanismo que cancelSaleOrderTx — lee el delta EXACTO
  // del movimiento de venta y lo revierte con composition EXPLICIT.
  const closedDelta = sale.movement.closedPackageBefore!.sub(sale.movement.closedPackageAfter!);
  const looseDelta = sale.movement.looseUnitBefore!.sub(sale.movement.looseUnitAfter!);
  await createInventoryMovementTx(tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.canonicalProductId, // InventoryMovement.productId siempre es el canonico ya resuelto
    movementType: "RETURN_IN",
    quantity: 2,
    unitCost: 250,
    referenceType: "SALE_CANCELLATION",
    referenceId: "order-1",
    composition: { kind: "EXPLICIT", closedDelta, looseDelta },
  });

  const afterCancel = getBalance();
  assert.equal(afterCancel.closedPackageQuantity.toNumber(), balanceBeforeSale.closedPackageQuantity.toNumber(), "las 2 cajas vuelven como CAJAS, no como sueltas");
  assert.equal(afterCancel.looseUnitQuantity.toNumber(), balanceBeforeSale.looseUnitQuantity.toNumber(), "las sueltas no debieron moverse en ningun momento");
  assert.equal(afterCancel.quantityOnHand.toNumber(), balanceBeforeSale.quantityOnHand.toNumber(), "composicion previa restaurada exactamente");
});

test("Test 3 — Conteo fisico \"3 cajas + 10 lb\": el balance refleja esa composicion literal (composition EXPLICIT)", async () => {
  // Estado previo desalineado a proposito (5 cajas + 20 lb) para probar que
  // el conteo dual REEMPLAZA la composicion, no la ajusta a ciegas por una
  // sola cifra convertida — mismo mecanismo que el nuevo branch dual de
  // createManualInventoryAdjustment (physicalCount).
  const { tx, getBalance } = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 5 * 25 + 20, closedPackageQuantity: 5, looseUnitQuantity: 20, weightedAverageCost: 10 },
  });
  const balance = getBalance();

  const targetClosed = 3;
  const targetLoose = 10;
  const closedDelta = new Prisma.Decimal(targetClosed).sub(balance.closedPackageQuantity);
  const looseDelta = new Prisma.Decimal(targetLoose).sub(balance.looseUnitQuantity);
  const netBaseDelta = closedDelta.mul(25).add(looseDelta);

  await createInventoryMovementTx(tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.canonicalProductId,
    movementType: netBaseDelta.gte(0) ? "ADJUSTMENT_IN" : "ADJUSTMENT_OUT",
    quantity: Number(netBaseDelta.abs()),
    unitCost: 10,
    referenceType: "MANUAL_ADJUSTMENT",
    referenceId: "count-1",
    composition: { kind: "EXPLICIT", closedDelta, looseDelta },
  });

  const after = getBalance();
  assert.equal(after.closedPackageQuantity.toNumber(), 3, "el conteo dice 3 cajas — literal, no una conversion de una sola cifra");
  assert.equal(after.looseUnitQuantity.toNumber(), 10, "el conteo dice 10 lb sueltas — literal");
  assert.equal(after.quantityOnHand.toNumber(), 3 * 25 + 10, "invariante: quantityOnHand = closed*factor + loose");
});

test("Test 5 — Traslado de 2 cajas MGA->MSY: MSY recibe 2 cajas cerradas (no 50 lb sueltas)", async () => {
  // Mismo mecanismo que dispatchTransfer/receiveTransfer: sin composition
  // explicita, se infiere del producto trasladado (la presentacion cerrada)
  // -> PACKAGES en ambos lados, así que el destino recibe con la MISMA
  // composicion que salio del origen.
  const origin = createFusionFakeTx({
    ...BASE_CONFIG,
    branchId: "branch-mga",
    initialCanonicalBalance: { quantityOnHand: 12 * 25 + 8, closedPackageQuantity: 12, looseUnitQuantity: 8, weightedAverageCost: 10 },
  });
  const destination = createFusionFakeTx({
    ...BASE_CONFIG,
    branchId: "branch-msy",
    initialCanonicalBalance: { quantityOnHand: 0, closedPackageQuantity: 0, looseUnitQuantity: 0, weightedAverageCost: 0 },
  });

  // Despacho (TRANSFER_OUT) en el origen: producto trasladado = la
  // presentacion cerrada -> composition PACKAGES por inferencia.
  await createInventoryMovementTx(origin.tx, {
    actorUserId: "user-1",
    branchId: "branch-mga",
    productId: BASE_CONFIG.packageProductId!,
    movementType: "TRANSFER_OUT",
    quantity: 2,
    unitCost: 250,
    referenceType: "Transfer",
    referenceId: "transfer-1",
  });

  // Recepcion (TRANSFER_IN) en el destino: MISMO productId -> MISMA
  // composicion PACKAGES por inferencia (destino recibe cajas como cajas).
  await createInventoryMovementTx(destination.tx, {
    actorUserId: "user-1",
    branchId: "branch-msy",
    productId: BASE_CONFIG.packageProductId!,
    movementType: "TRANSFER_IN",
    quantity: 2,
    unitCost: 250,
    referenceType: "Transfer",
    referenceId: "transfer-1",
  });

  const originBalance = origin.getBalance();
  const destBalance = destination.getBalance();
  assert.equal(originBalance.closedPackageQuantity.toNumber(), 10, "origen: 12 - 2 cajas despachadas = 10");
  assert.equal(originBalance.looseUnitQuantity.toNumber(), 8, "origen: las sueltas no se tocan al despachar cajas");
  assert.equal(destBalance.closedPackageQuantity.toNumber(), 2, "destino recibe 2 CAJAS cerradas");
  assert.equal(destBalance.looseUnitQuantity.toNumber(), 0, "destino NO recibe 50 lb sueltas (2 cajas x 25 lb mal convertidas)");
});

test("Traslado sin auto-apertura confirmada: falta de sueltas lanza el error, NO abre una caja en silencio", async () => {
  const origin = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 12 * 25 + 8, closedPackageQuantity: 12, looseUnitQuantity: 8, weightedAverageCost: 10 },
  });

  // Trasladar 20 lb sueltas cuando solo hay 8: sin composition (equivalente a
  // que el usuario NO marco la casilla de auto-apertura), debe fallar.
  await assert.rejects(() => createInventoryMovementTx(origin.tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.canonicalProductId,
    movementType: "TRANSFER_OUT",
    quantity: 20,
    unitCost: 10,
    referenceType: "Transfer",
    referenceId: "transfer-2",
  }), /INSUFFICIENT_LOOSE_UNIT_STOCK/);
  assert.equal(origin.getBalance().closedPackageQuantity.toNumber(), 12, "no debe abrir ninguna caja en silencio");
});

test("Traslado CON auto-apertura confirmada (checkbox): recompone igual que una venta", async () => {
  const origin = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 12 * 25 + 8, closedPackageQuantity: 12, looseUnitQuantity: 8, weightedAverageCost: 10 },
  });

  await createInventoryMovementTx(origin.tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.canonicalProductId,
    movementType: "TRANSFER_OUT",
    quantity: 20,
    unitCost: 10,
    referenceType: "Transfer",
    referenceId: "transfer-3",
    composition: { kind: "BASE_AUTO" }, // equivalente a options.allowAutoOpen=true en dispatchTransfer
  });

  const balance = origin.getBalance();
  assert.equal(balance.closedPackageQuantity.toNumber(), 11, "abre 1 caja (20-8=12 faltantes, 12/25 redondeado = 1)");
  assert.equal(balance.looseUnitQuantity.toNumber(), 13, "8 + 25 (caja abierta) - 20 (traslado) = 13");
});

test("Test 2 — Vender 30 lb con 8 sueltas + 12 cajas: auto-apertura de 1 caja, reserva respetada, invariante intacta", async () => {
  const { tx, getBalance } = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 12 * 25 + 8, closedPackageQuantity: 12, looseUnitQuantity: 8, weightedAverageCost: 10 },
  });

  const result = await createInventoryMovementTx(tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.canonicalProductId,
    movementType: "SALE_OUT",
    quantity: 30,
    unitCost: 10,
    referenceType: "SALE",
    referenceId: "sale-1",
    composition: { kind: "BASE_AUTO" },
  });

  const balance = getBalance();
  assert.equal(result.autoOpenMovements.length, 1, "debe abrir exactamente 1 caja (30-8=22 lb faltantes, 22/25 redondeado hacia arriba = 1)");
  assert.equal(balance.closedPackageQuantity.toNumber(), 11, "12 cajas - 1 abierta = 11");
  assert.equal(balance.looseUnitQuantity.toNumber(), 3, "8 + 25 (caja abierta) - 30 (venta) = 3");
  assert.equal(balance.quantityOnHand.toNumber(), 278, "308 (stock inicial) - 30 (venta) = 278");
  // Invariante: quantityOnHand == closedPackageQuantity*factor + looseUnitQuantity.
  assert.equal(balance.quantityOnHand.toNumber(), balance.closedPackageQuantity.mul(25).add(balance.looseUnitQuantity).toNumber());
  // La reserva mínima (1 caja) no se tocó: quedaron 11 >= 1.
  assert.ok(balance.closedPackageQuantity.toNumber() >= 1);
});

test("Test 4 — Ajuste de salida de 20 lb con 5 sueltas y 3 cajas: recompone (abre 1), no lanza error", async () => {
  const { tx, getBalance } = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 3 * 25 + 5, closedPackageQuantity: 3, looseUnitQuantity: 5, weightedAverageCost: 10 },
  });

  await assert.doesNotReject(() => createInventoryMovementTx(tx, {
    actorUserId: "user-1",
    branchId: BASE_CONFIG.branchId,
    productId: BASE_CONFIG.canonicalProductId,
    movementType: "ADJUSTMENT_OUT",
    quantity: 20,
    unitCost: 10,
    referenceType: "MANUAL_ADJUSTMENT",
    referenceId: "adj-1",
    composition: { kind: "BASE_AUTO" },
  }));

  const balance = getBalance();
  assert.equal(balance.closedPackageQuantity.toNumber(), 2, "3 cajas - 1 abierta = 2");
  assert.equal(balance.looseUnitQuantity.toNumber(), 10, "5 + 25 (caja abierta) - 20 (ajuste) = 10");
  assert.equal(balance.quantityOnHand.toNumber(), 60, "80 (stock inicial) - 20 (ajuste) = 60");
  assert.equal(balance.quantityOnHand.toNumber(), balance.closedPackageQuantity.mul(25).add(balance.looseUnitQuantity).toNumber());
});

// Decisión del dueño (2026-12-09): la reserva aparta cajas PARA vender sueltos. Caso real: Managua con
// 1 kilo de clavo cerrado y 0 sueltos no dejaba vender ni buscar el clavo por unidad.
test("Reserva para sueltos: con 1 caja cerrada y reserva 1, la venta suelta SÍ abre la caja", async () => {
  const { tx, getBalance } = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 1 * 25 + 2, closedPackageQuantity: 1, looseUnitQuantity: 2, weightedAverageCost: 10 },
  });
  await createInventoryMovementTx(tx, {
    actorUserId: "user-1", branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.canonicalProductId,
    movementType: "SALE_OUT", quantity: 10, unitCost: 10, referenceType: "SALE", referenceId: "sale-2", composition: { kind: "BASE_AUTO" },
  });
  assert.equal(getBalance().closedPackageQuantity.toNumber(), 0);
  assert.equal(getBalance().looseUnitQuantity.toNumber(), 17, "2 + 25 abiertas − 10 vendidas");
});

test("Reserva para sueltos: la última caja NO se vende entera; un traslado sí puede moverla", async () => {
  const world = { ...BASE_CONFIG, initialCanonicalBalance: { quantityOnHand: 25, closedPackageQuantity: 1, looseUnitQuantity: 0, weightedAverageCost: 10 } };
  const sale = createFusionFakeTx(world);
  await assert.rejects(
    () => createInventoryMovementTx(sale.tx, {
      actorUserId: "user-1", branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.packageProductId!,
      movementType: "SALE_OUT", quantity: 1, unitCost: 250, referenceType: "SALE", referenceId: "sale-3", composition: { kind: "PACKAGES" },
    }),
    (error: unknown) => (error as { code?: string }).code === "INSUFFICIENT_LOOSE_AND_RESERVED_PACKAGE_STOCK",
  );
  assert.equal(sale.getBalance().closedPackageQuantity.toNumber(), 1);

  const move = createFusionFakeTx(world);
  await createInventoryMovementTx(move.tx, {
    actorUserId: "user-1", branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.packageProductId!,
    movementType: "TRANSFER_OUT", quantity: 1, unitCost: 250, referenceType: "TRANSFER", referenceId: "tr-1", composition: { kind: "PACKAGES" },
  });
  assert.equal(move.getBalance().closedPackageQuantity.toNumber(), 0);
});

test("Sin cajas suficientes ni abriéndolas todas, la venta suelta se rechaza", async () => {
  const { tx } = createFusionFakeTx({
    ...BASE_CONFIG,
    initialCanonicalBalance: { quantityOnHand: 1 * 25 + 2, closedPackageQuantity: 1, looseUnitQuantity: 2, weightedAverageCost: 10 },
  });
  await assert.rejects(
    () => createInventoryMovementTx(tx, {
      actorUserId: "user-1", branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.canonicalProductId,
      movementType: "SALE_OUT", quantity: 30, unitCost: 10, referenceType: "SALE", referenceId: "sale-4", composition: { kind: "BASE_AUTO" },
    }),
    (error: unknown) => (error as { code?: string }).code === "INSUFFICIENT_LOOSE_AND_RESERVED_PACKAGE_STOCK",
  );
});

test("keepWac — un conteo/ajuste que sube el stock con WAC 0 y sin costo se aplica, sin tocar el WAC; sin keepWac sigue bloqueado", async () => {
  const world = { ...BASE_CONFIG, initialCanonicalBalance: { quantityOnHand: 20, closedPackageQuantity: 0, looseUnitQuantity: 20, weightedAverageCost: 0 } };
  const blocked = createFusionFakeTx(world);
  const input = { actorUserId: "user-1", branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.canonicalProductId, movementType: "ADJUSTMENT_IN" as const, quantity: 5, unitCost: 0, referenceType: "MANUAL_ADJUSTMENT", referenceId: "count-nocost" };
  await assert.rejects(createInventoryMovementTx(blocked.tx, input), /positive unit cost/);

  const { tx, getBalance } = createFusionFakeTx(world);
  await createInventoryMovementTx(tx, { ...input, keepWac: true });
  assert.equal(getBalance().quantityOnHand.toNumber(), 25);
  assert.equal(getBalance().weightedAverageCost.toNumber(), 0, "el conteo no inventa un costo");
});

test("keepWac — la entrada se anota al WAC (no al costo pasado) y la salida mayor al stock sigue bloqueada", async () => {
  const world = { ...BASE_CONFIG, initialCanonicalBalance: { quantityOnHand: 20, closedPackageQuantity: 0, looseUnitQuantity: 20, weightedAverageCost: 0 } };
  const base = { actorUserId: "user-1", branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.canonicalProductId, referenceType: "MANUAL_ADJUSTMENT", referenceId: "count-keep", keepWac: true };

  const up = createFusionFakeTx(world);
  await createInventoryMovementTx(up.tx, { ...base, movementType: "ADJUSTMENT_IN" as const, quantity: 5, unitCost: 50 });
  assert.equal(Number(up.movements.at(-1)!.unitCost), 0, "el Historial de costo no ve un salto que no pasó");
  assert.equal(up.getBalance().weightedAverageCost.toNumber(), 0);

  const down = createFusionFakeTx(world);
  await assert.rejects(
    createInventoryMovementTx(down.tx, { ...base, movementType: "ADJUSTMENT_OUT" as const, quantity: 25, unitCost: 50 }),
    /INSUFFICIENT_STOCK|insufficient|stock/i,
  );
});

test("venta con WAC 0 — se anota al costo efectivo por unidad base; anular o devolver devuelve el mismo costo sin tocar el WAC", async () => {
  const world = { ...BASE_CONFIG, initialCanonicalBalance: { quantityOnHand: 100, closedPackageQuantity: 4, looseUnitQuantity: 0, weightedAverageCost: 0 } };
  const { tx, getBalance, movements } = fakeTxWithGlobalCost(world);

  // 2 cajas de 25 lb; costo general del suelto C$10/lb.
  const sale = await consumeSharedStockForSaleTx(tx, { branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.packageProductId!, quantity: 2, userId: "user-1", referenceId: "order-wac0" });
  const out = sale.movements.at(-1)!;
  assert.equal(Number(out.quantity), 50);
  assert.equal(Number(out.unitCost), 10, "por libra, no por caja");
  assert.equal(getBalance().weightedAverageCost.toNumber(), 0);

  // Una anulada (como cancelSaleOrderTx) y otra devuelta (como executeSaleReturn, costo por caja).
  // El precio por libra es C$8: el guard de primera entrada no debe frenar la reversión.
  const reversal = { actorUserId: "user-1", branchId: BASE_CONFIG.branchId, movementType: "RETURN_IN" as const, referenceId: "order-wac0" };
  await createInventoryMovementTx(tx, { ...reversal, productId: BASE_CONFIG.canonicalProductId, quantity: 25, unitCost: Number(out.unitCost), referenceType: "SALE_CANCELLATION", composition: { kind: "EXPLICIT", closedDelta: 1, looseDelta: 0 } });
  await createInventoryMovementTx(tx, { ...reversal, productId: BASE_CONFIG.packageProductId!, quantity: 1, unitCost: 250, referenceType: "SALE_RETURN" });

  const returned = movements.slice(-2).reduce((sum, m) => sum + Number(m.quantity) * Number(m.unitCost), 0);
  assert.equal(returned, 500, "Finanzas: el costo devuelto es igual al de la venta");
  assert.equal(getBalance().quantityOnHand.toNumber(), 100);
  assert.equal(getBalance().closedPackageQuantity.toNumber(), 4);
  assert.equal(getBalance().weightedAverageCost.toNumber(), 0, "el WAC sigue sin costo, no queda uno falso");
});

test("venta con WAC 0 y sin ningún costo no se bloquea; con WAC no consulta la cadena de costo", async () => {
  const sell = (tx: Prisma.TransactionClient) => consumeSharedStockForSaleTx(tx, { branchId: BASE_CONFIG.branchId, productId: BASE_CONFIG.canonicalProductId, quantity: 5, userId: "user-1", referenceId: "order-x" });
  const stock = { quantityOnHand: 20, closedPackageQuantity: 0, looseUnitQuantity: 20 };

  const noCost = fakeTxWithGlobalCost({ ...BASE_CONFIG, initialCanonicalBalance: { ...stock, weightedAverageCost: 0 } }, null);
  assert.equal(Number((await sell(noCost.tx)).movements.at(-1)!.unitCost), 0);

  // createFusionFakeTx no tiene product.findMany: si la venta consultara la cadena, reventaría.
  const withWac = createFusionFakeTx({ ...BASE_CONFIG, initialCanonicalBalance: { ...stock, weightedAverageCost: 7 } });
  assert.equal(Number((await sell(withWac.tx)).movements.at(-1)!.unitCost), 7);
});
