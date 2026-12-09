import { prisma } from "@/lib/prisma";

/**
 * Venta rápida (atajo en Vender): una receta con este tipo NO se produce —
 * al vender su producto terminado (ej. SACO DE ARENA) la venta lleva sus
 * insumos (2 LATA DE ARENA + 1 SACOS). El producto del atajo nunca tiene
 * existencia propia: se puede vender tantas veces como alcancen sus partes.
 */
export const SALE_KIT_RECIPE_TYPE = "SALE_KIT";

export type SaleKit = { productId: string; components: Array<{ productId: string; perUnit: number }> };

type RecipeReader = Pick<typeof prisma, "productionRecipe">;

export async function getSaleKits(productIds: string[], db: RecipeReader = prisma): Promise<Map<string, SaleKit>> {
  if (productIds.length === 0) return new Map();
  const recipes = await db.productionRecipe.findMany({
    where: { finishedProductId: { in: productIds }, isActive: true, recipeType: SALE_KIT_RECIPE_TYPE },
    select: { finishedProductId: true, expectedQuantity: true, inputs: { select: { inputProductId: true, quantity: true } } },
    orderBy: { updatedAt: "desc" },
  });
  const kits = new Map<string, SaleKit>();
  for (const r of recipes) {
    if (kits.has(r.finishedProductId) || r.expectedQuantity <= 0) continue;
    const components = r.inputs
      // Un atajo que se contiene a sí mismo se abriría sin fin.
      .filter((i) => i.quantity > 0 && i.inputProductId !== r.finishedProductId)
      .map((i) => ({ productId: i.inputProductId, perUnit: i.quantity / r.expectedQuantity }));
    if (components.length > 0) kits.set(r.finishedProductId, { productId: r.finishedProductId, components });
  }
  return kits;
}

/** Cuántos atajos completos alcanzan con lo que hay de cada parte. */
export function saleKitUnitsAvailable(kit: SaleKit, availableByProductId: Map<string, number>): number {
  let units = Infinity;
  for (const c of kit.components) {
    units = Math.min(units, Math.floor((availableByProductId.get(c.productId) ?? 0) / c.perUnit + 1e-9));
  }
  return Number.isFinite(units) ? Math.max(0, units) : 0;
}
