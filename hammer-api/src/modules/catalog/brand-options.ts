import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { normalizeBrand } from "@/modules/catalog/brand-name";

type Db = PrismaClient | Prisma.TransactionClient;

/** Marca de la línea: la pedida (debe ser una marca activa del producto) o, si el producto tiene una sola, esa. */
export function pickLineBrand(activeBrands: string[], requested?: string | null): string | null {
  const want = normalizeBrand(requested);
  if (want) {
    if (!activeBrands.includes(want)) throw new Error("VALIDATION_ERROR: esa marca no está registrada en el producto.");
    return want;
  }
  return activeBrands.length === 1 ? activeBrands[0] : null;
}

export async function resolveLineBrand(db: Db, productId: string, requested?: string | null): Promise<string | null> {
  const rows = await db.productBrandOption.findMany({ where: { productId, isActive: true }, select: { brand: true } });
  return pickLineBrand(rows.map((r) => r.brand), requested);
}

export function listBrandOptions(productId: string) {
  return prisma.productBrandOption.findMany({
    where: { productId, isActive: true },
    select: { id: true, brand: true, supplierId: true, supplier: { select: { name: true, commercialName: true } } },
    orderBy: { brand: "asc" },
  });
}

/** Agrega (o reactiva) una marca del producto y su proveedor. */
export async function upsertBrandOption(db: Db, input: { productId: string; brand: string; supplierId?: string | null }) {
  const brand = normalizeBrand(input.brand);
  if (!brand) throw new Error("VALIDATION_ERROR: escribe la marca.");
  return db.productBrandOption.upsert({
    where: { productId_brand: { productId: input.productId, brand } },
    create: { productId: input.productId, brand, supplierId: input.supplierId ?? null },
    update: { isActive: true, ...(input.supplierId !== undefined ? { supplierId: input.supplierId } : {}) },
  });
}

export async function deactivateBrandOption(productId: string, optionId: string) {
  const r = await prisma.productBrandOption.updateMany({ where: { id: optionId, productId }, data: { isActive: false } });
  if (r.count === 0) throw new Error("NOT_FOUND");
}
