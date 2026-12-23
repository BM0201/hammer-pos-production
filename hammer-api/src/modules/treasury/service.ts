import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { Prisma, PrismaClient, BrainDecisionCategory, BrainDecisionSeverity, type RetainedCashLocation, type TreasuryAccountType, type TreasuryEntryType, type TreasuryCounterpartyType, type CurrencyCode, type ExpenseCategory, type RoleCode } from "@prisma/client";

type DbClient = PrismaClient | Prisma.TransactionClient;
import { decomposeRetainedAmount, computeExposureAlert, declaredCashFund, type ExposureAlertThreshold } from "@/modules/treasury/decomposition";
import { computeOutstandingAwaitingDeposit, countBusinessDaysBetween } from "@/modules/treasury/exposure";
import { getAccumulatedRetainedTx } from "@/modules/treasury/cash-monitor";
import { logAuditEvent } from "@/modules/audit/service";
import { approvalService } from "@/modules/approvals/service";
import { APPROVAL_REQUEST_TYPES } from "@/modules/approvals/constants";
import { getCashToleranceConfig, resolveCashToleranceForBranch } from "@/modules/operations/cash-tolerance-config";
import { raiseCashDiscrepancy } from "@/modules/treasury/discrepancy-signals";
import { getPurchaseOrderPayable } from "@/modules/purchase-orders/payables";

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// ─── Cuentas de tesorería (Master-only salvo CUSTODY, que se autocrea) ────

export async function createBankAccount(input: {
  bankName: string;
  accountAlias: string;
  accountNumber: string;
  currencyCode?: CurrencyCode;
  branchId?: string | null;
  branchIds?: string[];
  owner?: string | null;
  acceptsCustomerPayments?: boolean;
  type?: TreasuryAccountType;
  actorUserId: string;
}) {
  const account = await prisma.treasuryAccount.create({
    data: {
      bankName: input.bankName,
      accountAlias: input.accountAlias,
      accountNumber: input.accountNumber,
      currencyCode: input.currencyCode ?? "NIO",
      branchId: input.branchId ?? null,
      branchIds: input.branchIds ?? [],
      owner: input.owner ?? null,
      acceptsCustomerPayments: input.acceptsCustomerPayments ?? true,
      type: input.type ?? "BANK",
    },
  });
  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: input.branchId ?? undefined,
    module: "treasury",
    action: "TREASURY_ACCOUNT_CREATED",
    entityType: "TreasuryAccount",
    entityId: account.id,
    metadataJson: { bankName: account.bankName, accountAlias: account.accountAlias, type: account.type },
  });
  return account;
}

export async function updateBankAccount(id: string, input: {
  bankName?: string;
  accountAlias?: string;
  accountNumber?: string;
  currencyCode?: CurrencyCode;
  branchId?: string | null;
  branchIds?: string[];
  isActive?: boolean;
  owner?: string | null;
  acceptsCustomerPayments?: boolean;
  actorUserId: string;
}) {
  const account = await prisma.treasuryAccount.update({
    where: { id },
    data: {
      bankName: input.bankName,
      accountAlias: input.accountAlias,
      accountNumber: input.accountNumber,
      currencyCode: input.currencyCode,
      branchId: input.branchId,
      branchIds: input.branchIds,
      isActive: input.isActive,
      owner: input.owner,
      acceptsCustomerPayments: input.acceptsCustomerPayments,
    },
  });
  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: account.branchId ?? undefined,
    module: "treasury",
    action: "TREASURY_ACCOUNT_UPDATED",
    entityType: "TreasuryAccount",
    entityId: account.id,
  });
  return account;
}

/**
 * prompt-libro-mayor-tesoreria.md §5: el saldo de apertura se declara UNA
 * vez, a una fecha de corte — nunca se vuelve a pisar libremente. Se
 * permite reemplazarlo (no solo fijarlo la primera vez) porque un corte
 * puede necesitar corregirse, pero cada llamada queda auditada con el
 * valor anterior.
 */
export async function setOpeningBalance(input: { accountId: string; openingBalance: number; openingBalanceAt: Date; actorUserId: string }) {
  const previous = await prisma.treasuryAccount.findUniqueOrThrow({ where: { id: input.accountId }, select: { openingBalance: true, openingBalanceAt: true, branchId: true } });
  const account = await prisma.treasuryAccount.update({
    where: { id: input.accountId },
    data: { openingBalance: input.openingBalance, openingBalanceAt: input.openingBalanceAt },
  });
  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: previous.branchId ?? undefined,
    module: "treasury",
    action: "TREASURY_ACCOUNT_OPENING_BALANCE_SET",
    entityType: "TreasuryAccount",
    entityId: account.id,
    metadataJson: {
      previousOpeningBalance: previous.openingBalance.toString(),
      previousOpeningBalanceAt: previous.openingBalanceAt,
      openingBalance: input.openingBalance,
      openingBalanceAt: input.openingBalanceAt,
    },
  });
  return account;
}

/** Cuentas que puede usar una sucursal: las marcadas para ella (branchIds o branchId) + las de todas (ninguna marcada). */
export function accountsForBranchWhere(branchId: string) {
  return { OR: [{ branchIds: { has: branchId } }, { branchId }, { branchId: null, branchIds: { isEmpty: true } }] };
}

/**
 * branchId: cuentas de esa sucursal + centrales (branchId null). Sin
 * branchId: todas (vista admin). `forPayments`: filtra a
 * acceptsCustomerPayments=true, tipo BANK, y ordena por lastUsedAt — "menos
 * opciones previene el error mejor que agrandar el botón" + "ordenadas por
 * uso" (prompt-pantallas-recorrido-dinero.md §1.3). Sin `forPayments`, se
 * listan todas (vista admin de Tesorería), de cualquier tipo.
 */
export async function listBankAccounts(branchId?: string | null, forPayments = false) {
  return prisma.treasuryAccount.findMany({
    where: {
      isActive: true,
      ...(branchId ? accountsForBranchWhere(branchId) : {}),
      ...(forPayments ? { acceptsCustomerPayments: true, type: "BANK" } : {}),
    },
    orderBy: forPayments
      ? [{ lastUsedAt: { sort: "desc", nulls: "last" } }, { bankName: "asc" }]
      : [{ type: "asc" }, { branchId: "asc" }, { bankName: "asc" }],
  });
}

/**
 * Selector de cuenta destino para "Alguien lo lleva al banco hoy" (cajero,
 * módulo Destino del efectivo). A diferencia de listBankAccounts, esto es
 * deliberadamente angosto: SOLO cuentas BANK activas — nunca SETTLEMENT,
 * SAFE ni CUSTODY (esas últimas expondrían en manos de quién anda el
 * dinero de la sucursal a cualquiera con CASH_SESSION_OPERATE). Sin saldos:
 * el cajero elige a dónde va el dinero, cuánto hay ahí no es asunto suyo.
 *
 * `db` inyectable (mismo patrón que findSafeAccountForBranch) para poder
 * probar el filtro con un fake en memoria sin base de datos real.
 */
export async function listBankAccountsForCashier(branchId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  return db.treasuryAccount.findMany({
    where: { isActive: true, type: "BANK", ...accountsForBranchWhere(branchId) },
    select: { id: true, bankName: true, accountAlias: true, accountNumber: true, currencyCode: true },
    orderBy: [{ bankName: "asc" }, { accountAlias: "asc" }],
  });
}

// ─── El libro mayor (§2) — primitivas de escritura ────────────────────────

type EntryLinkage = {
  cashMovementId?: string | null;
  paymentTenderId?: string | null;
  bankDepositId?: string | null;
  expensePaymentId?: string | null;
  cardId?: string | null;
  /** Solo DEPOSIT_DISPATCH: a qué cuenta bancaria declaró ir este efectivo — intención, no el hecho (§A.1). */
  intendedBankAccountId?: string | null;
  /** Solo HANDOVER con el cajero como portador: a quién declaró entregárselo — intención, no el hecho. */
  intendedRecipientUserId?: string | null;
  /** Cuentas por pagar (prompt-cxp.md) — solo SUPPLIER_PAYMENT ligado a una orden concreta. Ninguno de los dos es @unique: una compra se paga en varios abonos. */
  purchaseOrderId?: string | null;
  supplierId?: string | null;
};

type CreateEntryInput = EntryLinkage & {
  accountId: string;
  direction: "IN" | "OUT";
  /** SIEMPRE positivo — el signo lo da direction (§2.2). */
  amount: number;
  entryType: TreasuryEntryType;
  counterpartyType: TreasuryCounterpartyType;
  counterpartyName?: string | null;
  occurredAt?: Date;
  transferId?: string | null;
  reference?: string | null;
  notes?: string | null;
  createdByUserId: string;
};

/**
 * La primitiva de escritura del libro mayor — SIEMPRE dentro de una
 * transacción del llamador. currencyCode se toma de la cuenta, nunca del
 * input: así el invariante 3 (currencyCode de la entrada = currencyCode de
 * su cuenta) queda garantizado por construcción, no por validación aparte.
 */
export async function createTreasuryEntryTx(tx: Prisma.TransactionClient, input: CreateEntryInput) {
  if (input.amount <= 0) throw new Error("VALIDATION_ERROR: el monto de una entrada de tesorería debe ser mayor que 0");
  const account = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.accountId }, select: { currencyCode: true } });
  return tx.treasuryEntry.create({
    data: {
      accountId: input.accountId,
      direction: input.direction,
      amount: input.amount,
      currencyCode: account.currencyCode,
      occurredAt: input.occurredAt ?? new Date(),
      transferId: input.transferId ?? null,
      entryType: input.entryType,
      counterpartyType: input.counterpartyType,
      counterpartyName: input.counterpartyName ?? null,
      cashMovementId: input.cashMovementId ?? null,
      paymentTenderId: input.paymentTenderId ?? null,
      bankDepositId: input.bankDepositId ?? null,
      expensePaymentId: input.expensePaymentId ?? null,
      cardId: input.cardId ?? null,
      intendedBankAccountId: input.intendedBankAccountId ?? null,
      intendedRecipientUserId: input.intendedRecipientUserId ?? null,
      purchaseOrderId: input.purchaseOrderId ?? null,
      supplierId: input.supplierId ?? null,
      reference: input.reference ?? null,
      notes: input.notes ?? null,
      createdByUserId: input.createdByUserId,
    },
  });
}

/**
 * Un movimiento entre DOS cuentas internas — produce dos filas unidas por
 * transferId (§2.2). `toAmount` solo hace falta cuando las cuentas son de
 * monedas distintas (invariante 4: sin tasa, se rechaza); si se omite y las
 * monedas coinciden, se usa el mismo monto en ambos lados.
 *
 * Nunca lleva cashMovementId/paymentTenderId (son @unique en TreasuryEntry
 * — una sola fila puede reclamarlos, no dos). bankDepositId sí puede
 * compartirse (no es @unique): las dos patas de una confirmación de
 * depósito referencian el MISMO BankDeposit.
 */
export async function createInternalTransferTx(tx: Prisma.TransactionClient, input: {
  fromAccountId: string;
  toAccountId: string;
  fromAmount: number;
  toAmount?: number;
  entryType: TreasuryEntryType;
  counterpartyType: TreasuryCounterpartyType;
  counterpartyName?: string | null;
  occurredAt?: Date;
  bankDepositId?: string | null;
  reference?: string | null;
  notes?: string | null;
  createdByUserId: string;
}) {
  // Invariante 2: ninguna entrada con transferId tiene la misma cuenta en los dos lados.
  if (input.fromAccountId === input.toAccountId) {
    throw new Error("VALIDATION_ERROR: una transferencia interna no puede tener la misma cuenta en los dos lados");
  }
  const [fromAccount, toAccount] = await Promise.all([
    tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.fromAccountId }, select: { currencyCode: true } }),
    tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.toAccountId }, select: { currencyCode: true } }),
  ]);
  // Invariante 4: monedas distintas exigen el monto de destino ya convertido — sin él, se rechaza.
  if (fromAccount.currencyCode !== toAccount.currencyCode && input.toAmount === undefined) {
    throw new Error("VALIDATION_ERROR: transferencia entre cuentas de distinta moneda requiere el monto de destino (tipo de cambio aplicado)");
  }
  const toAmount = input.toAmount ?? input.fromAmount;
  const transferId = randomUUID();

  const outEntry = await createTreasuryEntryTx(tx, {
    accountId: input.fromAccountId,
    direction: "OUT",
    amount: input.fromAmount,
    transferId,
    entryType: input.entryType,
    counterpartyType: input.counterpartyType,
    counterpartyName: input.counterpartyName,
    occurredAt: input.occurredAt,
    bankDepositId: input.bankDepositId,
    reference: input.reference,
    notes: input.notes,
    createdByUserId: input.createdByUserId,
  });
  const inEntry = await createTreasuryEntryTx(tx, {
    accountId: input.toAccountId,
    direction: "IN",
    amount: toAmount,
    transferId,
    entryType: input.entryType,
    counterpartyType: input.counterpartyType,
    counterpartyName: input.counterpartyName,
    occurredAt: input.occurredAt,
    bankDepositId: input.bankDepositId,
    reference: input.reference,
    notes: input.notes,
    createdByUserId: input.createdByUserId,
  });

  return { outEntry, inEntry, transferId };
}

// ─── Autocreación de cuentas no-bancarias ─────────────────────────────────

/**
 * prompt-tesoreria-custodia-sucursal.md Fase 1.1 (fix) — una cuenta CUSTODY
 * por (persona, sucursal), no por persona sola. Antes el código era
 * `CUSTODY-{holderUserId}`: la PRIMERA sucursal con la que alguien
 * despachaba fijaba el branchId para siempre, y cualquier depósito
 * posterior para OTRA sucursal cayera en esa misma cuenta — el corte de
 * getLastDepositCutoff se movía para la sucursal equivocada (o no se movía
 * para la correcta), y el depósito directo se podía repetir sin que el
 * acumulado de la sucursal real bajara nunca. Se autocrea la primera vez
 * que alguien declara "entregar" o "a depositar" para esa sucursal
 * (prompt-libro-mayor-tesoreria.md §3).
 *
 * Las cuentas legacy (código sin sucursal) NO se tocan — ni se renombran
 * ni se migran saldos: siguen listándose y pudiéndose confirmar/recibir/
 * ajustar como hoy, solo dejan de recibir despachos NUEVOS.
 */
export async function findOrCreateCustodyAccountTx(tx: Prisma.TransactionClient, input: { holderUserId: string; branchId: string | null }) {
  const code = `CUSTODY-${input.holderUserId}-${input.branchId ?? "CENTRAL"}`;
  const existing = await tx.treasuryAccount.findUnique({ where: { code } });
  if (existing) return existing;

  const holder = await tx.user.findUniqueOrThrow({ where: { id: input.holderUserId }, select: { fullName: true } });
  return tx.treasuryAccount.create({
    data: {
      type: "CUSTODY",
      code,
      bankName: "Custodia",
      accountAlias: holder.fullName,
      accountNumber: "",
      currencyCode: "NIO",
      branchId: input.branchId,
      holderUserId: input.holderUserId,
      owner: holder.fullName,
      acceptsCustomerPayments: false,
    },
  });
}

/**
 * Una sola cuenta SETTLEMENT central — el adquirente de tarjeta no liquida
 * por sucursal, liquida por comercio. Se autocrea al primer cobro con
 * tarjeta (prompt-libro-mayor-tesoreria.md §3).
 */
export async function findOrCreateSettlementAccountTx(tx: Prisma.TransactionClient) {
  const code = "SETTLEMENT-CENTRAL";
  const existing = await tx.treasuryAccount.findUnique({ where: { code } });
  if (existing) return existing;
  return tx.treasuryAccount.create({
    data: {
      type: "SETTLEMENT",
      code,
      bankName: "Adquirente",
      accountAlias: "Por liquidar",
      accountNumber: "",
      currencyCode: "NIO",
      branchId: null,
      acceptsCustomerPayments: false,
    },
  });
}

/**
 * A diferencia de CUSTODY/SETTLEMENT, la caja fuerte NO se autocrea — "si
 * la hay" es una pregunta física que solo Master puede contestar (§8 del
 * doc de pantallas). Sin una cuenta SAFE configurada para la sucursal, la
 * declaración de "retener" no genera fila de libro mayor.
 */
export async function findSafeAccountForBranch(db: Prisma.TransactionClient | typeof prisma, branchId: string) {
  return db.treasuryAccount.findFirst({ where: { type: "SAFE", branchId, isActive: true } });
}

// ─── Saldos (§2.3) — SIEMPRE calculados, nunca guardados ──────────────────

export type TreasuryAccountBalance = {
  openingBalance: number;
  openingBalanceAt: Date | null;
  totalIn: number;
  totalOut: number;
  balance: number;
  /** Sin fecha de apertura declarada, el número de abajo es solo el neto
   * de movimientos desde que el libro empezó a registrar — no el saldo
   * real de la cuenta. La pantalla lo tiene que decir (§5/prueba 15). */
  pendingOpening: boolean;
};

/**
 * §2.3 — la fórmula del saldo, aislada como función pura para poder
 * probarla con una secuencia armada a mano (§7 prueba 11) sin base de
 * datos. No se materializa en ningún lado: quien la necesita, la llama.
 */
/** Custodia y "por liquidar" las crea el sistema en 0: no tienen saldo de apertura que declarar. */
export function isPendingOpening(account: { type?: TreasuryAccountType; openingBalanceAt: Date | null }): boolean {
  return account.openingBalanceAt === null && account.type !== "CUSTODY" && account.type !== "SETTLEMENT";
}

export function computeAccountBalance(openingBalance: number, totalIn: number, totalOut: number): number {
  return round2(openingBalance + totalIn - totalOut);
}

/**
 * Misma lectura que getTreasuryAccountBalance, pero contra un `tx` — para
 * llamarla desde dentro de una transacción sin que la lectura se escape a su
 * propia conexión (ver confirmBankDeposit: leer el saldo fuera de la
 * transacción que va a gastarlo permite doble depósito concurrente).
 */
export async function getTreasuryAccountBalanceTx(tx: Prisma.TransactionClient, accountId: string): Promise<TreasuryAccountBalance> {
  const account = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: accountId }, select: { type: true, openingBalance: true, openingBalanceAt: true } });
  const [inAgg, outAgg] = await Promise.all([
    tx.treasuryEntry.aggregate({ where: { accountId, direction: "IN" }, _sum: { amount: true } }),
    tx.treasuryEntry.aggregate({ where: { accountId, direction: "OUT" }, _sum: { amount: true } }),
  ]);
  const openingBalance = Number(account.openingBalance);
  const totalIn = Number(inAgg._sum.amount ?? 0);
  const totalOut = Number(outAgg._sum.amount ?? 0);
  return {
    openingBalance,
    openingBalanceAt: account.openingBalanceAt,
    totalIn,
    totalOut,
    balance: computeAccountBalance(openingBalance, totalIn, totalOut),
    pendingOpening: isPendingOpening(account),
  };
}

export async function getTreasuryAccountBalance(accountId: string): Promise<TreasuryAccountBalance> {
  return getTreasuryAccountBalanceTx(prisma, accountId);
}

/**
 * §2.4 — saldo corriente calculado hacia ADELANTE desde el saldo de
 * apertura, nunca hacia atrás desde el saldo actual (insertar una entrada
 * vieja reescribiría todas las líneas posteriores de forma invisible). Las
 * entradas YA deben venir en el orden canónico (occurredAt, createdAt, id)
 * — esta función no ordena, solo acumula.
 */
export function applyRunningBalance<T extends { direction: "IN" | "OUT"; amount: number }>(
  openingBalance: number,
  entries: T[],
): (T & { runningBalance: number })[] {
  let running = openingBalance;
  return entries.map((entry) => {
    const signed = entry.direction === "IN" ? entry.amount : -entry.amount;
    running = round2(running + signed);
    return { ...entry, runningBalance: running };
  });
}

/**
 * §6.1 — la posición total, agrupada por tipo de cuenta y moneda (nunca
 * sumada entre monedas sin decir a qué tasa). "En sucursales" (gavetas +
 * SAFE) se completa en el caller con CashSession — la gaveta no es una
 * cuenta de tesorería (§1), este módulo no la conoce.
 */
/**
 * H-6 (prompt-tesoreria-cerrar-circuito.md) — pura, sin DB: aislada para
 * poder probar el caso que importa (dos monedas → total null) sin montar
 * cuentas reales. El comentario de getTreasuryPosition ya decía "nunca
 * sumada entre monedas sin decir a qué tasa", pero el código sumaba las
 * filas de TODAS las monedas igual. Con una sola moneda en juego (o ninguna
 * fila), el total es la suma directa; con dos o más, total queda null —
 * byCurrency ya tiene el desglose real, ahí no hay nada que inventar
 * convirtiendo sin tasa.
 */
export function groupBalancesByCurrency(rows: Array<{ currencyCode: string; balance: number }>): { total: number | null; byCurrency: Record<string, number> } {
  const byCurrency: Record<string, number> = {};
  for (const row of rows) byCurrency[row.currencyCode] = round2((byCurrency[row.currencyCode] ?? 0) + row.balance);
  const total = Object.keys(byCurrency).length <= 1 ? round2(rows.reduce((s, r) => s + r.balance, 0)) : null;
  return { total, byCurrency };
}

export async function getTreasuryPosition(branchId?: string | null) {
  const accounts = await prisma.treasuryAccount.findMany({
    where: { isActive: true, ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}) },
  });
  const balances = await Promise.all(accounts.map(async (account) => ({ account, ...(await getTreasuryAccountBalance(account.id)) })));

  function groupByCurrency(type: TreasuryAccountType): { total: number | null; byCurrency: Record<string, number> } {
    const rows = balances.filter((b) => b.account.type === type);
    return groupBalancesByCurrency(rows.map((r) => ({ currencyCode: r.account.currencyCode, balance: r.balance })));
  }

  const latestRate = await prisma.exchangeRate.findFirst({ where: { fromCurrency: "USD", toCurrency: "NIO" }, orderBy: { effectiveAt: "desc" } });

  return {
    banks: groupByCurrency("BANK"),
    settlement: groupByCurrency("SETTLEMENT"),
    safe: groupByCurrency("SAFE"),
    custody: groupByCurrency("CUSTODY"),
    latestExchangeRate: latestRate ? { rate: Number(latestRate.rate), effectiveAt: latestRate.effectiveAt, source: latestRate.source } : null,
    accountsPendingOpening: balances.filter((b) => b.pendingOpening).map((b) => ({ id: b.account.id, bankName: b.account.bankName, accountAlias: b.account.accountAlias, type: b.account.type })),
  };
}

// ─── Tipo de cambio (prompt-tesoreria-cerrar-circuito.md H-7) ─────────────
//
// ExchangeRate ya existía en el schema (comentario propio: "la posición
// total exige una tasa y su fecha, y las muestra") pero su único uso en todo
// el repo era el findFirst de getTreasuryPosition — nada lo escribía nunca,
// así que latestExchangeRate salía siempre null. Estas dos funciones son el
// camino de escritura/lectura que faltaba. NINGÚN saldo se convierte acá ni
// en ningún otro lado — la tasa se muestra, con su fecha y su fuente; si
// alguna vista algún día convierte, tiene que decir a qué tasa y de qué
// fecha, no inventar la conversión en silencio.

export type CreateExchangeRateInput = {
  fromCurrency: CurrencyCode;
  toCurrency: CurrencyCode;
  rate: number;
  effectiveAt?: Date;
  source?: "MANUAL" | "BANK_RECEIPT";
  createdByUserId: string;
};

export async function createExchangeRate(input: CreateExchangeRateInput) {
  if (input.rate <= 0) throw new Error("VALIDATION_ERROR: la tasa debe ser mayor que 0");
  if (input.fromCurrency === input.toCurrency) throw new Error("VALIDATION_ERROR: fromCurrency y toCurrency no pueden ser la misma moneda");

  const rate = await prisma.exchangeRate.create({
    data: {
      fromCurrency: input.fromCurrency,
      toCurrency: input.toCurrency,
      rate: input.rate,
      effectiveAt: input.effectiveAt ?? new Date(),
      source: input.source ?? "MANUAL",
      createdByUserId: input.createdByUserId,
    },
  });

  await logAuditEvent({
    actorUserId: input.createdByUserId,
    module: "treasury",
    action: "EXCHANGE_RATE_CREATED",
    entityType: "ExchangeRate",
    entityId: rate.id,
    metadataJson: {
      fromCurrency: input.fromCurrency,
      toCurrency: input.toCurrency,
      rate: input.rate,
      effectiveAt: rate.effectiveAt,
      source: rate.source,
    },
  });

  return rate;
}

/** Tipo de cambio USD→NIO vigente (el último que fijó Master), o null si nunca se fijó. */
export async function getLatestUsdToNioRate(): Promise<number | null> {
  const latest = await prisma.exchangeRate.findFirst({ where: { fromCurrency: "USD", toCurrency: "NIO" }, orderBy: { effectiveAt: "desc" }, select: { rate: true } });
  return latest ? Number(latest.rate) : null;
}

/** Histórico de tasas registradas, más recientes primero — para el bloque de Tesorería (§4) y para auditar de dónde salió la tasa vigente. */
export async function listExchangeRates(input: { fromCurrency?: CurrencyCode; toCurrency?: CurrencyCode; limit?: number } = {}) {
  return prisma.exchangeRate.findMany({
    where: {
      ...(input.fromCurrency ? { fromCurrency: input.fromCurrency } : {}),
      ...(input.toCurrency ? { toCurrency: input.toCurrency } : {}),
    },
    orderBy: { effectiveAt: "desc" },
    take: Math.min(200, input.limit ?? 50),
    include: { createdBy: { select: { fullName: true, username: true } } },
  });
}

/** IN suma, OUT resta — mismo signo que aplica applyRunningBalance por fila. */
function directionalDelta(entry: { direction: "IN" | "OUT"; amount: number }): number {
  return entry.direction === "IN" ? entry.amount : -entry.amount;
}

/**
 * Fase 4 (prompt-flujo-velocidad.md): delta de saldo (suma IN − OUT) de una
 * cuenta antes de `before` (occurredAt < before), vía agregados en la base
 * — antes getTreasuryAccountLedger traía TODAS las entradas de la cuenta y
 * las iteraba en memoria para encontrar la última anterior al rango. Con
 * cuentas de varios años de historial, esto crecía sin límite en cada
 * apertura del detalle aunque el usuario solo quisiera "este mes".
 */
async function computeLedgerDeltaBeforeTx(
  db: DbClient,
  accountId: string,
  before: Date,
): Promise<number> {
  const [inAgg, outAgg] = await Promise.all([
    db.treasuryEntry.aggregate({ where: { accountId, direction: "IN", occurredAt: { lt: before } }, _sum: { amount: true } }),
    db.treasuryEntry.aggregate({ where: { accountId, direction: "OUT", occurredAt: { lt: before } }, _sum: { amount: true } }),
  ]);
  return Number(inAgg._sum.amount ?? 0) - Number(outAgg._sum.amount ?? 0);
}

/**
 * §6.3 — detalle con saldo corriente, calculado hacia ADELANTE desde el
 * saldo de apertura (§2.4) — nunca hacia atrás desde el saldo actual, o
 * insertar una entrada vieja reescribiría todas las líneas posteriores de
 * forma invisible. Orden canónico: (occurredAt, createdAt, id).
 *
 * Fase 4: el filtro de fecha se empuja al WHERE de SQL (antes traía todo y
 * filtraba `rows` en memoria) y el saldo de inicio de rango se calcula con
 * un agregado acotado por occurredAt < from (antes iteraba todas las filas
 * previas). `skip`/`take` paginan el resultado — para que la fila de saldo
 * corriente de la página 2+ siga siendo correcta sin traer TODO el rango,
 * se suma aparte el delta de las `skip` filas anteriores DENTRO del rango
 * (solo amount+direction, no la fila completa) — sigue siendo mucho más
 * barato que el diseño anterior (todas las columnas de TODA la historia),
 * y a la escala real de estas cuentas (cientos a pocos miles de entradas)
 * un `skip` acotado por el tamaño de página no es un problema. Nunca se
 * guarda un saldo — se sigue calculando siempre (§2, tesorería).
 */
export async function getTreasuryAccountLedger(
  accountId: string,
  range?: { from?: Date; to?: Date },
  pagination?: { skip?: number; take?: number },
  db: DbClient = prisma,
) {
  const account = await db.treasuryAccount.findUniqueOrThrow({ where: { id: accountId } });
  const openingBalance = Number(account.openingBalance);
  const from = range?.from;
  const to = range?.to;
  const skip = pagination?.skip ?? 0;
  const take = pagination?.take;

  const where: Prisma.TreasuryEntryWhereInput = {
    accountId,
    ...(from || to ? { occurredAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
  };

  const [entries, totalCount, deltaBeforeRange, priorPageRows] = await Promise.all([
    // prompt-tesoreria-depositos.md Fase 3.4 — incluir el BankDeposit
    // ligado (cuando lo hay) para que el historial pueda mostrar "Anulado"
    // tachado sobre la fila del depósito original, sin una segunda consulta.
    db.treasuryEntry.findMany({
      where,
      orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      skip,
      take,
      include: {
        bankDeposit: {
          select: { id: true, voidedAt: true, voidReason: true, confirmedBy: { select: { fullName: true, username: true } } },
        },
      },
    }),
    db.treasuryEntry.count({ where }),
    from ? computeLedgerDeltaBeforeTx(db, accountId, from) : Promise.resolve(0),
    skip > 0
      ? db.treasuryEntry.findMany({
          where,
          orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
          take: skip,
          select: { amount: true, direction: true },
        })
      : Promise.resolve([]),
  ]);

  const deltaWithinRangeBeforeSkip = priorPageRows.reduce((sum, e) => sum + directionalDelta({ direction: e.direction, amount: Number(e.amount) }), 0);
  const rangeStartBalance = round2(openingBalance + deltaBeforeRange);
  const pageStartBalance = round2(rangeStartBalance + deltaWithinRangeBeforeSkip);

  const rows = applyRunningBalance(
    pageStartBalance,
    entries.map((entry) => ({ ...entry, amount: Number(entry.amount) })),
  );

  return { account, rows, rangeStartBalance, totalCount, skip, take: take ?? totalCount };
}

// ─── Enganche: venta con tender TRANSFER/CARD (§3, §8 paso 2) ─────────────

/**
 * Pura — a qué rama del libro mayor cae un tender de venta. Aislada para
 * poder probar la DECISIÓN sin transacción: antes del fix, un TRANSFER sin
 * bankAccountId no caía en NINGUNA rama reconocible (ni "tiene cuenta", ni
 * "es tarjeta") — se comportaba indistinguible de CASH_OR_OTHER y
 * desaparecía en silencio. TRANSFER_MISSING_ACCOUNT es la rama que ahora lo
 * distingue.
 */
export function classifyTenderForLedger(tender: { method: string; bankAccountId?: string | null }):
  "TRANSFER_WITH_ACCOUNT" | "TRANSFER_MISSING_ACCOUNT" | "CARD" | "CASH_OR_OTHER" {
  if (tender.method === "TRANSFER") {
    return tender.bankAccountId ? "TRANSFER_WITH_ACCOUNT" : "TRANSFER_MISSING_ACCOUNT";
  }
  if (tender.method === "CARD") return "CARD";
  return "CASH_OR_OTHER";
}

/**
 * Se llama justo después de crear los PaymentTender de una venta
 * (payments/service.ts y sales/service.ts). Nunca bloquea la venta: si la
 * cuenta no existe o algo falla, se registra en auditoría y se sigue — el
 * libro mayor es una capa de contabilidad sobre la venta, no un requisito
 * para que la venta exista (mismo principio que
 * checkStockGroupHealth: "nunca tumba la operación real").
 */
export async function recordSaleTenderEntriesTx(
  tx: Prisma.TransactionClient,
  input: {
    tenders: Array<{ id: string; method: string; amount: number | Prisma.Decimal; bankAccountId?: string | null }>;
    occurredAt: Date;
    createdByUserId: string;
    customerName?: string | null;
  },
) {
  for (const tender of input.tenders) {
    try {
      const branch = classifyTenderForLedger(tender);
      if (branch === "TRANSFER_WITH_ACCOUNT") {
        await createTreasuryEntryTx(tx, {
          accountId: tender.bankAccountId!,
          direction: "IN",
          amount: Number(tender.amount),
          entryType: "SALE_TRANSFER",
          counterpartyType: "CUSTOMER",
          counterpartyName: input.customerName ?? null,
          occurredAt: input.occurredAt,
          paymentTenderId: tender.id,
          createdByUserId: input.createdByUserId,
        });
      } else if (branch === "CARD") {
        const settlementAccount = await findOrCreateSettlementAccountTx(tx);
        await createTreasuryEntryTx(tx, {
          accountId: settlementAccount.id,
          direction: "IN",
          amount: Number(tender.amount),
          entryType: "SALE_CARD",
          counterpartyType: "CUSTOMER",
          counterpartyName: input.customerName ?? null,
          occurredAt: input.occurredAt,
          paymentTenderId: tender.id,
          createdByUserId: input.createdByUserId,
        });
      } else if (branch === "TRANSFER_MISSING_ACCOUNT") {
        // No debería pasar más (validador + servicio ya lo exigen — payments/
        // validators.ts, payments/service.ts, sales/service.ts), pero un
        // TRANSFER sin cuenta antes no entraba a NINGUNA rama de este if: no
        // lanzaba, no llegaba al catch de abajo, desaparecía en silencio sin
        // entrada en el libro mayor NI audit log. Esta rama es para datos
        // históricos y para que un hueco futuro quede visible en vez de mudo.
        await logAuditEvent({
          actorUserId: input.createdByUserId,
          module: "treasury",
          action: "TREASURY_ENTRY_SKIPPED_NO_ACCOUNT",
          entityType: "PaymentTender",
          entityId: tender.id,
          metadataJson: { method: tender.method, amount: Number(tender.amount) },
        });
      }
      // CASH_OR_OTHER: ninguna entrada — el efectivo vive en CashSession (§1/§3).
    } catch (error) {
      await logAuditEvent({
        actorUserId: input.createdByUserId,
        module: "treasury",
        action: "TREASURY_ENTRY_WRITE_FAILED",
        entityType: "PaymentTender",
        entityId: tender.id,
        metadataJson: { method: tender.method, bankAccountId: tender.bankAccountId ?? null, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }
}

/**
 * Reparte un monto a revertir entre las entradas IN de una orden, en orden.
 * Sin `amount` revierte todas completas (anulación); con `amount` corta al
 * llegar (devolución parcial). Puro, para probarse sin BD.
 */
export function allocateTenderReversal(
  entries: Array<{ accountId: string; amount: number }>,
  amount?: number,
): Array<{ accountId: string; amount: number }> {
  let remaining = amount ?? Number.POSITIVE_INFINITY;
  const out: Array<{ accountId: string; amount: number }> = [];
  for (const entry of entries) {
    if (remaining <= 0) break;
    const take = Math.min(entry.amount, remaining);
    if (take > 0) out.push({ accountId: entry.accountId, amount: take });
    remaining -= take;
  }
  return out;
}

/**
 * Contraparte de recordSaleTenderEntriesTx al anular o devolver: lo que
 * entró por TRANSFER/CARD de esos pagos sale de la misma cuenta (OUT,
 * RECONCILIATION, reference = número de orden). Antes la anulación solo
 * marcaba el Payment VOIDED y el saldo del banco se quedaba con la venta.
 * Igual que la entrada, nunca tumba la operación: si algo falla, audit y sigue.
 */
export async function reverseSaleTenderEntriesTx(
  tx: Prisma.TransactionClient,
  input: {
    paymentIds: string[];
    orderNumber: string;
    /** Sin monto = anulación completa; con monto = devolución parcial. */
    amount?: number;
    /** Solo entradas de este método (devolución por TRANSFER o CARD). */
    method?: "TRANSFER" | "CARD";
    occurredAt: Date;
    createdByUserId: string;
    notes: string;
  },
) {
  if (input.paymentIds.length === 0) return;
  try {
    const tenders = await tx.paymentTender.findMany({ where: { paymentId: { in: input.paymentIds } }, select: { id: true } });
    const entryTypes: TreasuryEntryType[] = input.method === "TRANSFER" ? ["SALE_TRANSFER"] : input.method === "CARD" ? ["SALE_CARD"] : ["SALE_TRANSFER", "SALE_CARD"];
    const [entries, reversed] = await Promise.all([
      tx.treasuryEntry.findMany({
        where: { paymentTenderId: { in: tenders.map((t) => t.id) }, direction: "IN", entryType: { in: entryTypes } },
        select: { accountId: true, amount: true },
        orderBy: { occurredAt: "asc" },
      }),
      // Una devolución parcial previa ya sacó parte: la anulación solo revierte el resto.
      tx.treasuryEntry.aggregate({
        where: { reference: input.orderNumber, direction: "OUT", entryType: "RECONCILIATION" },
        _sum: { amount: true },
      }),
    ]);
    const totalIn = entries.reduce((sum, e) => sum + Number(e.amount), 0);
    const alreadyOut = Number(reversed._sum.amount ?? 0);
    const amount = Math.min(input.amount ?? totalIn, totalIn - alreadyOut);
    if (entries.length === 0 || amount <= 0) {
      if (input.amount) {
        await logAuditEvent({
          actorUserId: input.createdByUserId,
          module: "treasury",
          action: "TREASURY_REVERSAL_SKIPPED_NO_ENTRY",
          entityType: "SaleOrder",
          entityId: input.orderNumber,
          metadataJson: { method: input.method ?? null, amount: input.amount },
        });
      }
      return;
    }
    for (const part of allocateTenderReversal(entries.map((e) => ({ accountId: e.accountId, amount: Number(e.amount) })), amount)) {
      await createTreasuryEntryTx(tx, {
        accountId: part.accountId,
        direction: "OUT",
        amount: part.amount,
        entryType: "RECONCILIATION",
        counterpartyType: "CUSTOMER",
        occurredAt: input.occurredAt,
        reference: input.orderNumber,
        notes: input.notes,
        createdByUserId: input.createdByUserId,
      });
    }
  } catch (error) {
    await logAuditEvent({
      actorUserId: input.createdByUserId,
      module: "treasury",
      action: "TREASURY_ENTRY_WRITE_FAILED",
      entityType: "SaleOrder",
      entityId: input.orderNumber,
      metadataJson: { reversal: true, error: error instanceof Error ? error.message : String(error) },
    });
  }
}

// ─── Depósitos confirmados (§3, §7 pruebas 6-7) ───────────────────────────

/**
 * Confirma un depósito resolviendo una custodia ESPECÍFICA — de dónde salió
 * la plata (prompt-libro-mayor-tesoreria.md §3, §6.4, §7 pruebas 6-7). Si
 * el monto confirmado es menor al que hay en esa custodia, el resto se
 * queda ahí: no se ajusta solo. Escribe las dos patas (OUT custodia + IN
 * banco) con el mismo transferId.
 */
export type ConfirmBankDepositInput = {
  custodyAccountId: string;
  bankAccountId: string;
  branchId: string;
  amount: number;
  confirmedByUserId: string;
  referenceNumber?: string | null;
  notes?: string | null;
};

export async function confirmBankDeposit(input: ConfirmBankDepositInput) {
  if (input.amount <= 0) throw new Error("INVALID_DEPOSIT_AMOUNT: el monto depositado debe ser mayor que 0");

  // prompt-vigilancia-deposito-bancario.md — MISMA fuente que la tolerancia
  // de caja (operations/cash-tolerance-config.ts, sin tocarla): se resuelve
  // ACÁ, antes de abrir la transacción, porque ese módulo no acepta un `tx`
  // inyectable (siempre lee del singleton `prisma`) — resolverla afuera deja
  // a confirmBankDepositTx recibiendo un número plano y sigue siendo
  // testeable con un tx en memoria, sin depender de systemSetting real.
  const toleranceConfig = await getCashToleranceConfig();
  const toleranceAmount = resolveCashToleranceForBranch(toleranceConfig, input.branchId);

  return prisma.$transaction((tx) => confirmBankDepositTx(tx, input, toleranceAmount));
}

/**
 * El cuerpo transaccional de confirmBankDeposit, separado del wrapper (que
 * resuelve la tolerancia de sucursal arriba) para poder probarlo con un tx
 * en memoria — mismo patrón que createOpeningBalanceTx/upsertBranchSettingTx.
 */
export async function confirmBankDepositTx(
  tx: Prisma.TransactionClient,
  input: ConfirmBankDepositInput,
  toleranceAmount: number,
) {
  // prompt-tesoreria-depositos.md Fase 1 (fix Bug 1) — lock de fila ANTES de
  // leer el saldo: sin esto, dos confirmaciones concurrentes sobre la misma
  // custodia podían leer el mismo balance y pasar las dos el guard de abajo
  // (el propio comentario de getTreasuryAccountBalanceTx ya advertía este
  // riesgo). Mismo patrón que confirmCardSettlementTx/confirmCustodyReceiptTx.
  await tx.$queryRaw`SELECT id FROM "TreasuryAccount" WHERE id = ${input.custodyAccountId} FOR UPDATE`;

  const custodyBalance = await getTreasuryAccountBalanceTx(tx, input.custodyAccountId);
  if (input.amount > custodyBalance.balance + 0.01) {
    throw new Error(`VALIDATION_ERROR: el monto confirmado (C$${input.amount}) supera lo que hay en custodia (C$${custodyBalance.balance})`);
  }

  // La intención declarada por quien despachó (A.6) — resuelta acá, del
  // lado servidor, no confiando en lo que mande el cliente: la última
  // DEPOSIT_DISPATCH de esta custodia es el prefill que ya vio Master en
  // pantalla. Si eligió otra cuenta, la plata puede haber terminado ahí
  // por una razón real — no se bloquea, pero la diferencia queda anotada.
  const latestDispatch = await tx.treasuryEntry.findFirst({
    where: { accountId: input.custodyAccountId, entryType: "DEPOSIT_DISPATCH" },
    orderBy: { occurredAt: "desc" },
    select: { intendedBankAccountId: true },
  });
  const intendedBankAccountId = latestDispatch?.intendedBankAccountId ?? null;

  // prompt-tesoreria-depositos.md Fase 2 (Bug 2) — antes no validaba nada:
  // se podía confirmar un depósito de efectivo en córdobas contra una
  // cuenta en dólares (o inactiva, o no bancaria) sin que nada lo impidiera.
  await assertCashDepositTargetTx(tx, input.bankAccountId);
  await assertNoDuplicateBankDepositTx(tx, input.bankAccountId, input.referenceNumber);

  const deposit = await tx.bankDeposit.create({
    data: {
      bankAccountId: input.bankAccountId,
      branchId: input.branchId,
      amount: input.amount,
      confirmedByUserId: input.confirmedByUserId,
      referenceNumber: input.referenceNumber ?? null,
      notes: input.notes ?? null,
    },
    // prompt-vigilancia-deposito-bancario.md — nombres para el texto de la
    // decisión de Brain más abajo (BrainDecision no tiene relación propia a
    // TreasuryAccount/User, así que el nombre se hornea en title/description
    // en el momento — mismo criterio que auto-close-service.ts, que arma su
    // texto con locked.physicalCashBox.branch.name en vez de dejarlo para
    // que el frontend lo resuelva). Un solo include en el create, no dos
    // findUnique aparte.
    include: {
      bankAccount: { select: { bankName: true, accountAlias: true } },
      confirmedBy: { select: { fullName: true, username: true } },
    },
  });

  const { transferId } = await createInternalTransferTx(tx, {
    fromAccountId: input.custodyAccountId,
    toAccountId: input.bankAccountId,
    fromAmount: input.amount,
    entryType: "DEPOSIT_CONFIRMED",
    counterpartyType: "INTERNAL",
    occurredAt: new Date(),
    bankDepositId: deposit.id,
    reference: input.referenceNumber ?? null,
    notes: input.notes ?? null,
    createdByUserId: input.confirmedByUserId,
  });

  const remainder = round2(custodyBalance.balance - input.amount);
  const bankAccountMismatch = intendedBankAccountId !== null && intendedBankAccountId !== input.bankAccountId;
  await logAuditEvent({
    actorUserId: input.confirmedByUserId,
    branchId: input.branchId,
    module: "treasury",
    action: "BANK_DEPOSIT_CONFIRMED",
    entityType: "BankDeposit",
    entityId: deposit.id,
    metadataJson: {
      custodyAccountId: input.custodyAccountId,
      bankAccountId: input.bankAccountId,
      intendedBankAccountId,
      bankAccountMismatch,
      amountConfirmed: input.amount,
      custodyBalanceBefore: custodyBalance.balance,
      remainderInCustody: remainder,
      transferId,
      discrepant: remainder > 0.01,
    },
  });

  const bankLabel = deposit.bankAccount
    ? `${deposit.bankAccount.bankName} (${deposit.bankAccount.accountAlias})`
    : "el banco";
  const confirmedByLabel = deposit.confirmedBy?.fullName ?? deposit.confirmedBy?.username ?? "un usuario";

  // prompt-vigilancia-deposito-bancario.md — cerrar el hueco real: antes
  // "discrepant"/"remainderInCustody" (arriba) solo quedaban en el
  // metadataJson de este AuditLog, que nadie revisa proactivamente. Con el
  // remanente por encima de la tolerancia de la sucursal, se crea la
  // decisión de Brain EN LA MISMA TRANSACCIÓN — no se espera al próximo
  // runBrainScan (que puede tardar horas y ni siquiera escanea depósitos).
  if (remainder > toleranceAmount) {
    // Mismo criterio de escalado que el resto de cash-detector.ts para
    // hechos de caja/custodia ya confirmados (ver REVIEW_CASH_SESSION,
    // RECALCULATE_CASH_SESSION): umbral binario, nunca por debajo de HIGH.
    // 2× la tolerancia configurada — mismo múltiplo "deliberadamente grueso"
    // que evaluateBranchCostAgainstReference (pricing-detector.ts) usa para
    // separar "pasó el límite" de "esto es un problema real".
    const severity: BrainDecisionSeverity = remainder > toleranceAmount * 2
      ? BrainDecisionSeverity.CRITICAL
      : BrainDecisionSeverity.HIGH;

    await raiseCashDiscrepancy(tx, {
      category: BrainDecisionCategory.CASH,
      severity,
      title: `Depósito corto: ${bankLabel}`,
      description: `Depósito de C$${input.amount.toFixed(2)} en ${bankLabel} quedó C$${remainder.toFixed(2)} corto de lo que había en custodia (C$${custodyBalance.balance.toFixed(2)}) — confirmado por ${confirmedByLabel}.`,
      recommendation: "Confirmar con quien hizo el depósito si el resto sigue en custodia, se depositó por otra vía, o hay que investigar la diferencia.",
      branchId: input.branchId,
      impactAmount: remainder,
      proposedActionType: "REVIEW_BANK_DEPOSIT_SHORTFALL",
      evidenceJson: {
        custodyAccountId: input.custodyAccountId,
        bankAccountId: input.bankAccountId,
        branchId: input.branchId,
        amountConfirmed: input.amount,
        custodyBalanceBefore: custodyBalance.balance,
        remainder,
        confirmedByUserId: input.confirmedByUserId,
        referenceNumber: input.referenceNumber ?? null,
        toleranceAmount,
      },
      sourceJson: {
        module: "treasury",
        detector: "confirmBankDeposit",
        referenceType: "BankDeposit",
        referenceId: deposit.id,
      },
      fingerprintParts: ["treasury", "bank-deposit-shortfall", deposit.id],
    });
  }

  // PASO 1 (prompt-vigilancia-tesoreria-generalizacion.md) — el otro lado
  // que quedó a medias: bankAccountMismatch (arriba) también solo vivía en
  // el AuditLog. A diferencia de la plata faltante, acá la plata SÍ llegó
  // — solo que a otra cuenta — así que es una anomalía a revisar, no
  // necesariamente una pérdida: severity MEDIUM, y puede pasar junto con
  // el shortfall de arriba (son dos hechos independientes del mismo
  // depósito, cada uno con su propio fingerprint) o solo, sin remanente.
  if (bankAccountMismatch) {
    const intendedAccount = await tx.treasuryAccount.findUnique({
      where: { id: intendedBankAccountId! },
      select: { bankName: true, accountAlias: true },
    });
    const intendedLabel = intendedAccount ? `${intendedAccount.bankName} (${intendedAccount.accountAlias})` : "otra cuenta";

    await raiseCashDiscrepancy(tx, {
      category: BrainDecisionCategory.CASH,
      severity: BrainDecisionSeverity.MEDIUM,
      title: `Depósito en cuenta distinta a la declarada: ${bankLabel}`,
      description: `El depósito se había declarado para ${intendedLabel} (el último envío a depositar de esta custodia) pero se confirmó en ${bankLabel} — confirmado por ${confirmedByLabel}.`,
      recommendation: "Confirmar si la plata terminó en la cuenta correcta por una razón válida (banco cerrado, cambio de destino) o si fue un error al confirmar.",
      branchId: input.branchId,
      impactAmount: input.amount,
      proposedActionType: "REVIEW_BANK_DEPOSIT_ACCOUNT_MISMATCH",
      evidenceJson: {
        custodyAccountId: input.custodyAccountId,
        intendedBankAccountId,
        actualBankAccountId: input.bankAccountId,
        amountConfirmed: input.amount,
        branchId: input.branchId,
        confirmedByUserId: input.confirmedByUserId,
        referenceNumber: input.referenceNumber ?? null,
      },
      sourceJson: {
        module: "treasury",
        detector: "confirmBankDeposit",
        referenceType: "BankDeposit",
        referenceId: deposit.id,
      },
      fingerprintParts: ["treasury", "bank-deposit-account-mismatch", deposit.id],
    });
  }

  return { deposit, transferId, remainderInCustody: remainder };
}

// ─── Anular depósito / ajustar custodia (prompt-tesoreria-depositos.md Fase 3) ──
//
// Corregir lo que el Bug 1 ya infló: no existía forma de revertir un
// BankDeposit. Anular no borra nada del libro mayor — marca el depósito y
// devuelve el monto del banco a la custodia de donde salió (RECONCILIATION,
// mismo entryType/counterpartyType que ya usa voidRetainedCashExpense para
// "esto nunca debió contar"). El corte de getAccumulatedRetainedTx NO se
// mueve: esta plata ya estaba fuera del acumulado desde que se despachó.

export type VoidBankDepositInput = {
  bankDepositId: string;
  reason: string;
  actorUserId: string;
};

/**
 * El cuerpo transaccional de voidBankDeposit (abajo), separado del wrapper
 * para poder probarlo con un tx en memoria — mismo patrón que
 * confirmBankDepositTx/depositBranchCashDirectTx.
 *
 * prompt-tesoreria-sin-transito.md Fase 1.4 — un depósito CUSTODY (el
 * clásico) se revierte igual que siempre: banco → la cuenta de donde salió,
 * sin más. Un depósito DIRECT_FROM_RETAINED que pasó por la caja fuerte
 * (SAFE) también — ahí sí se queda, la SAFE guarda retenido real. Pero uno
 * que pasó por custodia (sin SAFE, saldo neto cero por diseño — 1.3) NO
 * puede quedar con saldo después de anular: eso reintroduciría el
 * remanente "en tránsito" que 1.3 eliminó. Ese caso necesita un segundo
 * paso — drenar la custodia de nuevo (RECONCILIATION OUT, como el ajuste
 * de custodia) — para volver a neto cero. Con voidedAt marcado, 1.2 deja de
 * restar este depósito del acumulado: la sucursal lo recupera sola, sin
 * necesitar un RetainedCashAdjustment.
 */
export async function voidBankDepositTx(tx: Prisma.TransactionClient, input: VoidBankDepositInput) {
  const reason = input.reason.trim();
  if (reason.length < 10) {
    throw new Error("VALIDATION_ERROR: el motivo de la anulación debe tener al menos 10 caracteres");
  }

  // Lock de fila: serializa anulaciones concurrentes del mismo depósito
  // antes de leer si ya está anulado — mismo patrón que el resto del módulo.
  await tx.$queryRaw`SELECT id FROM "BankDeposit" WHERE id = ${input.bankDepositId} FOR UPDATE`;

  const deposit = await tx.bankDeposit.findUniqueOrThrow({ where: { id: input.bankDepositId } });
  if (deposit.voidedAt !== null) {
    throw new Error("BANK_DEPOSIT_ALREADY_VOIDED");
  }

  // De qué cuenta salió: la pata DEPOSIT_CONFIRMED OUT de este mismo
  // depósito (dos filas comparten bankDepositId — ver el comentario del
  // modelo BankDeposit). Sin esa pata (dato imposible salvo corrupción),
  // no hay a dónde devolver la plata. Puede ser una CUSTODY o, en el camino
  // sin custodia de un depósito directo (1.3), una SAFE.
  const confirmedOut = await tx.treasuryEntry.findFirst({
    where: { bankDepositId: input.bankDepositId, entryType: "DEPOSIT_CONFIRMED", direction: "OUT" },
    select: { accountId: true },
  });
  if (!confirmedOut) {
    throw new Error("VALIDATION_ERROR: no se encontró la cuenta de origen de este depósito");
  }
  const sourceAccount = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: confirmedOut.accountId }, select: { type: true } });

  const amount = Number(deposit.amount);
  const bankBalanceBefore = await getTreasuryAccountBalanceTx(tx, deposit.bankAccountId);
  // El saldo del banco es "esperado", no real (Hammer no se conecta al
  // banco) — anular un depósito inflado es justamente bajarlo. Si el saldo
  // ya no alcanza, se permite igual (nunca se bloquea), y queda anotado en
  // el audit log para que quede visible, no oculto.
  const bankBalanceWentNegative = round2(bankBalanceBefore.balance - amount) < 0;

  const { transferId } = await createInternalTransferTx(tx, {
    fromAccountId: deposit.bankAccountId,
    toAccountId: confirmedOut.accountId,
    fromAmount: amount,
    entryType: "RECONCILIATION",
    counterpartyType: "ADJUSTMENT",
    bankDepositId: deposit.id,
    notes: `Anulación de depósito: ${reason}`,
    createdByUserId: input.actorUserId,
  });

  let custodyDrainEntryId: string | null = null;
  if (deposit.source === "DIRECT_FROM_RETAINED" && sourceAccount.type === "CUSTODY") {
    const drainEntry = await createTreasuryEntryTx(tx, {
      accountId: confirmedOut.accountId,
      direction: "OUT",
      amount,
      entryType: "RECONCILIATION",
      counterpartyType: "ADJUSTMENT",
      bankDepositId: deposit.id,
      notes: `Anulación de depósito directo (vuelve al acumulado, no a custodia): ${reason}`,
      createdByUserId: input.actorUserId,
    });
    custodyDrainEntryId = drainEntry.id;
  }

  const updated = await tx.bankDeposit.update({
    where: { id: deposit.id },
    data: { voidedAt: new Date(), voidedByUserId: input.actorUserId, voidReason: reason },
  });

  return {
    deposit: updated,
    transferId,
    custodyAccountId: confirmedOut.accountId,
    amount,
    bankBalanceBefore: bankBalanceBefore.balance,
    bankBalanceWentNegative,
    custodyDrainEntryId,
  };
}

/**
 * Anula un BankDeposit: el monto vuelve del banco a la custodia de origen,
 * el depósito queda marcado (no borrado), y deja de contar en getDepositSummary
 * y en cualquier listado (§3.3). Si la plata era real, Master la vuelve a
 * confirmar a la cuenta correcta con el flujo de siempre; si era fantasma
 * (el caso del Bug 1), se da de baja con adjustCustodyBalance.
 */
export async function voidBankDeposit(input: VoidBankDepositInput) {
  const result = await prisma.$transaction((tx) => voidBankDepositTx(tx, input));

  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: result.deposit.branchId,
    module: "treasury",
    action: "BANK_DEPOSIT_VOIDED",
    entityType: "BankDeposit",
    entityId: result.deposit.id,
    metadataJson: {
      bankDepositId: result.deposit.id,
      bankAccountId: result.deposit.bankAccountId,
      custodyAccountId: result.custodyAccountId,
      amount: result.amount,
      reason: result.deposit.voidReason,
      transferId: result.transferId,
      bankBalanceBeforeVoid: result.bankBalanceBefore,
      bankBalanceWentNegative: result.bankBalanceWentNegative,
      // prompt-tesoreria-sin-transito.md Fase 1.4 — poblado solo cuando el
      // depósito directo pasó por custodia (no SAFE): la segunda pata que
      // la devuelve a neto cero.
      custodyDrainEntryId: result.custodyDrainEntryId,
    },
  });

  return { deposit: result.deposit, transferId: result.transferId, custodyAccountId: result.custodyAccountId };
}

export type AdjustCustodyBalanceInput = {
  custodyAccountId: string;
  amount: number;
  reason: string;
  actorUserId: string;
};

/**
 * El cuerpo transaccional de adjustCustodyBalance (abajo) — mismo patrón
 * de separación que el resto del módulo.
 */
export async function adjustCustodyBalanceTx(tx: Prisma.TransactionClient, input: AdjustCustodyBalanceInput) {
  if (input.amount <= 0) {
    throw new Error("VALIDATION_ERROR: el monto del ajuste debe ser mayor que 0");
  }
  const reason = input.reason.trim();
  if (reason.length < 10) {
    throw new Error("VALIDATION_ERROR: el motivo del ajuste debe tener al menos 10 caracteres");
  }

  // Lock de fila: serializa ajustes concurrentes sobre la misma custodia
  // antes de leer el saldo — mismo patrón que confirmBankDepositTx.
  await tx.$queryRaw`SELECT id FROM "TreasuryAccount" WHERE id = ${input.custodyAccountId} FOR UPDATE`;

  const account = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.custodyAccountId } });
  if (account.type !== "CUSTODY") {
    throw new Error("VALIDATION_ERROR: el ajuste de saldo solo aplica a cuentas de custodia");
  }

  const balance = await getTreasuryAccountBalanceTx(tx, input.custodyAccountId);
  if (input.amount > balance.balance + 0.01) {
    throw new Error(`VALIDATION_ERROR: el monto del ajuste (C$${input.amount}) supera el saldo de la custodia (C$${balance.balance})`);
  }

  const entry = await createTreasuryEntryTx(tx, {
    accountId: input.custodyAccountId,
    direction: "OUT",
    amount: input.amount,
    entryType: "RECONCILIATION",
    counterpartyType: "ADJUSTMENT",
    notes: `Ajuste de custodia: ${reason}`,
    createdByUserId: input.actorUserId,
  });

  return { entryId: entry.id, balanceBefore: balance.balance, branchId: account.branchId };
}

/**
 * Da de baja efectivo que nunca existió de verdad en una custodia (el caso
 * fantasma del Bug 1: un depósito directo repetido que dispatchó el mismo
 * acumulado más de una vez). Una sola entrada OUT — no hay a dónde
 * transferirlo, simplemente nunca estuvo.
 */
export async function adjustCustodyBalance(input: AdjustCustodyBalanceInput) {
  const result = await prisma.$transaction((tx) => adjustCustodyBalanceTx(tx, input));

  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: result.branchId ?? undefined,
    module: "treasury",
    action: "CUSTODY_BALANCE_ADJUSTED",
    entityType: "TreasuryAccount",
    entityId: input.custodyAccountId,
    metadataJson: {
      custodyAccountId: input.custodyAccountId,
      amount: input.amount,
      reason: input.reason.trim(),
      balanceBefore: result.balanceBefore,
      entryId: result.entryId,
    },
  });

  return { entryId: result.entryId };
}

export type ReturnCustodyToRetainedInput = {
  custodyAccountId: string;
  branchId: string;
  amount: number;
  reason: string;
  actorUserId: string;
};

/**
 * prompt-tesoreria-sin-transito.md Fase 1.5 — limpia lo que ya quedó "en
 * tránsito" por depósitos directos legacy (antes de esta fase, el depósito
 * directo despachaba el acumulado completo a la custodia de Master — ver
 * depositBranchCashDirectTx). El monto sale de la custodia (RECONCILIATION
 * OUT, igual que adjustCustodyBalanceTx — no hay a dónde transferirlo, esa
 * plata nunca dejó la sucursal de verdad) y entra de nuevo al acumulado vía
 * un RetainedCashAdjustment positivo, que getAccumulatedRetainedTx (1.2) ya
 * suma. `branchId` es obligatorio y explícito — una custodia legacy de
 * Master puede tener plata de varias sucursales mezclada, así que no se
 * infiere de la cuenta.
 */
export async function returnCustodyToRetainedTx(tx: Prisma.TransactionClient, input: ReturnCustodyToRetainedInput) {
  if (input.amount <= 0) {
    throw new Error("VALIDATION_ERROR: el monto debe ser mayor que 0");
  }
  const reason = input.reason.trim();
  if (reason.length < 10) {
    throw new Error("VALIDATION_ERROR: el motivo debe tener al menos 10 caracteres");
  }

  // Lock de fila: mismo patrón que adjustCustodyBalanceTx.
  await tx.$queryRaw`SELECT id FROM "TreasuryAccount" WHERE id = ${input.custodyAccountId} FOR UPDATE`;

  const account = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.custodyAccountId } });
  if (account.type !== "CUSTODY") {
    throw new Error("VALIDATION_ERROR: solo aplica a cuentas de custodia");
  }

  const balance = await getTreasuryAccountBalanceTx(tx, input.custodyAccountId);
  if (input.amount > balance.balance + 0.01) {
    throw new Error(`VALIDATION_ERROR: el monto (C$${input.amount}) supera el saldo de la custodia (C$${balance.balance})`);
  }

  const entry = await createTreasuryEntryTx(tx, {
    accountId: input.custodyAccountId,
    direction: "OUT",
    amount: input.amount,
    entryType: "RECONCILIATION",
    counterpartyType: "ADJUSTMENT",
    notes: `Devuelto al acumulado de sucursal: ${reason}`,
    createdByUserId: input.actorUserId,
  });

  const adjustment = await tx.retainedCashAdjustment.create({
    data: {
      branchId: input.branchId,
      amount: input.amount,
      reason,
      custodyAccountId: input.custodyAccountId,
      createdByUserId: input.actorUserId,
    },
  });

  return { entryId: entry.id, adjustmentId: adjustment.id, balanceBefore: balance.balance };
}

/**
 * Pedido pagado con el efectivo retenido de la sucursal (caja fuerte). Inverso de
 * returnCustodyToRetainedTx: el monto sale del acumulado (RetainedCashAdjustment
 * negativo), entra a la custodia (RECONCILIATION IN) y sale de ella como pago del
 * pedido (recordAccountPaymentTx, que valida el saldo del pedido). La custodia
 * queda igual; el acumulado baja.
 */
export async function payPurchaseOrderFromRetainedTx(tx: Prisma.TransactionClient, input: {
  branchId: string;
  custodyAccountId: string;
  purchaseOrderId: string;
  amount: number;
  notes?: string | null;
  actorUserId: string;
}) {
  if (input.amount <= 0) throw new Error("VALIDATION_ERROR: el monto debe ser mayor que 0");
  // Mismo lock que el depósito directo: serializa lo que sale del acumulado de la sucursal.
  await tx.$queryRaw`SELECT id FROM "Branch" WHERE id = ${input.branchId} FOR UPDATE`;
  const account = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.custodyAccountId }, select: { type: true, branchId: true } });
  if (account.type !== "CUSTODY" || account.branchId !== input.branchId) {
    throw new Error("VALIDATION_ERROR: la custodia no es de esta sucursal");
  }
  const { accumulatedAmount } = await getAccumulatedRetainedTx(tx, input.branchId);
  if (round2(input.amount - accumulatedAmount) > 0) {
    throw new Error(`VALIDATION_ERROR: el pago (C${input.amount}) supera el efectivo retenido de la sucursal (C${accumulatedAmount})`);
  }
  const po = await tx.purchaseOrder.findUnique({ where: { id: input.purchaseOrderId }, select: { orderNumber: true, supplierNameSnapshot: true } });
  if (!po) throw new Error("VALIDATION_ERROR: la orden de compra no existe");
  const reason = `Pago del pedido ${po.orderNumber} con efectivo retenido`;
  const adjustment = await tx.retainedCashAdjustment.create({
    data: { branchId: input.branchId, amount: -round2(input.amount), reason, custodyAccountId: input.custodyAccountId, createdByUserId: input.actorUserId },
  });
  await createTreasuryEntryTx(tx, {
    accountId: input.custodyAccountId,
    direction: "IN",
    amount: round2(input.amount),
    entryType: "RECONCILIATION",
    counterpartyType: "INTERNAL",
    notes: `Sale del acumulado de sucursal: ${reason}`,
    createdByUserId: input.actorUserId,
  });
  const payment = await recordAccountPaymentTx(tx, {
    accountId: input.custodyAccountId,
    amount: input.amount,
    entryType: "SUPPLIER_PAYMENT",
    counterpartyType: "SUPPLIER",
    counterpartyName: po.supplierNameSnapshot ?? null,
    purchaseOrderId: input.purchaseOrderId,
    notes: input.notes ?? reason,
    createdByUserId: input.actorUserId,
  });
  return { adjustmentId: adjustment.id, paymentEntryId: payment.id };
}

export async function returnCustodyToRetained(input: ReturnCustodyToRetainedInput) {
  const result = await prisma.$transaction((tx) => returnCustodyToRetainedTx(tx, input));

  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: input.branchId,
    module: "treasury",
    action: "CUSTODY_RETURNED_TO_RETAINED",
    entityType: "TreasuryAccount",
    entityId: input.custodyAccountId,
    metadataJson: {
      custodyAccountId: input.custodyAccountId,
      branchId: input.branchId,
      amount: input.amount,
      reason: input.reason.trim(),
      balanceBefore: result.balanceBefore,
      entryId: result.entryId,
      adjustmentId: result.adjustmentId,
    },
  });

  return { entryId: result.entryId, adjustmentId: result.adjustmentId };
}

// ─── Liquidación de tarjeta (prompt-tesoreria-cerrar-circuito.md H-1) ─────
//
// recordSaleTenderEntriesTx manda cada tender CARD a SETTLEMENT-CENTRAL como
// IN SALE_CARD — ese saldo crecía para siempre porque nada lo sacaba: el
// adquirente cobra comisión y liquida el neto a una cuenta bancaria real
// unos días después, y eso no tenía escritura. CARD_SETTLEMENT/CARD_FEE ya
// existían en el enum (y en el frontend) sin ningún código que los generara.

export type ConfirmCardSettlementInput = {
  settlementAccountId: string;
  bankAccountId: string;
  /** Lo que el adquirente liquida ANTES de su comisión — el saldo que sale de SETTLEMENT. */
  grossAmount: number;
  /** Comisión del adquirente. 0 = liquidación sin comisión (poco común, pero válida). */
  feeAmount?: number;
  /** % de comisión usado. Si viene, queda guardado en la cuenta por liquidar para proponerlo la próxima vez. */
  feePercent?: number;
  settledAt?: Date;
  referenceNumber?: string | null;
  notes?: string | null;
  confirmedByUserId: string;
};

/**
 * Confirma que el adquirente liquidó — mismo patrón que confirmBankDepositTx:
 * lock de fila antes de leer el saldo, guard de que lo confirmado no supere
 * lo que hay, dos patas con el mismo transferId (SETTLEMENT OUT / BANCO IN)
 * vía createInternalTransferTx (fromAmount=bruto, toAmount=neto — igual que
 * una conversión de moneda, aunque acá la "conversión" es la comisión
 * descontada). La comisión es una TERCERA fila, SIN transferId: no se
 * transfiere a ningún lado, sale del sistema como gasto financiero.
 */
export async function confirmCardSettlementTx(tx: Prisma.TransactionClient, input: ConfirmCardSettlementInput) {
  if (input.grossAmount <= 0) throw new Error("VALIDATION_ERROR: el monto bruto liquidado debe ser mayor que 0");
  const feeAmount = round2(input.feeAmount ?? 0);
  if (feeAmount < 0) throw new Error("VALIDATION_ERROR: la comisión no puede ser negativa");
  if (feeAmount >= input.grossAmount) throw new Error("VALIDATION_ERROR: la comisión no puede ser mayor o igual al monto bruto liquidado");

  const [settlementAccount, bankAccount] = await Promise.all([
    tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.settlementAccountId }, select: { type: true, currencyCode: true } }),
    tx.treasuryAccount.findUniqueOrThrow({ where: { id: input.bankAccountId }, select: { type: true, currencyCode: true, isActive: true } }),
  ]);
  if (settlementAccount.type !== "SETTLEMENT") {
    throw new Error("VALIDATION_ERROR: la cuenta de origen debe ser de tipo SETTLEMENT");
  }
  if (bankAccount.type !== "BANK") {
    throw new Error("VALIDATION_ERROR: la cuenta destino debe ser una cuenta bancaria");
  }
  if (!bankAccount.isActive) {
    throw new Error("VALIDATION_ERROR: la cuenta destino está inactiva");
  }
  // prompt-tesoreria-depositos.md Fase 2 — createInternalTransferTx exige
  // toAmount cuando las monedas difieren (invariante 4), y esta función
  // SIEMPRE manda netAmount explícito: eso sorteaba el guard de moneda
  // distinta, así que una liquidación en córdobas podía acreditarse en una
  // cuenta en dólares sin ningún tipo de cambio real — el mismo monto
  // numérico tratado como si fuera otra moneda. No es "solo córdobas": es
  // la MISMA moneda que la cuenta de liquidación (SETTLEMENT-CENTRAL es NIO
  // hoy, pero la regla no depende de ese hecho).
  if (bankAccount.currencyCode !== settlementAccount.currencyCode) {
    throw new Error(
      `VALIDATION_ERROR: la cuenta destino es en ${bankAccount.currencyCode} y la liquidación es en ${settlementAccount.currencyCode} — sin tipo de cambio, la cuenta destino tiene que ser de la misma moneda`,
    );
  }

  // Lock de fila: serializa liquidaciones concurrentes sobre la misma cuenta
  // SETTLEMENT antes de leer el saldo — mismo patrón que
  // recordAccountPaymentTx/recordRetainedCashExpenseTx.
  await tx.$queryRaw`SELECT id FROM "TreasuryAccount" WHERE id = ${input.settlementAccountId} FOR UPDATE`;

  const settlementBalance = await getTreasuryAccountBalanceTx(tx, input.settlementAccountId);
  if (input.grossAmount > settlementBalance.balance + 0.01) {
    throw new Error(`VALIDATION_ERROR: el monto bruto a liquidar (C$${input.grossAmount}) supera lo que hay por liquidar (C$${settlementBalance.balance})`);
  }

  const netAmount = round2(input.grossAmount - feeAmount);
  const occurredAt = input.settledAt ?? new Date();

  const { transferId } = await createInternalTransferTx(tx, {
    fromAccountId: input.settlementAccountId,
    toAccountId: input.bankAccountId,
    // Sale el neto: la comisión sale aparte abajo (CARD_FEE). Con el bruto aquí la comisión se restaba dos veces.
    fromAmount: netAmount,
    toAmount: netAmount,
    entryType: "CARD_SETTLEMENT",
    counterpartyType: "ACQUIRER",
    occurredAt,
    reference: input.referenceNumber ?? null,
    notes: input.notes ?? null,
    createdByUserId: input.confirmedByUserId,
  });

  if (input.feePercent != null) {
    await tx.treasuryAccount.update({ where: { id: input.settlementAccountId }, data: { cardFeePercent: input.feePercent } });
  }

  let feeEntryId: string | null = null;
  if (feeAmount > 0) {
    const feeEntry = await createTreasuryEntryTx(tx, {
      accountId: input.settlementAccountId,
      direction: "OUT",
      amount: feeAmount,
      entryType: "CARD_FEE",
      counterpartyType: "ACQUIRER",
      occurredAt,
      reference: input.referenceNumber ?? null,
      notes: input.notes ?? null,
      createdByUserId: input.confirmedByUserId,
    });
    feeEntryId = feeEntry.id;
  }

  await logAuditEvent({
    actorUserId: input.confirmedByUserId,
    module: "treasury",
    action: "TREASURY_CARD_SETTLEMENT_CONFIRMED",
    entityType: "TreasuryAccount",
    entityId: input.settlementAccountId,
    metadataJson: {
      settlementAccountId: input.settlementAccountId,
      bankAccountId: input.bankAccountId,
      grossAmount: input.grossAmount,
      feeAmount,
      netAmount,
      transferId,
      feeEntryId,
      referenceNumber: input.referenceNumber ?? null,
    },
  });

  return { transferId, grossAmount: input.grossAmount, feeAmount, netAmount, feeEntryId };
}

export async function confirmCardSettlement(input: ConfirmCardSettlementInput) {
  return prisma.$transaction((tx) => confirmCardSettlementTx(tx, input));
}

type DirectDepositInput = {
  branchId: string;
  bankAccountId: string;
  amount: number;
  actorUserId: string;
  referenceNumber?: string | null;
  notes?: string | null;
};

/**
 * prompt-tesoreria-depositos.md Fase 2 (Bug 2) — una sola validación para
 * las 4 rutas que reciben efectivo FÍSICO en córdobas y necesitan una
 * cuenta bancaria destino: depósito directo, confirmación de depósito,
 * envío a custodia (DEPOSIT_DISPATCH) y declaración de destino al cierre.
 * Antes cada una tenía su propia versión (depositBranchCashDirectTx con 3
 * ifs, sendCashOutToCustodyTx con 2) o ninguna (confirmBankDepositTx y
 * declareCashDestination no validaban tipo/actividad/moneda de la cuenta
 * en absoluto — un depósito de efectivo en córdobas podía confirmarse o
 * declararse contra una cuenta en dólares sin que nada lo impidiera).
 * Devuelve la cuenta completa para que el caller no tenga que volver a
 * buscarla si necesita otro campo (p.ej. branchId en sendCashOutToCustodyTx).
 */
/**
 * La misma boleta en la misma cuenta ya fue depositada: un doble clic o
 * reintento de red creaba dos depósitos reales (lo de Rivas, 2026-12-01).
 * Sin boleta no hay cómo saberlo; ahí sigue valiendo solo el saldo de custodia.
 */
export async function assertNoDuplicateBankDepositTx(tx: Prisma.TransactionClient, bankAccountId: string, referenceNumber?: string | null) {
  const ref = referenceNumber?.trim();
  if (!ref) return;
  const existing = await tx.bankDeposit.findFirst({ where: { bankAccountId, referenceNumber: ref, voidedAt: null }, select: { id: true } });
  if (existing) {
    throw new Error(`CONFLICT: ya existe un depósito con la boleta ${ref} en esta cuenta; si es otro depósito, usá otra referencia`);
  }
}

export async function assertCashDepositTargetTx(tx: Prisma.TransactionClient, bankAccountId: string) {
  const account = await tx.treasuryAccount.findUniqueOrThrow({ where: { id: bankAccountId } });
  if (account.type !== "BANK") {
    throw new Error("VALIDATION_ERROR: la cuenta destino no es bancaria");
  }
  if (!account.isActive) {
    throw new Error("VALIDATION_ERROR: la cuenta destino está inactiva");
  }
  if (account.currencyCode !== "NIO") {
    throw new Error(
      `VALIDATION_ERROR: la cuenta ${account.bankName} · ${account.accountAlias} es en dólares; un depósito de efectivo en córdobas solo puede ir a una cuenta en córdobas`,
    );
  }
  return account;
}

/**
 * prompt-tesoreria-depositos.md Fase 1 (fix Bug 1) — el cuerpo transaccional
 * de depositBranchCashDirect (abajo), separado del wrapper para poder
 * probarlo con un tx en memoria (mismo patrón que recordAccountPaymentTx/
 * account-payment.test.ts). Recibe SOLO accumulatedAmount — ya no
 * pendingDeposit: ese número incluía cashInDrawerToday (la gaveta ABIERTA),
 * y el depósito directo no puede tocar esa plata (regla correcta: el
 * efectivo de una caja abierta solo sale por la sesión — sendCashOutToCustody
 * / Destino del efectivo —, que sí registra el CashMovement y baja el
 * esperado). El wrapper recalcula accumulatedAmount DENTRO de su propia
 * transacción, con la sucursal bloqueada (getAccumulatedRetainedTx,
 * cash-monitor.ts) — antes se resolvía afuera sin lock, así que dos
 * depósitos concurrentes pasaban los dos la validación.
 *
 * prompt-tesoreria-sin-transito.md Fase 1.3 (fix) — Tesorería es el punto
 * final: el retenido de una sucursal solo se DEPOSITA, nunca pasa a "en
 * tránsito". Antes se despachaba el ACUMULADO COMPLETO a la custodia de
 * Master (porque getLastDepositCutoff cortaba por tiempo, no por monto, y
 * despachar solo `amount` habría "limpiado" el resto del acumulado sin
 * depositarlo) — en un depósito parcial, la diferencia quedaba sentada en
 * la custodia de Master como remainderInCustody, mostrándose "en tránsito"
 * en la pantalla que se supone es el destino final. Con
 * source=DIRECT_FROM_RETAINED, getLastDepositCutoff ignora por completo
 * estos depósitos (ver cash-monitor.ts) — el corte ya no depende de
 * despachar el acumulado entero, así que acá solo se mueve `amount`, nunca
 * un remanente. Dos caminos, ninguno deja plata sentada:
 *   - con caja fuerte (SAFE) activa en la sucursal: SAFE → banco directo,
 *     un solo paso, sin custodia. Si el saldo de la SAFE no alcanza, se
 *     permite igual (histórico incompleto conocido — hallazgo lateral del
 *     doc) y queda anotado en el audit log.
 *   - sin SAFE: pasa por la custodia de Master, pero con saldo neto CERO —
 *     entra y sale en el mismo instante (mismo occurredAt en las dos
 *     patas), nunca queda ahí sentado ni un segundo lógico.
 */
export async function depositBranchCashDirectTx(
  tx: Prisma.TransactionClient,
  input: DirectDepositInput,
  accumulatedAmount: number,
) {
  if (input.amount > accumulatedAmount + 0.01) {
    throw new Error(
      `VALIDATION_ERROR: el monto supera el efectivo retenido de cierres anteriores (C$${accumulatedAmount}). El efectivo de la caja abierta se envía desde Destino del efectivo.`,
    );
  }

  await assertCashDepositTargetTx(tx, input.bankAccountId);
  await assertNoDuplicateBankDepositTx(tx, input.bankAccountId, input.referenceNumber);

  const deposit = await tx.bankDeposit.create({
    data: {
      bankAccountId: input.bankAccountId,
      branchId: input.branchId,
      amount: input.amount,
      confirmedByUserId: input.actorUserId,
      referenceNumber: input.referenceNumber ?? null,
      notes: input.notes ?? null,
      source: "DIRECT_FROM_RETAINED",
    },
  });

  const safe = await findSafeAccountForBranch(tx, input.branchId);
  let custodyAccountId: string | null = null;
  let safeBalanceBefore: number | null = null;
  let transferId: string;

  if (safe) {
    const safeBalance = await getTreasuryAccountBalanceTx(tx, safe.id);
    safeBalanceBefore = safeBalance.balance;
    const result = await createInternalTransferTx(tx, {
      fromAccountId: safe.id,
      toAccountId: input.bankAccountId,
      fromAmount: input.amount,
      entryType: "DEPOSIT_CONFIRMED",
      counterpartyType: "INTERNAL",
      bankDepositId: deposit.id,
      reference: input.referenceNumber ?? null,
      notes: input.notes ?? null,
      createdByUserId: input.actorUserId,
    });
    transferId = result.transferId;
  } else {
    const custody = await findOrCreateCustodyAccountTx(tx, { holderUserId: input.actorUserId, branchId: input.branchId });
    custodyAccountId = custody.id;
    // Mismo instante para las dos patas — entra y sale sin quedar sentado
    // ni un segundo lógico (ver el doc-comment de arriba).
    const occurredAt = new Date();
    await createTreasuryEntryTx(tx, {
      accountId: custody.id,
      direction: "IN",
      amount: input.amount,
      entryType: "DEPOSIT_DISPATCH",
      counterpartyType: "INTERNAL",
      bankDepositId: deposit.id,
      occurredAt,
      notes: "Depósito directo desde efectivo retenido de sucursal",
      createdByUserId: input.actorUserId,
    });
    const result = await createInternalTransferTx(tx, {
      fromAccountId: custody.id,
      toAccountId: input.bankAccountId,
      fromAmount: input.amount,
      entryType: "DEPOSIT_CONFIRMED",
      counterpartyType: "INTERNAL",
      bankDepositId: deposit.id,
      occurredAt,
      reference: input.referenceNumber ?? null,
      notes: input.notes ?? null,
      createdByUserId: input.actorUserId,
    });
    transferId = result.transferId;
  }

  return {
    deposit,
    transferId,
    custodyAccountId,
    safeBalanceBefore,
  };
}

/**
 * Depósito DIRECTO: el efectivo acumulado de la sucursal sale directo a una
 * cuenta bancaria en córdobas, sin pasar por "enviar a alguien y que Master
 * confirme después" (confirmBankDeposit, arriba). El tope (accumulatedAmount)
 * se recalcula DENTRO de la transacción, con la sucursal bloqueada (FOR
 * UPDATE) — antes se leía con getBranchCashPosition ANTES de abrir la
 * transacción y sin lock, así que dos requests simultáneos (dos pestañas, un
 * reintento de red) podían pasar los dos la validación contra el mismo
 * acumulado. Ver depositBranchCashDirectTx para el porqué del paso por
 * custodia con el acumulado completo.
 */
export async function depositBranchCashDirect(input: DirectDepositInput) {
  if (input.amount <= 0) throw new Error("INVALID_DEPOSIT_AMOUNT: el monto depositado debe ser mayor que 0");

  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Branch" WHERE id = ${input.branchId} FOR UPDATE`;
    const { accumulatedAmount } = await getAccumulatedRetainedTx(tx, input.branchId);
    const txResult = await depositBranchCashDirectTx(tx, input, accumulatedAmount);
    return { ...txResult, accumulatedBefore: accumulatedAmount };
  });

  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: input.branchId,
    module: "treasury",
    action: "DIRECT_BANK_DEPOSIT",
    entityType: "BankDeposit",
    entityId: result.deposit.id,
    metadataJson: {
      branchId: input.branchId,
      bankAccountId: input.bankAccountId,
      amount: input.amount,
      accumulatedBefore: result.accumulatedBefore,
      transferId: result.transferId,
      // prompt-tesoreria-sin-transito.md Fase 1.3 — cuál de los dos caminos
      // usó este depósito: custodyAccountId (sin SAFE, saldo neto cero) o
      // safeBalanceBefore (con SAFE — null si venía sin saldo suficiente
      // igual se permitió, ver el doc-comment de depositBranchCashDirectTx).
      custodyAccountId: result.custodyAccountId,
      safeBalanceBefore: result.safeBalanceBefore,
    },
  });

  return { deposit: result.deposit, transferId: result.transferId, custodyAccountId: result.custodyAccountId };
}

/**
 * prompt-tesoreria-custodia-sucursal.md Fase 1.1 — código nuevo:
 * CUSTODY-{userId}-{branchId|CENTRAL} (3 segmentos); código legacy (de
 * antes de esa fase): CUSTODY-{userId} (2 segmentos, sin sucursal). Un cuid
 * nunca lleva guiones, así que separar por "-" es seguro.
 */
function isLegacyCustodyCode(code: string | null): boolean {
  return (code ?? "").split("-").length < 3;
}

/**
 * §6.1/Pantalla 4 — cuentas CUSTODY con saldo > 0: lo que hay "en tránsito"
 * a la espera de que alguien lo confirme. intendedBankAccountId viene de la
 * DEPOSIT_DISPATCH más reciente de cada custodia — el prefill de A.6 para
 * el formulario de confirmación (Master ve qué cuenta declaró el cajero).
 *
 * prompt-tesoreria-sin-transito.md Fase 2 — isLegacyCustody: solo las
 * custodias de ANTES de la custodia-por-sucursal pueden tener un remanente
 * de un depósito directo viejo sentado ahí (desde Fase 1.3 de este mismo
 * doc, un depósito directo nunca deja saldo en una custodia — entra y sale
 * neto cero). Con eso la UI ofrece "Devolver al acumulado" solo donde
 * puede hacer falta.
 */
export async function listCustodyAccountsWithBalance(branchId?: string | null) {
  const accounts = await prisma.treasuryAccount.findMany({
    where: { type: "CUSTODY", isActive: true, ...(branchId ? { OR: [{ branchId }, { branchId: null }] } : {}) },
    include: { holderUser: { select: { id: true, fullName: true } }, branch: { select: { id: true, code: true, name: true } } },
  });
  const withBalance = await Promise.all(accounts.map(async (account) => {
    const [balance, latestDispatch] = await Promise.all([
      getTreasuryAccountBalance(account.id),
      prisma.treasuryEntry.findFirst({
        where: { accountId: account.id, entryType: "DEPOSIT_DISPATCH" },
        orderBy: { occurredAt: "desc" },
        select: { intendedBankAccountId: true },
      }),
    ]);
    return { account, balance, intendedBankAccountId: latestDispatch?.intendedBankAccountId ?? null, isLegacyCustody: isLegacyCustodyCode(account.code) };
  }));
  return withBalance.filter((row) => row.balance.balance > 0.01);
}

/**
 * Estado de exposición de una sucursal (§1.3): cuánto está esperando
 * depósito ahora mismo, y desde hace cuántos días hábiles — sin bloquear
 * nada, solo informa. `threshold` es explícito porque ningún doc fija un
 * número; sin threshold, `exceeds` siempre es false.
 */
export async function getBranchExposureStatus(
  branchId: string,
  threshold: ExposureAlertThreshold | null,
  now: Date = new Date(),
  db: Prisma.TransactionClient | typeof prisma = prisma,
) {
  const [declarations, deposits, cashExpenses] = await Promise.all([
    db.cashDestinationDeclaration.findMany({
      where: { branchId, retainAwaitingDepositPortion: { gt: 0 } },
      select: { createdAt: true, retainAwaitingDepositPortion: true },
    }),
    // prompt-tesoreria-depositos.md Fase 3.3 — un depósito anulado no bajó
    // de verdad lo pendiente de depositar (el monto volvió a custodia):
    // contarlo acá lo restaría dos veces.
    db.bankDeposit.findMany({
      where: { branchId, voidedAt: null },
      select: { depositedAt: true, amount: true },
    }),
    getActiveRetainedCashExpenses(branchId, null, db),
  ]);

  const outstanding = computeOutstandingAwaitingDeposit(
    declarations.map((d) => ({ createdAt: d.createdAt, amount: Number(d.retainAwaitingDepositPortion) })),
    deposits.map((d) => ({ depositedAt: d.depositedAt, amount: Number(d.amount) })),
    cashExpenses,
  );
  const businessDays = outstanding.oldestOutstandingDate
    ? countBusinessDaysBetween(outstanding.oldestOutstandingDate, now)
    : 0;

  if (outstanding.cashExpensesExceedRetained) {
    await logAuditEvent({
      branchId,
      module: "treasury",
      action: "CASH_EXPENSE_EXCEEDS_RETAINED",
      entityType: "Branch",
      entityId: branchId,
      metadataJson: {
        outstandingAmount: outstanding.outstandingAmount,
        note: "Los gastos pagados con efectivo retenido superan lo declarado menos lo depositado — descuadre real, no redondeado en silencio.",
      },
    });

    // PASO 2 (prompt-vigilancia-tesoreria-generalizacion.md) — el propio
    // comentario de exposure.ts ya califica esto de "descuadre real": antes
    // solo quedaba en el AuditLog de arriba. computeOutstandingAwaitingDeposit
    // es pura y no se toca — outstandingAmount da 0 exacto en este caso (la
    // resta queda negativa y el máximo con 0 la aplana, ver su propio
    // código), así que no sirve como impactAmount acá. El excedente
    // (totalCashExpenses - afterDeposits) se deriva DE LOS MISMOS tres
    // arrays que ya se leyeron arriba para llamar a computeOutstandingAwaitingDeposit
    // — misma fórmula que esa función usa internamente para decidir el
    // booleano, solo que expuesta para poder mostrarla; el barrido FIFO/
    // antigüedad (lo único genuinamente complejo) sigue siendo exclusivo de
    // exposure.ts.
    const totalDeclared = declarations.reduce((sum, d) => sum + Number(d.retainAwaitingDepositPortion), 0);
    const totalDeposited = deposits.reduce((sum, d) => sum + Number(d.amount), 0);
    const totalCashExpenses = cashExpenses.reduce((sum, e) => sum + e.amount, 0);
    const afterDeposits = Math.max(0, round2(totalDeclared - totalDeposited));
    const excessAmount = round2(totalCashExpenses - afterDeposits);
    // "estable por (branchId, fecha del gasto más antiguo sin cubrir) o
    // similar" — computeOutstandingAwaitingDeposit no expone qué gastos
    // puntuales quedaron sin cubrir (solo el total), así que se usa el más
    // antiguo de TODOS los gastos retenidos vigentes de la sucursal: mismo
    // conjunto de datos en cada GET mientras la situación no cambie → mismo
    // fingerprint → el upsert de raiseCashDiscrepancy actualiza en vez de
    // duplicar.
    const oldestCashExpenseDate = cashExpenses.length > 0
      ? new Date(Math.min(...cashExpenses.map((e) => e.occurredAt.getTime())))
      : null;

    await raiseCashDiscrepancy(db, {
      category: BrainDecisionCategory.CASH,
      severity: BrainDecisionSeverity.HIGH,
      title: "Gastos con efectivo retenido superan lo declarado",
      description: `Los gastos pagados con efectivo retenido en esta sucursal (C$${totalCashExpenses.toFixed(2)}) superan lo que quedaba disponible después de depósitos (C$${afterDeposits.toFixed(2)}) — C$${excessAmount.toFixed(2)} sin declarar como retenidos.`,
      recommendation: "Revisar los gastos recientes pagados con efectivo retenido y confirmar si faltó declarar una retención, o si hay un error de registro.",
      branchId,
      impactAmount: excessAmount,
      proposedActionType: "REVIEW_CASH_EXPENSES_EXCEED_RETAINED",
      evidenceJson: {
        branchId,
        totalDeclared,
        totalDeposited,
        totalCashExpenses,
        afterDeposits,
        excessAmount,
        oldestCashExpenseDate: oldestCashExpenseDate?.toISOString() ?? null,
      },
      sourceJson: {
        module: "treasury",
        detector: "getBranchExposureStatus",
        referenceType: "Branch",
        referenceId: branchId,
      },
      fingerprintParts: ["treasury", "cash-expenses-exceed-retained", branchId, oldestCashExpenseDate?.toISOString() ?? "unknown"],
    });
  }

  return {
    ...outstanding,
    businessDaysWithoutDeposit: businessDays,
    alert: computeExposureAlert(outstanding.outstandingAmount, businessDays, threshold),
  };
}

/**
 * Gastos pagados con efectivo retenido, aún vigentes (no anulados), sobre
 * cuentas SAFE de la sucursal — la "fuente de gastos" de D-1. Un gasto
 * anulado (OperatingExpense.isActive=false) queda excluido: su asiento
 * inverso ya devolvió el monto al acumulado por la vía normal (T-1
 * voidRetainedCashExpense), no hace falta descontarlo dos veces acá.
 *
 * `since` opcional: getBranchCashPosition (cash-monitor.ts) lo usa con el
 * mismo corte que ya aplica a las declaraciones (desde el último despacho/
 * confirmación) — mismo criterio, evita que un gasto de un ciclo anterior
 * ya cerrado siga descontando del acumulado del ciclo actual.
 */
export async function getActiveRetainedCashExpenses(
  branchId: string,
  since: Date | null = null,
  db: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<Array<{ occurredAt: Date; amount: number }>> {
  const entries = await db.treasuryEntry.findMany({
    where: {
      account: { branchId, type: "SAFE" },
      entryType: "EXPENSE",
      direction: "OUT",
      expensePaymentId: { not: null },
      ...(since ? { occurredAt: { gt: since } } : {}),
    },
    select: { occurredAt: true, amount: true, expensePaymentId: true },
  });
  if (entries.length === 0) return [];
  const expenseIds = entries.map((e) => e.expensePaymentId!).filter(Boolean);
  const activeExpenseIds = new Set(
    (await db.operatingExpense.findMany({ where: { id: { in: expenseIds }, isActive: true }, select: { id: true } })).map((e) => e.id),
  );
  return entries
    .filter((e) => e.expensePaymentId && activeExpenseIds.has(e.expensePaymentId))
    .map((e) => ({ occurredAt: e.occurredAt, amount: Number(e.amount) }));
}

// ─── Declaración de destino del efectivo al cerrar caja (§1) ──────────────

type DeclareCashDestinationInput = {
  cashSessionId: string;
  branchId: string;
  declaredByUserId: string;
  handOverAmount: number;
  handOverUserId?: string | null;
  depositAmount: number;
  depositCarrierUserId?: string | null;
  depositBankAccountId?: string | null;
  retainAmount: number;
  awaitingDepositLocation: RetainedCashLocation;
  /** Sencillo contado que se queda en la gaveta; es la apertura de mañana. */
  cashFundAmount?: number | null;
  notes?: string | null;
};

export async function declareCashDestination(input: DeclareCashDestinationInput) {
  if (input.handOverAmount < 0 || input.depositAmount < 0 || input.retainAmount < 0) {
    throw new Error("VALIDATION_ERROR: los montos no pueden ser negativos");
  }
  // "quién lo recibe cuando sale" es lo único obligatorio — no hay motivo
  // que capturar, son la misma pregunta con tres respuestas posibles (§1).
  if (input.handOverAmount > 0 && !input.handOverUserId) {
    throw new Error("VALIDATION_ERROR: falta la persona que recibe la entrega");
  }
  if (input.depositAmount > 0 && !input.depositCarrierUserId) {
    throw new Error("VALIDATION_ERROR: falta la persona que lleva el depósito");
  }
  // Cuenta destino obligatoria cuando hay dónde elegir — mismo criterio que
  // el selector de transferencias del cobro: sin ninguna cuenta cargada no
  // se puede pedir un dato que no existe, pero si hay al menos una, no
  // queda "opcional" (prompt-pantallas-recorrido-dinero.md §3).
  if (input.depositAmount > 0 && !input.depositBankAccountId) {
    const accountsAvailable = await prisma.treasuryAccount.count({
      where: { isActive: true, type: "BANK", ...accountsForBranchWhere(input.branchId) },
    });
    if (accountsAvailable > 0) {
      throw new Error("VALIDATION_ERROR: falta la cuenta destino del depósito");
    }
  }

  return prisma.$transaction((tx) => declareCashDestinationTx(tx, input));
}

/**
 * prompt-seguridad-basica.md (seguimiento) — CashDestinationDeclaration no
 * existe todavía para la primera declaración de una sesión, así que no hay
 * fila propia que bloquear con FOR UPDATE; se bloquea la CashSession (que sí
 * existe siempre) para serializar dos declaraciones concurrentes de la
 * MISMA sesión. Esto cierra tanto la carrera create-vs-create (primera
 * declaración real) como la update-vs-update (reemplazo de una declaración
 * auto-defaulted) — ninguna de las dos viola necesariamente el unique de
 * cashSessionId (upsert/ON CONFLICT no siempre lanza P2002), así que el
 * lock es la defensa real; el catch de P2002 más abajo queda como respaldo.
 */
/** "Todo se queda" (sin entrega ni depósito) y hecha hace menos de un día: todavía se puede corregir. */
export function isRetainOnlyAndRecent(
  declaration: { handOverAmount: { toString(): string } | number; depositAmount: { toString(): string } | number; createdAt: Date },
  now: Date = new Date(),
): boolean {
  return Number(declaration.handOverAmount) === 0 && Number(declaration.depositAmount) === 0 && now.getTime() - declaration.createdAt.getTime() < 24 * 60 * 60 * 1000;
}

export async function declareCashDestinationTx(tx: Prisma.TransactionClient, input: DeclareCashDestinationInput) {
    await tx.$queryRaw`SELECT id FROM "CashSession" WHERE id = ${input.cashSessionId} FOR UPDATE`;

    const session = await tx.cashSession.findUniqueOrThrow({ where: { id: input.cashSessionId } });
    // AUTO_CLOSED = caja cerrada sola ya contada: vale igual que una cerrada a mano.
    if (session.status !== "CLOSED" && session.status !== "AUTO_CLOSED") {
      throw new Error("CASH_SESSION_NOT_CLOSED: la declaración de destino se hace sobre una sesión ya cerrada");
    }
    const existing = await tx.cashDestinationDeclaration.findUnique({ where: { cashSessionId: input.cashSessionId } });
    // El cierre guarda solo "todo se queda". Esa declaración se puede corregir el mismo día
    // ("alguien se llevó dinero"); una con entrega o depósito ya movió dinero y no se toca.
    const replaceable = existing != null && (existing.isAutoDefaulted || isRetainOnlyAndRecent(existing));
    // Una declaración AUTO-DEFAULTED (creada por el sistema al revisar una
    // caja auto-cerrada, sin que nadie eligiera nada) sí se puede
    // reemplazar por la real — es exactamente lo que el doc pide: "queda
    // pendiente de declaración real en la revisión de esa caja". Una
    // declaración real ya hecha por una persona, no.
    if (existing && !replaceable) {
      throw new Error("DECLARATION_ALREADY_EXISTS: esta sesión ya tiene una declaración de destino");
    }

    // prompt-tesoreria-depositos.md Fase 2 (Bug 2) — antes no validaba nada:
    // se podía declarar un depósito de efectivo en córdobas hacia una
    // cuenta en dólares. Antes de escribir nada (upsert incluido).
    if (input.depositBankAccountId) {
      await assertCashDepositTargetTx(tx, input.depositBankAccountId);
    }

    // El total declarado debe corresponder al efectivo realmente contado al
    // cierre — los tres destinos cubren TODO el efectivo, no un subconjunto.
    //
    // PASO 4 (prompt-vigilancia-tesoreria-generalizacion.md) — DECLARATION_MISMATCH
    // NO pasa por raiseCashDiscrepancy: es un guard de VALIDACIÓN que
    // RECHAZA la solicitud (throw, la declaración nunca se guarda), no un
    // hecho ya ocurrido que alguien necesite revisar después — quien lo
    // dispara ve el error de inmediato y corrige los montos en el momento.
    const counted = Number(session.countedCashAmount ?? 0);
    const total = Math.round((input.handOverAmount + input.depositAmount + input.retainAmount) * 100) / 100;
    if (Math.abs(total - counted) > 0.01) {
      throw new Error(`DECLARATION_MISMATCH: la declaración (C$${total}) no coincide con el efectivo contado al cierre (C$${counted})`);
    }

    const branch = await tx.branch.findUniqueOrThrow({ where: { id: input.branchId }, select: { cashFundAmount: true } });
    const decomposition = decomposeRetainedAmount(
      input.retainAmount,
      declaredCashFund(input.cashFundAmount, branch.cashFundAmount ? Number(branch.cashFundAmount) : null),
    );

    const data = {
      branchId: input.branchId,
      declaredByUserId: input.declaredByUserId,
      handOverAmount: input.handOverAmount,
      handOverUserId: input.handOverAmount > 0 ? input.handOverUserId : null,
      depositAmount: input.depositAmount,
      depositCarrierUserId: input.depositAmount > 0 ? input.depositCarrierUserId : null,
      depositBankAccountId: input.depositBankAccountId ?? null,
      retainAmount: input.retainAmount,
      retainCashFundPortion: decomposition.cashFundPortion,
      retainAwaitingDepositPortion: decomposition.awaitingDepositPortion,
      awaitingDepositLocation: input.retainAmount > 0 ? input.awaitingDepositLocation : "DRAWER" as const,
      notes: input.notes ?? null,
      isAutoDefaulted: false,
    };
    // upsert, no create: si había una auto-defaulted (existing.isAutoDefaulted
    // === true, ver arriba) la declaración real la reemplaza en la misma fila.
    // El lock de arriba ya debería hacer esto inalcanzable, pero si algo lo
    // esquivara, el P2002 del unique de cashSessionId se traduce al mismo
    // ALREADY_PROCESSED que el resto de este módulo, no un 500/409 genérico.
    let declaration;
    try {
      declaration = await tx.cashDestinationDeclaration.upsert({
        where: { cashSessionId: input.cashSessionId },
        create: { cashSessionId: input.cashSessionId, ...data },
        update: data,
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new Error("ALREADY_PROCESSED");
      }
      throw error;
    }

    // Al reemplazar, lo que la declaración anterior metió a la caja fuerte sale primero: sin esto quedaba dos veces.
    const previousRetain = existing ? Number(existing.retainAmount) : 0;
    if (previousRetain > 0) {
      const safe = await findSafeAccountForBranch(tx, existing!.branchId);
      if (safe) {
        await createTreasuryEntryTx(tx, {
          accountId: safe.id,
          direction: "OUT",
          amount: previousRetain,
          entryType: "RECONCILIATION",
          counterpartyType: "INTERNAL",
          createdByUserId: input.declaredByUserId,
          notes: `Reemplazo de la declaración de cierre ${declaration.id}`,
        });
      }
    }
    await writeDeclarationLedgerEntriesTx(tx, declaration, input.declaredByUserId);

    // Auditoría movida de logAuditEvent (global, no transaccional) a
    // tx.auditLog.create: con el lock+CAS de arriba, dejar la auditoría
    // fuera de la transacción era la única pieza de esta función que no
    // quedaba atómica con el resto — mismo patrón que el resto del módulo.
    await tx.auditLog.create({
      data: {
        actorUserId: input.declaredByUserId,
        branchId: input.branchId,
        module: "treasury",
        action: existing ? "CASH_DESTINATION_DECLARED_OVER_AUTO_DEFAULT" : "CASH_DESTINATION_DECLARED",
        entityType: "CashDestinationDeclaration",
        entityId: declaration.id,
        metadataJson: {
          cashSessionId: input.cashSessionId,
          handOverAmount: input.handOverAmount,
          depositAmount: input.depositAmount,
          retainAmount: input.retainAmount,
          retainCashFundPortion: decomposition.cashFundPortion,
          retainAwaitingDepositPortion: decomposition.awaitingDepositPortion,
        } as unknown as Prisma.InputJsonValue,
      },
    });

    return declaration;
}

/**
 * Escribe las filas de libro mayor de una declaración (§3): Depositar → IN
 * a la CUSTODY del que lo lleva; Entregar → IN a la CUSTODY de quien lo
 * recibe; Retener → IN a SAFE si la sucursal tiene una configurada (si no,
 * ninguna fila — el efectivo se queda en la gaveta, que no es tesorería).
 * Sin cashMovementId: declarar destino hoy no crea un CashMovement propio
 * (la gaveta se queda con el conteo del cierre), así que no hay un
 * movimiento real que enlazar — se documenta acá en vez de forzar un enlace
 * que no existe.
 */
async function writeDeclarationLedgerEntriesTx(
  tx: Prisma.TransactionClient,
  declaration: { id: string; branchId: string; depositAmount: Prisma.Decimal; depositCarrierUserId: string | null; depositBankAccountId: string | null; handOverAmount: Prisma.Decimal; handOverUserId: string | null; retainAmount: Prisma.Decimal; retainAwaitingDepositPortion: Prisma.Decimal },
  actorUserId: string,
) {
  const deposit = Number(declaration.depositAmount);
  if (deposit > 0 && declaration.depositCarrierUserId) {
    const custody = await findOrCreateCustodyAccountTx(tx, { holderUserId: declaration.depositCarrierUserId, branchId: declaration.branchId });
    await createTreasuryEntryTx(tx, {
      accountId: custody.id,
      direction: "IN",
      amount: deposit,
      entryType: "DEPOSIT_DISPATCH",
      counterpartyType: "EMPLOYEE",
      createdByUserId: actorUserId,
      notes: `Declaración de cierre ${declaration.id}`,
    });
  }

  const handOver = Number(declaration.handOverAmount);
  if (handOver > 0 && declaration.handOverUserId) {
    const custody = await findOrCreateCustodyAccountTx(tx, { holderUserId: declaration.handOverUserId, branchId: declaration.branchId });
    await createTreasuryEntryTx(tx, {
      accountId: custody.id,
      direction: "IN",
      amount: handOver,
      entryType: "HANDOVER",
      counterpartyType: "EMPLOYEE",
      createdByUserId: actorUserId,
      notes: `Declaración de cierre ${declaration.id}`,
    });
  }

  const retain = Number(declaration.retainAmount);
  if (retain > 0) {
    const safe = await findSafeAccountForBranch(tx, declaration.branchId);
    if (safe) {
      await createTreasuryEntryTx(tx, {
        accountId: safe.id,
        direction: "IN",
        amount: retain,
        entryType: "RETAIN_TO_SAFE",
        counterpartyType: "INTERNAL",
        createdByUserId: actorUserId,
        notes: `Declaración de cierre ${declaration.id}`,
      });
    }
    // Sin caja fuerte configurada: ninguna fila — se queda en la gaveta,
    // que no es tesorería (§1/§3, "ninguna si no hay caja fuerte").
  }
}

/**
 * Se llama desde reviewAutoClosedCashSession (cash-session/service.ts) al
 * momento en que una caja auto-cerrada por el cron obtiene por fin un
 * countedCashAmount real (nadie contó nada al momento del auto-cierre). Todo
 * va a Retener — es la verdad física, la plata se quedó donde estaba, no
 * una intención inventada (prompt-pantallas-recorrido-dinero.md §3, "El
 * cierre automático").
 */
export async function createAutoDefaultedDeclarationTx(
  tx: Prisma.TransactionClient,
  input: { cashSessionId: string; branchId: string; countedCashAmount: number; actorUserId: string; cashFundAmount?: number | null; notes?: string | null },
) {
  const existing = await tx.cashDestinationDeclaration.findUnique({ where: { cashSessionId: input.cashSessionId } });
  if (existing) return existing;

  const branch = await tx.branch.findUniqueOrThrow({ where: { id: input.branchId }, select: { cashFundAmount: true } });
  // Con el sencillo contado en la revisión, la declaración vale como la de un cierre a mano: ese sencillo abre mañana.
  const fundCounted = input.cashFundAmount != null;
  const decomposition = decomposeRetainedAmount(
    Math.max(0, input.countedCashAmount),
    declaredCashFund(input.cashFundAmount, branch.cashFundAmount ? Number(branch.cashFundAmount) : null),
  );

  const declaration = await tx.cashDestinationDeclaration.create({
    data: {
      cashSessionId: input.cashSessionId,
      branchId: input.branchId,
      declaredByUserId: input.actorUserId,
      handOverAmount: 0,
      depositAmount: 0,
      retainAmount: Math.max(0, input.countedCashAmount),
      retainCashFundPortion: decomposition.cashFundPortion,
      retainAwaitingDepositPortion: decomposition.awaitingDepositPortion,
      awaitingDepositLocation: "DRAWER",
      notes: input.notes ?? null,
      isAutoDefaulted: !fundCounted,
    },
  });

  await writeDeclarationLedgerEntriesTx(tx, declaration, input.actorUserId);

  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: input.branchId,
    module: "treasury",
    action: "CASH_DESTINATION_AUTO_DEFAULTED",
    entityType: "CashDestinationDeclaration",
    entityId: declaration.id,
    metadataJson: { cashSessionId: input.cashSessionId, retainAmount: input.countedCashAmount },
  });

  return declaration;
}

/**
 * "Ordenadas por uso, para que la memoria muscular funcione"
 * (prompt-pantallas-recorrido-dinero.md §1.3) — se llama cada vez que un
 * PaymentTender de TRANSFER persiste con una cuenta destino.
 */
export async function bumpBankAccountUsageTx(tx: Prisma.TransactionClient, bankAccountIds: (string | null | undefined)[]) {
  const ids = [...new Set(bankAccountIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return;
  await tx.treasuryAccount.updateMany({ where: { id: { in: ids } }, data: { lastUsedAt: new Date() } });
}

// ─── Selector de personas por sucursal (para "entrega en persona" / "lleva el depósito") ──

export async function listActiveBranchMembers(branchId: string) {
  const roles = await prisma.userBranchRole.findMany({
    where: { branchId, isActive: true, user: { isActive: true } },
    select: { user: { select: { id: true, fullName: true, username: true } } },
    distinct: ["userId"],
    orderBy: { user: { fullName: "asc" } },
  });
  return roles.map((r) => r.user);
}

const ROLE_CODE_LABELS: Record<RoleCode, string> = {
  SYSTEM_ADMIN: "Administrador del sistema",
  OWNER: "Dueño",
  MASTER: "Master",
  BRANCH_ADMIN: "Administradora de sucursal",
  SALES: "Ventas",
  CASHIER: "Cajero",
  WAREHOUSE: "Despacho / Bodega",
  ACCOUNTANT: "Contador",
  VIEWER: "Consulta",
};

export type BranchPerson = { id: string; fullName: string; roleLabel: string };

/**
 * Personas seleccionables para "a quién se lo entrego/llevo" en Destino del
 * efectivo (§A.4). listActiveBranchMembers (arriba) solo mira UserBranchRole
 * — Master, si no tiene membresía de sucursal, queda afuera, y "yo se lo
 * llevo a alguien" existe justamente para poder entregarle a Master. Une
 * ambas fuentes: membresía de sucursal + globalRole MASTER/OWNER (tengan o
 * no membresía), dedupe por id, con el rol de sucursal ganando sobre el
 * globalRole cuando una persona tiene ambos (más específico a esta
 * sucursal). Excluye siempre al propio actor — ninguna de las cuatro
 * variantes necesita elegirse a sí misma de una lista.
 *
 * `db` genérico (tx o el prisma global — mismo patrón que
 * getLastDepositCutoff en cash-monitor.ts) para poder probar la unión sin
 * base de datos real; no necesita estar dentro de una transacción, es de
 * solo lectura.
 */
export async function listBranchPeopleForCashHandover(db: Prisma.TransactionClient | typeof prisma, branchId: string, excludeUserId: string): Promise<BranchPerson[]> {
  const [branchRoles, globalLeads] = await Promise.all([
    db.userBranchRole.findMany({
      where: { branchId, isActive: true, user: { isActive: true, id: { not: excludeUserId } } },
      select: { roleCode: true, user: { select: { id: true, fullName: true } } },
    }),
    db.user.findMany({
      where: { isActive: true, id: { not: excludeUserId }, globalRole: { in: ["MASTER", "OWNER"] } },
      select: { id: true, fullName: true, globalRole: true },
    }),
  ]);

  const byId = new Map<string, BranchPerson & { isLead: boolean }>();
  for (const lead of globalLeads) {
    byId.set(lead.id, { id: lead.id, fullName: lead.fullName, roleLabel: ROLE_CODE_LABELS[lead.globalRole as RoleCode], isLead: true });
  }
  for (const row of branchRoles) {
    // El rol de sucursal es más específico — pisa el globalRole si la
    // persona también es Master/Owner, sin perder que sigue siendo "lead"
    // para el orden.
    const existing = byId.get(row.user.id);
    byId.set(row.user.id, {
      id: row.user.id,
      fullName: row.user.fullName,
      roleLabel: ROLE_CODE_LABELS[row.roleCode],
      isLead: existing?.isLead ?? false,
    });
  }

  return [...byId.values()]
    .sort((a, b) => (a.isLead !== b.isLead ? (a.isLead ? -1 : 1) : a.fullName.localeCompare(b.fullName, "es")))
    .map(({ id, fullName, roleLabel }) => ({ id, fullName, roleLabel }));
}



// ─── Tarjetas ligadas a una cuenta ────────────────────────────────────────
//
// El negocio paga proveedores/gastos con tarjetas (débito/crédito) que
// pertenecen a una cuenta bancaria concreta. Modelarlas como filas ligadas a
// la cuenta permite registrar un pago "con la tarjeta X" y que el saldo baje
// en la MISMA cuenta a la que pertenece la tarjeta — sin duplicar cuentas ni
// inventar un saldo aparte por tarjeta (la tarjeta no tiene saldo propio: es
// un instrumento de su cuenta).

export async function createTreasuryCard(input: {
  accountId: string;
  label: string;
  brand?: string | null;
  last4?: string | null;
  cardType?: "DEBIT" | "CREDIT";
  statementDay?: number | null;
  paymentDueDay?: number | null;
  actorUserId: string;
}) {
  const account = await prisma.treasuryAccount.findUniqueOrThrow({
    where: { id: input.accountId },
    select: { id: true, type: true, branchId: true },
  });
  if (account.type !== "BANK") {
    throw new Error("VALIDATION_ERROR: solo las cuentas de banco pueden tener tarjetas ligadas");
  }
  const card = await prisma.treasuryCard.create({
    data: {
      accountId: input.accountId,
      label: input.label,
      brand: input.brand ?? null,
      last4: input.last4 ?? null,
      cardType: input.cardType ?? "DEBIT",
      statementDay: input.statementDay ?? null,
      paymentDueDay: input.paymentDueDay ?? null,
    },
  });
  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: account.branchId ?? undefined,
    module: "treasury",
    action: "TREASURY_CARD_CREATED",
    entityType: "TreasuryCard",
    entityId: card.id,
    metadataJson: { accountId: card.accountId, label: card.label, cardType: card.cardType, last4: card.last4 },
  });
  return card;
}

export async function updateTreasuryCard(id: string, input: {
  label?: string;
  brand?: string | null;
  last4?: string | null;
  cardType?: "DEBIT" | "CREDIT";
  statementDay?: number | null;
  paymentDueDay?: number | null;
  isActive?: boolean;
  actorUserId: string;
}) {
  const card = await prisma.treasuryCard.update({
    where: { id },
    data: {
      label: input.label,
      brand: input.brand,
      last4: input.last4,
      cardType: input.cardType,
      statementDay: input.statementDay,
      paymentDueDay: input.paymentDueDay,
      isActive: input.isActive,
    },
  });
  await logAuditEvent({
    actorUserId: input.actorUserId,
    module: "treasury",
    action: "TREASURY_CARD_UPDATED",
    entityType: "TreasuryCard",
    entityId: card.id,
    metadataJson: { isActive: card.isActive, statementDay: card.statementDay, paymentDueDay: card.paymentDueDay },
  });
  return card;
}

/** Tarjetas activas de una cuenta. */
export async function listTreasuryCards(accountId: string) {
  return prisma.treasuryCard.findMany({
    where: { accountId, isActive: true },
    orderBy: [{ accountId: "asc" }, { label: "asc" }],
  });
}

type EntrySumRow = { accountId: string; direction: "IN" | "OUT"; _sum: { amount: Prisma.Decimal | number | null } };

/**
 * Arma el TreasuryAccountBalance de cada cuenta a partir de UN groupBy
 * (accountId, direction) en vez de 2 aggregates por cuenta — misma fórmula
 * que getTreasuryAccountBalance (computeAccountBalance), sin duplicarla.
 * Aislada como función pura para poder probarla sin base de datos.
 */
export function assembleAccountBalances(
  accounts: Array<{ id: string; type?: TreasuryAccountType; openingBalance: Prisma.Decimal | number; openingBalanceAt: Date | null }>,
  sumRows: EntrySumRow[],
): Map<string, TreasuryAccountBalance> {
  const sums = new Map<string, { in: number; out: number }>();
  for (const row of sumRows) {
    const bucket = sums.get(row.accountId) ?? { in: 0, out: 0 };
    const amount = Number(row._sum.amount ?? 0);
    if (row.direction === "IN") bucket.in += amount;
    else bucket.out += amount;
    sums.set(row.accountId, bucket);
  }

  const result = new Map<string, TreasuryAccountBalance>();
  for (const account of accounts) {
    const openingBalance = Number(account.openingBalance);
    const { in: totalIn, out: totalOut } = sums.get(account.id) ?? { in: 0, out: 0 };
    result.set(account.id, {
      openingBalance,
      openingBalanceAt: account.openingBalanceAt,
      totalIn,
      totalOut,
      balance: computeAccountBalance(openingBalance, totalIn, totalOut),
      pendingOpening: isPendingOpening(account),
    });
  }
  return result;
}

/**
 * Cuentas de banco + su saldo esperado (libro mayor) + las tarjetas activas
 * ligadas a cada una. Es la vista que la pantalla de Tesorería necesita para
 * mostrar "cuánto hay depositado por cuenta y con qué tarjetas se paga desde
 * ella". Tres consultas fijas, independientes de la cantidad de cuentas —
 * antes eran ~16 round trips a Neon con 5 cuentas (2 aggregates + 1 findMany
 * por cuenta), y esta es la pantalla que el Master abre primero.
 */
export async function listBankAccountsWithBalancesAndCards(branchId?: string | null) {
  const accounts = await listBankAccounts(branchId);
  if (accounts.length === 0) return [];

  const ids = accounts.map((account) => account.id);
  const [sumRows, cards] = await Promise.all([
    prisma.treasuryEntry.groupBy({
      by: ["accountId", "direction"],
      where: { accountId: { in: ids } },
      _sum: { amount: true },
    }),
    prisma.treasuryCard.findMany({
      where: { accountId: { in: ids }, isActive: true },
      orderBy: { label: "asc" },
    }),
  ]);

  const balances = assembleAccountBalances(accounts, sumRows);
  const cardsByAccount = new Map<string, typeof cards>();
  for (const card of cards) {
    const list = cardsByAccount.get(card.accountId) ?? [];
    list.push(card);
    cardsByAccount.set(card.accountId, list);
  }

  return accounts.map((account) => ({
    ...account,
    balance: balances.get(account.id)!,
    cards: cardsByAccount.get(account.id) ?? [],
  }));
}

// ─── Pagos SALIENTES desde una cuenta registrada ──────────────────────────

const OUTGOING_ENTRY_TYPES: TreasuryEntryType[] = ["SUPPLIER_PAYMENT", "PAYROLL", "EXPENSE"];

/**
 * Registra un pago que SALE de una cuenta registrada (proveedor, planilla o
 * gasto) — la pieza que faltaba para que "los pagos se hagan desde esas
 * cuentas" baje el saldo de la cuenta. Produce UNA fila OUT del libro mayor
 * (§2.2: contra el exterior, una sola pata), opcionalmente con la tarjeta
 * usada. Siempre dentro de una transacción del llamador.
 *
 * - La cuenta debe ser BANK y estar activa (no se paga desde una custodia o
 *   una liquidación de tarjeta: esas son bolsillos de tránsito).
 * - Si se indica tarjeta, debe pertenecer a esa misma cuenta y estar activa.
 * - Por defecto NO permite dejar el saldo esperado en negativo (evita el
 *   típico error de teclear de más); `allowNegativeBalance` lo habilita para
 *   los casos reales de sobregiro/tarjeta de crédito.
 */
export async function recordAccountPaymentTx(tx: Prisma.TransactionClient, input: {
  accountId: string;
  amount: number;
  entryType: "SUPPLIER_PAYMENT" | "PAYROLL" | "EXPENSE";
  counterpartyType: TreasuryCounterpartyType;
  counterpartyName?: string | null;
  cardId?: string | null;
  occurredAt?: Date;
  reference?: string | null;
  notes?: string | null;
  expensePaymentId?: string | null;
  allowNegativeBalance?: boolean;
  overrideReason?: string | null;
  /** Cuentas por pagar (prompt-cxp.md, Fase 2) — cuando viene, fuerza entryType=SUPPLIER_PAYMENT y valida contra el saldo real de la orden. */
  purchaseOrderId?: string | null;
  /** Ligado informativo sin una orden puntual (ej. abono general a proveedor). Si purchaseOrderId también viene, éste manda — se ignora para evitar que los dos diverjan. */
  supplierId?: string | null;
  createdByUserId: string;
}) {
  if (input.purchaseOrderId && input.entryType !== "SUPPLIER_PAYMENT") {
    throw new Error("VALIDATION_ERROR: un pago ligado a una orden de compra debe ser SUPPLIER_PAYMENT");
  }
  if (!OUTGOING_ENTRY_TYPES.includes(input.entryType)) {
    throw new Error("VALIDATION_ERROR: tipo de pago saliente inválido");
  }
  if (input.amount <= 0) {
    throw new Error("VALIDATION_ERROR: el monto del pago debe ser mayor que 0");
  }

  const account = await tx.treasuryAccount.findUniqueOrThrow({
    where: { id: input.accountId },
    select: { id: true, type: true, isActive: true, openingBalance: true, currencyCode: true },
  });
  // Custodia solo para pagar un pedido con efectivo retenido (payPurchaseOrderFromRetainedTx la fondea antes).
  if (account.type !== "BANK" && !(account.type === "CUSTODY" && input.purchaseOrderId)) {
    throw new Error("VALIDATION_ERROR: solo se puede pagar desde una cuenta de banco registrada");
  }
  if (!account.isActive) {
    throw new Error("VALIDATION_ERROR: la cuenta está inactiva");
  }
  // EXPENSE y SUPPLIER_PAYMENT sin orden entran al estado de resultados, que
  // es solo en córdobas y nunca convierte moneda sola: un pago de $500 se
  // sumaría como C$500. (Con orden de compra, el chequeo de abajo da su propio error.)
  if (account.currencyCode !== "NIO" && !input.purchaseOrderId && input.entryType !== "PAYROLL") {
    throw new Error(`VALIDATION_ERROR: la cuenta es en ${account.currencyCode}; los gastos y pagos a proveedor solo se pueden registrar desde una cuenta en córdobas por ahora`);
  }

  if (input.cardId) {
    const card = await tx.treasuryCard.findUnique({
      where: { id: input.cardId },
      select: { accountId: true, isActive: true },
    });
    if (!card || card.accountId !== input.accountId) {
      throw new Error("VALIDATION_ERROR: la tarjeta no pertenece a esta cuenta");
    }
    if (!card.isActive) {
      throw new Error("VALIDATION_ERROR: la tarjeta está inactiva");
    }
  }

  // Lock de fila: serializa los pagos concurrentes sobre esta misma cuenta.
  // Sin esto, dos pagos simultaneos leen el mismo saldo, ambos pasan el guard
  // y ambos insertan su fila OUT — el saldo esperado queda negativo por una
  // ruta que el guard cree haber cerrado. Se toma siempre, incluso con
  // allowNegativeBalance: un pago con override que corre en paralelo con uno
  // sin override debe serializarse igual, o el override "ayuda" al otro a
  // violar su propio guard.
  await tx.$queryRaw`SELECT id FROM "TreasuryAccount" WHERE id = ${input.accountId} FOR UPDATE`;

  if (!input.allowNegativeBalance) {
    const [inAgg, outAgg] = await Promise.all([
      tx.treasuryEntry.aggregate({ where: { accountId: input.accountId, direction: "IN" }, _sum: { amount: true } }),
      tx.treasuryEntry.aggregate({ where: { accountId: input.accountId, direction: "OUT" }, _sum: { amount: true } }),
    ]);
    const balance = computeAccountBalance(
      Number(account.openingBalance),
      Number(inAgg._sum.amount ?? 0),
      Number(outAgg._sum.amount ?? 0),
    );
    if (round2(balance - input.amount) < 0) {
      throw new Error("VALIDATION_ERROR: el pago dejaría el saldo esperado en negativo");
    }
  }

  // Cuentas por pagar (prompt-cxp.md, Fase 2) — todo esto DENTRO de la
  // transacción y DESPUÉS del lock de la cuenta de arriba, pero el lock de
  // la cuenta no alcanza: dos pagos contra la MISMA orden desde DOS cuentas
  // distintas no quedan serializados por ese lock (cada uno bloquea una
  // fila de cuenta diferente). Por eso se toma también un lock de la fila
  // de la orden antes de leer su saldo — el mismo principio que ya usa el
  // lock de TreasuryAccount, aplicado a la otra mitad de la transacción.
  let purchaseOrderSupplierId: string | null = null;
  if (input.purchaseOrderId) {
    if (account.currencyCode !== "NIO") {
      throw new Error("PURCHASE_PAYMENT_CURRENCY_MISMATCH: solo se puede pagar una orden de compra desde una cuenta en córdobas — compras en otra moneda no están soportadas todavía");
    }
    await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${input.purchaseOrderId} FOR UPDATE`;

    const po = await tx.purchaseOrder.findUnique({ where: { id: input.purchaseOrderId }, select: { supplierId: true } });
    if (!po) throw new Error("VALIDATION_ERROR: la orden de compra no existe");
    purchaseOrderSupplierId = po.supplierId;

    const payable = await getPurchaseOrderPayable(input.purchaseOrderId, tx);
    if (payable.debt <= 0) {
      throw new Error("VALIDATION_ERROR: esta orden todavía no tiene recepciones registradas — no hay deuda que pagar");
    }
    if (round2(input.amount - payable.balance) > 0) {
      throw new Error(`PURCHASE_OVERPAYMENT: el pago (${input.amount}) supera el saldo pendiente de la orden (${payable.balance})`);
    }
  }

  // TreasuryEntry no tiene columna para overrideReason (deuda para una
  // migración posterior). Hasta entonces, se antepone a notes con un
  // prefijo reconocible en vez de pisar el texto libre del operador.
  const notes =
    input.allowNegativeBalance && input.overrideReason
      ? `[SOBREGIRO AUTORIZADO] ${input.overrideReason}${input.notes ? `\n${input.notes}` : ""}`
      : (input.notes ?? null);

  return createTreasuryEntryTx(tx, {
    accountId: input.accountId,
    direction: "OUT",
    amount: round2(input.amount),
    entryType: input.purchaseOrderId ? "SUPPLIER_PAYMENT" : input.entryType,
    counterpartyType: input.counterpartyType,
    counterpartyName: input.counterpartyName ?? null,
    cardId: input.cardId ?? null,
    occurredAt: input.occurredAt,
    reference: input.reference ?? null,
    notes,
    expensePaymentId: input.expensePaymentId ?? null,
    purchaseOrderId: input.purchaseOrderId ?? null,
    supplierId: input.purchaseOrderId ? purchaseOrderSupplierId : (input.supplierId ?? null),
    createdByUserId: input.createdByUserId,
  });
}

/** Envoltorio público: abre la transacción y audita el pago saliente. */
export async function recordAccountPayment(input: {
  accountId: string;
  amount: number;
  entryType: "SUPPLIER_PAYMENT" | "PAYROLL" | "EXPENSE";
  counterpartyType: TreasuryCounterpartyType;
  counterpartyName?: string | null;
  cardId?: string | null;
  occurredAt?: Date;
  reference?: string | null;
  notes?: string | null;
  allowNegativeBalance?: boolean;
  overrideReason?: string | null;
  purchaseOrderId?: string | null;
  supplierId?: string | null;
  actorUserId: string;
}) {
  const entry = await prisma.$transaction((tx) =>
    recordAccountPaymentTx(tx, { ...input, createdByUserId: input.actorUserId }),
  );
  const account = await prisma.treasuryAccount.findUnique({ where: { id: input.accountId }, select: { branchId: true } });
  await logAuditEvent({
    actorUserId: input.actorUserId,
    branchId: account?.branchId ?? undefined,
    module: "treasury",
    action: "TREASURY_ACCOUNT_PAYMENT_RECORDED",
    entityType: "TreasuryEntry",
    entityId: entry.id,
    metadataJson: {
      accountId: input.accountId,
      amount: input.amount,
      entryType: input.entryType,
      cardId: input.cardId ?? null,
      counterpartyName: input.counterpartyName ?? null,
      allowNegativeBalance: input.allowNegativeBalance ?? false,
      overrideReason: input.overrideReason ?? null,
      purchaseOrderId: input.purchaseOrderId ?? null,
      supplierId: entry.supplierId,
      balanceAfterPayment: input.purchaseOrderId ? round2((await getPurchaseOrderPayable(input.purchaseOrderId)).balance) : null,
    },
  });
  return entry;
}

// ─── Gasto pagado con efectivo retenido (prompt-tesoreria-gasto-retenido-y-techo.md T-1) ──
//
// H-1 del doc: createOperatingExpense con registerCashMovement:true exige una
// SESIÓN DE CAJA ABIERTA — pero el efectivo retenido esperando depósito no es
// la gaveta abierta, es dinero de cierres anteriores acumulado en la cuenta
// SAFE. Pagar el diésel con esa plata dejaba el gasto anotado y el efectivo
// contado como si siguiera ahí. Esta vía es la que faltaba.
//
// No se puede reusar recordAccountPaymentTx: rechaza cualquier cuenta que no
// sea type=BANK. Se reimplementa el mismo patrón de lock + guard de saldo no
// negativo (H-2, Fase 1) escrito directo sobre createTreasuryEntryTx, sobre
// la cuenta SAFE.

export const EXPENSE_CATEGORY_COUNTERPARTY: Record<ExpenseCategory, TreasuryCounterpartyType> = {
  PAYROLL: "EMPLOYEE",
  UTILITIES: "SUPPLIER",
  RENT: "SUPPLIER",
  FOOD: "SUPPLIER",
  MAINTENANCE: "SUPPLIER",
  TRANSPORT: "SUPPLIER",
  MARKETING: "SUPPLIER",
  TAXES: "ADJUSTMENT",
  // prompt-caja-gastos-pos-cobro.md Commit 1 — categorías nuevas.
  SUPPLIES: "SUPPLIER",
  CASUAL_LABOR: "EMPLOYEE",
  BANK_FEES: "ADJUSTMENT",
  OTHER: "SUPPLIER",
  EQUIPMENT: "SUPPLIER",
  OWNER_PERSONAL: "ADJUSTMENT",
};

export type RetainedCashExpenseInput = {
  branchId: string;
  category: ExpenseCategory;
  description: string;
  amount: number;
  /**
   * Referencia del comprobante (número de factura/recibo). No hay módulo de
   * documentos/adjuntos en este código base — se pidió (y se decidió, 2026-08-21)
   * una referencia de texto obligatoria en vez de construir un subsistema de
   * carga de archivos nuevo. Siempre obligatoria en esta vía: pagar con
   * efectivo retenido es un desembolso real, no presupuesto.
   */
  receiptReference: string;
  actorUserId: string;
};

async function recordRetainedCashExpenseTx(
  tx: Prisma.TransactionClient,
  input: RetainedCashExpenseInput,
  safeAccountId: string,
) {
  // Lock de fila: mismo patrón que H-2 (Fase 1) — serializa gastos
  // concurrentes sobre la misma caja fuerte antes de leer el saldo.
  await tx.$queryRaw`SELECT id FROM "TreasuryAccount" WHERE id = ${safeAccountId} FOR UPDATE`;

  const [account, inAgg, outAgg] = await Promise.all([
    tx.treasuryAccount.findUniqueOrThrow({ where: { id: safeAccountId }, select: { openingBalance: true } }),
    tx.treasuryEntry.aggregate({ where: { accountId: safeAccountId, direction: "IN" }, _sum: { amount: true } }),
    tx.treasuryEntry.aggregate({ where: { accountId: safeAccountId, direction: "OUT" }, _sum: { amount: true } }),
  ]);
  const balance = computeAccountBalance(
    Number(account.openingBalance),
    Number(inAgg._sum.amount ?? 0),
    Number(outAgg._sum.amount ?? 0),
  );
  if (round2(balance - input.amount) < 0) {
    throw new Error("VALIDATION_ERROR: el gasto dejaría el efectivo retenido en negativo");
  }

  // Eventual, acotado a su propio mes (T-1): un gasto pagado con efectivo
  // retenido es un desembolso puntual, no una línea de presupuesto mensual.
  // effectiveFrom = effectiveTo = hoy evita que contamine el prorrateo de
  // precios de meses futuros (PricingConfig sobre totalMonthlyExpenses).
  const today = new Date();
  const expense = await tx.operatingExpense.create({
    data: {
      branchId: input.branchId,
      category: input.category,
      description: input.description,
      amount: new Prisma.Decimal(input.amount),
      effectiveFrom: today,
      effectiveTo: today,
      createdByUserId: input.actorUserId,
      // prompt-gastos-semana-quincena.md Fase 1 — un desembolso puntual de
      // efectivo retenido es PAID, nunca presupuesto; receiptNumber ya se
      // pedía acá como receiptReference (obligatorio en esta vía) — se
      // enhebra al campo nuevo en vez de dejarlo sin usar.
      kind: "PAID",
      paidAt: today,
      receiptNumber: input.receiptReference,
    },
  });

  const entry = await createTreasuryEntryTx(tx, {
    accountId: safeAccountId,
    direction: "OUT",
    entryType: "EXPENSE",
    counterpartyType: EXPENSE_CATEGORY_COUNTERPARTY[input.category],
    amount: round2(input.amount),
    expensePaymentId: expense.id,
    reference: input.receiptReference,
    notes: input.description,
    createdByUserId: input.actorUserId,
  });

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: input.branchId,
      module: "treasury",
      action: "RETAINED_CASH_EXPENSE_RECORDED",
      entityType: "OperatingExpense",
      entityId: expense.id,
      metadataJson: {
        category: input.category,
        amount: input.amount,
        receiptReference: input.receiptReference,
        treasuryEntryId: entry.id,
        safeAccountId,
      },
    },
  });

  return { expense, treasuryEntry: entry };
}

export type RetainedCashExpenseResult =
  | { status: "RECORDED"; expenseId: string; treasuryEntryId: string }
  | { status: "PENDING_APPROVAL"; requestId: string; created: boolean };

/**
 * Envoltorio público. Bloqueos duros (R-2, ningún control es opcional):
 * sin cuenta SAFE activa → SAFE_ACCOUNT_REQUIRED; sin maxCashExpenseAmount
 * en la política → CASH_EXPENSE_POLICY_REQUIRED (sin política no se inventa
 * un tope). Sobre el tope: no mueve dinero — crea un ApprovalRequest y
 * devuelve PENDING_APPROVAL; la ejecución real vive en
 * executeApprovedRetainedCashExpense, llamada desde
 * /api/approvals/[id]/route.ts al aprobar, igual que STOCK_ADJUSTMENT y
 * DISPATCH_OVERRIDE.
 */
export async function recordRetainedCashExpense(input: RetainedCashExpenseInput): Promise<RetainedCashExpenseResult> {
  if (input.amount <= 0) throw new Error("VALIDATION_ERROR: el monto del gasto debe ser mayor que 0");
  if (!input.receiptReference?.trim()) throw new Error("VALIDATION_ERROR: se requiere una referencia de comprobante");
  if (input.category === "PAYROLL") throw new Error("VALIDATION_ERROR: la planilla no se registra a mano, se sincroniza automáticamente");

  const safeAccount = await findSafeAccountForBranch(prisma, input.branchId);
  if (!safeAccount) throw new Error("SAFE_ACCOUNT_REQUIRED");

  const policy = await prisma.branchDepositPolicy.findUnique({ where: { branchId: input.branchId } });
  if (!policy || policy.maxCashExpenseAmount === null) throw new Error("CASH_EXPENSE_POLICY_REQUIRED");

  const cap = Number(policy.maxCashExpenseAmount);
  if (input.amount > cap) {
    const approval = await approvalService.createRequest({
      branchId: input.branchId,
      requestedByUserId: input.actorUserId,
      type: APPROVAL_REQUEST_TYPES.OPERATION_OVERRIDE,
      referenceType: "RETAINED_CASH_EXPENSE",
      referenceId: randomUUID(),
      reason: input.description,
      payloadJson: {
        branchId: input.branchId,
        category: input.category,
        description: input.description,
        amount: input.amount,
        receiptReference: input.receiptReference,
        safeAccountId: safeAccount.id,
        cap,
      },
    });
    return { status: "PENDING_APPROVAL", requestId: approval.requestId, created: approval.created };
  }

  const { expense, treasuryEntry } = await prisma.$transaction((tx) => recordRetainedCashExpenseTx(tx, input, safeAccount.id));
  return { status: "RECORDED", expenseId: expense.id, treasuryEntryId: treasuryEntry.id };
}

/** Llamada desde /api/approvals/[id]/route.ts cuando referenceType === "RETAINED_CASH_EXPENSE" y decision === "APPROVE". */
export async function executeApprovedRetainedCashExpense(input: {
  actorUserId: string;
  payload: { branchId: string; category: ExpenseCategory; description: string; amount: number; receiptReference: string; safeAccountId: string };
}) {
  const { expense, treasuryEntry } = await prisma.$transaction((tx) =>
    recordRetainedCashExpenseTx(
      tx,
      {
        branchId: input.payload.branchId,
        category: input.payload.category,
        description: input.payload.description,
        amount: input.payload.amount,
        receiptReference: input.payload.receiptReference,
        actorUserId: input.actorUserId,
      },
      input.payload.safeAccountId,
    ),
  );
  return { expenseId: expense.id, treasuryEntryId: treasuryEntry.id };
}

/**
 * No borra nada — escribe un TreasuryEntry inverso (mismo expensePaymentId,
 * así queda ligado al original) y marca el OperatingExpense inactivo. El
 * acumulado retenido vuelve a subir por la misma vía por la que bajó.
 */
/**
 * prompt-seguridad-basica.md (seguimiento) — sin lock ni CAS: una doble
 * anulación concurrente podía pasar el chequeo `isActive` dos veces y
 * escribir DOS asientos de reversión para el mismo gasto. Ahora bloquea la
 * fila (FOR UPDATE), relee isActive BAJO el lock, y el `updateMany`
 * condicional corre ANTES de tocar tesorería: el asiento de reversión solo
 * se crea si este intento realmente ganó la desactivación (count===1). El
 * segundo intento recibe ALREADY_PROCESSED sin escribir nada.
 */
export async function voidRetainedCashExpenseTx(
  tx: Prisma.TransactionClient,
  input: { expenseId: string; actorUserId: string; reason: string },
) {
  if (!input.reason?.trim()) throw new Error("VALIDATION_ERROR: se requiere una razón de anulación");

  await tx.$queryRaw`SELECT id FROM "OperatingExpense" WHERE id = ${input.expenseId} FOR UPDATE`;

  const expense = await tx.operatingExpense.findUniqueOrThrow({ where: { id: input.expenseId } });
  if (!expense.isActive) throw new Error("ALREADY_PROCESSED");

  const originalEntry = await tx.treasuryEntry.findUnique({ where: { expensePaymentId: input.expenseId } });
  if (!originalEntry) throw new Error("VALIDATION_ERROR: este gasto no tiene una entrada de tesorería asociada (no se pagó con efectivo retenido)");

  const updateResult = await tx.operatingExpense.updateMany({
    where: { id: input.expenseId, isActive: true },
    data: { isActive: false },
  });
  if (updateResult.count === 0) throw new Error("ALREADY_PROCESSED");

  const reversal = await createTreasuryEntryTx(tx, {
    accountId: originalEntry.accountId,
    direction: "IN",
    entryType: "RECONCILIATION",
    counterpartyType: "ADJUSTMENT",
    amount: Number(originalEntry.amount),
    reference: originalEntry.reference,
    notes: `Anulación: ${input.reason}`,
    createdByUserId: input.actorUserId,
  });

  await tx.auditLog.create({
    data: {
      actorUserId: input.actorUserId,
      branchId: expense.branchId,
      module: "treasury",
      action: "RETAINED_CASH_EXPENSE_VOIDED",
      entityType: "OperatingExpense",
      entityId: expense.id,
      metadataJson: {
        reason: input.reason,
        originalTreasuryEntryId: originalEntry.id,
        reversalTreasuryEntryId: reversal.id,
        amount: originalEntry.amount.toString(),
      } as unknown as Prisma.InputJsonValue,
    },
  });

  return { expenseId: expense.id, reversalTreasuryEntryId: reversal.id };
}

export async function voidRetainedCashExpense(input: { expenseId: string; actorUserId: string; reason: string }) {
  return prisma.$transaction((tx) => voidRetainedCashExpenseTx(tx, input));
}
