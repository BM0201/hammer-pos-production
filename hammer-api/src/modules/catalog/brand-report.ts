/**
 * Reporte por marca — puro. Las existencias son del producto; la marca viene
 * de cada venta (SaleOrderLine.brand) y de cada entrada (linesJson.brand).
 * shortcut: suma cantidades tal como se escribieron (no convierte unidad de entrada a unidad de venta); cambiar si se cargan marcas en presentaciones con factor.
 */
export type BrandSale = { productId: string; productName: string; brand: string; quantity: number; revenue: number; unitCostSnapshot: number | null };
export type BrandPurchase = { productId: string; productName: string; brand: string; quantity: number; unitCost: number | null };
export type BrandQty = { productId: string; brand: string; quantity: number };

export type BrandReportRow = {
  productId: string;
  productName: string;
  brand: string;
  soldUnits: number;
  revenue: number;
  /** null = no hay costo para calcularla. */
  profit: number | null;
  marginPercent: number | null;
  /** % de las unidades vendidas del producto (con marca) que fueron de esta marca. */
  shareOfProduct: number;
  /** Costo promedio de compra de esta marca (entradas con costo); null si nunca se anotó. */
  brandUnitCost: number | null;
  enteredUnits: number;
  /** Entró − vendió con esta marca, desde que se anota la marca. Aproximado. */
  estimatedStock: number;
};

export type BrandTotal = { brand: string; soldUnits: number; revenue: number; profit: number | null; marginPercent: number | null; products: number };

const r2 = (n: number) => Math.round(n * 100) / 100;
const key = (productId: string, brand: string) => `${productId}\u0000${brand}`;

export function buildBrandReport(input: { sales: BrandSale[]; purchases: BrandPurchase[]; soldAllTime: BrandQty[] }): { rows: BrandReportRow[]; brands: BrandTotal[] } {
  const rows = new Map<string, BrandReportRow & { _costKnown: boolean; _costQty: number; _costSum: number }>();
  const row = (productId: string, productName: string, brand: string) => {
    const k = key(productId, brand);
    let r = rows.get(k);
    if (!r) {
      r = { productId, productName, brand, soldUnits: 0, revenue: 0, profit: 0, marginPercent: null, shareOfProduct: 0, brandUnitCost: null, enteredUnits: 0, estimatedStock: 0, _costKnown: true, _costQty: 0, _costSum: 0 };
      rows.set(k, r);
    }
    return r;
  };

  for (const p of input.purchases) {
    const r = row(p.productId, p.productName, p.brand);
    r.enteredUnits += p.quantity;
    if (p.unitCost !== null && p.unitCost > 0) { r._costQty += p.quantity; r._costSum += p.quantity * p.unitCost; }
  }
  for (const r of rows.values()) r.brandUnitCost = r._costQty > 0 ? r._costSum / r._costQty : null;

  for (const s of input.sales) {
    const r = row(s.productId, s.productName, s.brand);
    r.soldUnits += s.quantity;
    r.revenue += s.revenue;
    const unitCost = r.brandUnitCost ?? s.unitCostSnapshot;
    if (unitCost === null) r._costKnown = false;
    else r.profit = (r.profit ?? 0) + s.revenue - s.quantity * unitCost;
  }

  const soldAll = new Map<string, number>();
  for (const q of input.soldAllTime) soldAll.set(key(q.productId, q.brand), (soldAll.get(key(q.productId, q.brand)) ?? 0) + q.quantity);
  const soldByProduct = new Map<string, number>();
  for (const r of rows.values()) soldByProduct.set(r.productId, (soldByProduct.get(r.productId) ?? 0) + r.soldUnits);

  const out: BrandReportRow[] = [];
  for (const r of rows.values()) {
    const profit = r._costKnown && r.soldUnits > 0 ? r2(r.profit ?? 0) : null;
    const productSold = soldByProduct.get(r.productId) ?? 0;
    out.push({
      productId: r.productId, productName: r.productName, brand: r.brand,
      soldUnits: r.soldUnits, revenue: r2(r.revenue), profit,
      marginPercent: profit !== null && r.revenue > 0 ? r2((profit / r.revenue) * 100) : null,
      shareOfProduct: productSold > 0 ? r2((r.soldUnits / productSold) * 100) : 0,
      brandUnitCost: r.brandUnitCost !== null ? r2(r.brandUnitCost) : null,
      enteredUnits: r.enteredUnits,
      estimatedStock: r.enteredUnits - (soldAll.get(key(r.productId, r.brand)) ?? 0),
    });
  }
  out.sort((a, b) => a.productName.localeCompare(b.productName) || b.soldUnits - a.soldUnits);

  const byBrand = new Map<string, BrandTotal & { _unknown: boolean; _products: Set<string> }>();
  for (const r of out) {
    const t = byBrand.get(r.brand) ?? { brand: r.brand, soldUnits: 0, revenue: 0, profit: 0, marginPercent: null, products: 0, _unknown: false, _products: new Set<string>() };
    t.soldUnits += r.soldUnits; t.revenue += r.revenue; t._products.add(r.productId);
    if (r.soldUnits > 0) { if (r.profit === null) t._unknown = true; else t.profit = (t.profit ?? 0) + r.profit; }
    byBrand.set(r.brand, t);
  }
  const brands = [...byBrand.values()].map((t) => {
    const profit = t._unknown ? null : r2(t.profit ?? 0);
    return { brand: t.brand, soldUnits: t.soldUnits, revenue: r2(t.revenue), profit, marginPercent: profit !== null && t.revenue > 0 ? r2((profit / t.revenue) * 100) : null, products: t._products.size };
  }).sort((a, b) => b.revenue - a.revenue);
  return { rows: out, brands };
}
