/** Lógica pura de "Qué falta": arma los envíos y las compras a partir de las sugerencias de la red. */

export type ReplenishmentSource = {
  type: "TRANSFER" | "PRODUCTION" | "PURCHASE";
  quantity: number;
  branchId?: string;
  branchName?: string;
  supplierId?: string | null;
  supplierName?: string | null;
};

export type ReplenishmentSignal = {
  productId: string;
  sku: string;
  name: string;
  branchId: string;
  stockOnHand: number;
  averageDailyDemand: number;
  demandSource: "OWN" | "NETWORK" | "NONE";
  coverageDaysRemaining: number | null;
  inboundQuantity: number;
  netNeed: number;
  severity: "CRITICAL" | "LOW" | "COVERED";
  sources: ReplenishmentSource[];
  [key: string]: unknown;
};

export type ReplenishmentProduct = {
  productId: string;
  sku: string;
  name: string;
  unit: string | null;
  packageUnit: { label: string; factor: number } | null;
  stocks: Array<{ branchId: string; stock: number; surplus: number }>;
  signals: ReplenishmentSignal[];
};

export type ReplenishmentNetwork = {
  generatedAt: string;
  branches: Array<{ id: string; code: string; name: string; sells: boolean }>;
  products: ReplenishmentProduct[];
};

export type SuggestionRow = {
  key: string;
  product: ReplenishmentProduct;
  signal: ReplenishmentSignal;
  source: ReplenishmentSource;
  quantity: number;
  /** Idea: aquí no se ha vendido, pero en otra tienda sí. */
  isIdea: boolean;
};

export type MoveGroup = { key: string; fromBranchId: string; toBranchId: string; rows: SuggestionRow[]; ideas: SuggestionRow[] };
export type BuyGroup = { branchId: string; rows: SuggestionRow[]; ideas: SuggestionRow[] };

export function buildSuggestions(network: ReplenishmentNetwork, branchId: string | null) {
  const moves = new Map<string, MoveGroup>();
  const buys = new Map<string, BuyGroup>();
  const coming: ReplenishmentSignal[] = [];

  for (const product of network.products) {
    for (const signal of product.signals) {
      if (signal.severity === "COVERED") {
        if (!branchId || signal.branchId === branchId) coming.push(signal);
        continue;
      }
      for (const source of signal.sources) {
        const from = source.type === "TRANSFER" ? source.branchId! : null;
        if (branchId && signal.branchId !== branchId && from !== branchId) continue;
        const isIdea = signal.demandSource === "NETWORK";
        const row: SuggestionRow = {
          key: `${product.productId}:${from ?? source.type}:${signal.branchId}`,
          product, signal, source, quantity: source.quantity, isIdea,
        };
        let group: MoveGroup | BuyGroup;
        if (from) {
          const key = `${from}:${signal.branchId}`;
          group = moves.get(key) ?? { key, fromBranchId: from, toBranchId: signal.branchId, rows: [], ideas: [] };
          moves.set(key, group as MoveGroup);
        } else {
          group = buys.get(signal.branchId) ?? { branchId: signal.branchId, rows: [], ideas: [] };
          buys.set(signal.branchId, group);
        }
        (isIdea ? group.ideas : group.rows).push(row);
      }
    }
  }

  const byUrgency = (a: SuggestionRow, b: SuggestionRow) =>
    (a.signal.coverageDaysRemaining ?? Infinity) - (b.signal.coverageDaysRemaining ?? Infinity)
    || b.signal.averageDailyDemand - a.signal.averageDailyDemand
    || a.product.name.localeCompare(b.product.name, "es");
  for (const group of [...moves.values(), ...buys.values()]) { group.rows.sort(byUrgency); group.ideas.sort(byUrgency); }

  const bySize = (a: { rows: unknown[]; ideas: unknown[] }, b: { rows: unknown[]; ideas: unknown[] }) => b.rows.length - a.rows.length || b.ideas.length - a.ideas.length;
  return { moves: [...moves.values()].sort(bySize), buys: [...buys.values()].sort(bySize), coming };
}

/** Cuántos productos le faltan a cada sucursal (sin contar ideas) y cuántos de esos se pueden mandar de otra. */
export function countByBranch(network: ReplenishmentNetwork) {
  return new Map(network.branches.map((branch) => {
    const missing = network.products.flatMap((p) => p.signals).filter((s) => s.branchId === branch.id && s.severity !== "COVERED" && s.demandSource !== "NETWORK");
    const canSend = missing.filter((s) => s.sources.some((x) => x.type === "TRANSFER")).length;
    const gives = network.products.filter((p) => p.signals.some((s) => s.sources.some((x) => x.type === "TRANSFER" && x.branchId === branch.id))).length;
    return [branch.id, { missing: missing.length, canSend, gives }];
  }));
}

/** "≈ 2 QUINTAL" para productos que también vienen en paquete; null si no llega ni a medio paquete. */
export function packageEquivalent(product: Pick<ReplenishmentProduct, "packageUnit">, quantity: number): string | null {
  const unit = product.packageUnit;
  if (!unit || unit.factor <= 1 || !(quantity >= unit.factor / 2)) return null;
  return `≈ ${Math.round((quantity / unit.factor) * 10) / 10} ${unit.label.toLowerCase()}`;
}
