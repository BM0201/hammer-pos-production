import type { ReplenishmentMode } from "@/modules/inventory/replenishment-params-service";

/** Cálculo puro de reposición por (sucursal, producto) y reparto entre sucursales. Sin base de datos. */

export type ReplenishmentSeverity = "CRITICAL" | "LOW" | "COVERED";
export type DemandSource = "OWN" | "NETWORK" | "NONE";

const DEFAULT_LEAD_TIME_DAYS = 7;

function money(value: number) {
  return Math.round(value * 100) / 100;
}

export type BranchProductInput = {
  stock: number;
  ownDailyDemand: number;
  /** Promedio diario por sucursal que sí lo vende; solo se usa si la sucursal vende, nunca ha tenido ventas propias del producto y está en cero. */
  networkDailyDemand: number;
  /** false = bodega: no tiene ventas propias, así que no se le inventa demanda. */
  branchSells: boolean;
  safetyDays: number;
  coverageDays: number;
  mode: ReplenishmentMode;
  manual?: { reorderPoint: number; targetQuantity: number; safetyStock: number; leadTimeDays: number | null };
  floorReorderPoint?: number;
  floorMaxStock?: number;
  inbound: number;
  /** Cantidad ya prometida a otra sucursal en traslados sin despachar. */
  outgoing: number;
};

export type BranchProductResult = {
  dailyDemand: number;
  demandSource: DemandSource;
  leadTimeDays: number;
  reorderPoint: number;
  targetQuantity: number;
  grossNeed: number;
  netNeed: number;
  surplus: number;
  daysLeft: number | null;
  severity: ReplenishmentSeverity | null;
};

export function evaluateBranchProduct(input: BranchProductInput): BranchProductResult {
  const stock = input.stock;
  let dailyDemand = input.ownDailyDemand;
  let demandSource: DemandSource = dailyDemand > 0 ? "OWN" : "NONE";
  if (demandSource === "NONE" && input.branchSells && stock <= 0 && input.networkDailyDemand > 0) {
    dailyDemand = input.networkDailyDemand;
    demandSource = "NETWORK";
  }

  let leadTimeDays = DEFAULT_LEAD_TIME_DAYS;
  let reorderPoint: number;
  let targetQuantity: number;
  if (input.mode === "MANUAL_OVERRIDE" && input.manual) {
    leadTimeDays = Math.max(1, input.manual.leadTimeDays ?? DEFAULT_LEAD_TIME_DAYS);
    reorderPoint = input.manual.reorderPoint;
    targetQuantity = input.manual.targetQuantity + input.manual.safetyStock;
  } else {
    reorderPoint = Math.max(dailyDemand * (leadTimeDays + input.safetyDays), input.floorReorderPoint ?? 0);
    targetQuantity = Math.max(dailyDemand * (leadTimeDays + input.safetyDays + input.coverageDays), reorderPoint, input.floorMaxStock ?? 0);
  }

  const daysLeft = dailyDemand > 0 ? Math.max(0, stock) / dailyDemand : null;
  const isCritical = daysLeft !== null && daysLeft < leadTimeDays;
  const belowReorder = stock <= reorderPoint;
  const missing = Math.max(0, money(targetQuantity - stock));
  // Solo falta si ya bajó del punto de pedido; estar en 0 con punto 0 no es una falta.
  const grossNeed = input.mode !== "EXCLUDED" && (isCritical || belowReorder) ? missing : 0;
  const netNeed = Math.max(0, money(grossNeed - input.inbound));
  // Quien regala se queda con lo que él mismo necesita.
  const surplus = Math.max(0, Math.floor(stock - targetQuantity - input.outgoing));

  let severity: ReplenishmentSeverity | null = null;
  if (grossNeed > 0 && netNeed <= 0) severity = "COVERED";
  // Lo que aquí nunca se ha vendido es una idea, no una urgencia.
  else if (netNeed > 0) severity = isCritical && demandSource === "OWN" ? "CRITICAL" : "LOW";

  return {
    dailyDemand,
    demandSource,
    leadTimeDays,
    reorderPoint: money(reorderPoint),
    targetQuantity: money(targetQuantity),
    grossNeed,
    netNeed,
    surplus,
    daysLeft,
    severity,
  };
}

export type AllocationPosition = { branchId: string; sells: boolean; need: number; surplus: number; daysLeft: number | null };
export type TransferAllocation = { fromBranchId: string; toBranchId: string; quantity: number };

/**
 * Reparte el sobrante de un producto entre las sucursales que lo necesitan.
 * Atiende primero a quien se queda antes sin producto, sacando primero de la
 * bodega (no vende) y después de quien más tiene. El mismo sobrante nunca se
 * ofrece dos veces.
 */
export function allocateTransfers(positions: AllocationPosition[]): TransferAllocation[] {
  const donors = positions.filter((p) => p.surplus >= 1).map((p) => ({ ...p }));
  const needs = positions
    .filter((p) => p.need > 0)
    .sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity) || b.need - a.need);

  const result: TransferAllocation[] = [];
  for (const target of needs) {
    let remaining = Math.ceil(target.need);
    donors.sort((a, b) => Number(a.sells) - Number(b.sells) || b.surplus - a.surplus);
    for (const donor of donors) {
      if (remaining <= 0) break;
      if (donor.branchId === target.branchId) continue;
      const quantity = Math.min(remaining, Math.floor(donor.surplus));
      if (quantity < 1) continue;
      result.push({ fromBranchId: donor.branchId, toBranchId: target.branchId, quantity });
      donor.surplus -= quantity;
      remaining -= quantity;
    }
  }
  return result;
}
