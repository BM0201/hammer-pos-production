import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { composeProductName } from "@/modules/catalog/brand-name";
import { upsertBrandOption } from "@/modules/catalog/brand-options";
import { createProduct } from "@/modules/catalog/service";

type Db = PrismaClient | Prisma.TransactionClient;

export type ProductSizeRow = {
  id: string;
  sku: string;
  name: string;
  size: string | null;
  isActive: boolean;
  standardSalePrice: string;
  /** Existencia por sucursal (código → cantidad). */
  stock: Record<string, number>;
};

/**
 * Medidas de un mismo producto (ANCLAS NIVELACION 1MM / 2MM): productos
 * aparte, cada uno con su existencia, unidos por sizeGroupId (el id del primero).
 */
export async function listProductSizes(productId: string, db: Db = prisma): Promise<ProductSizeRow[]> {
  const me = await db.product.findUniqueOrThrow({ where: { id: productId }, select: { id: true, sizeGroupId: true } });
  const group = me.sizeGroupId ?? me.id;
  const rows = await db.product.findMany({
    where: { OR: [{ sizeGroupId: group }, { id: group }] },
    select: { id: true, sku: true, name: true, size: true, isActive: true, standardSalePrice: true, inventoryBalances: { select: { quantityOnHand: true, branch: { select: { code: true } } } } },
    orderBy: { name: "asc" },
  });
  return rows.map((r) => ({
    id: r.id, sku: r.sku, name: r.name, size: r.size, isActive: r.isActive, standardSalePrice: r.standardSalePrice.toString(),
    stock: Object.fromEntries(r.inventoryBalances.map((b) => [b.branch.code, Number(b.quantityOnHand)])),
  }));
}

/** Crea otra medida del producto: mismo nombre base, categoría, unidad y marcas; existencia propia. */
export async function addProductSize(input: { productId: string; size: string; standardSalePrice?: number; actorUserId: string }): Promise<ProductSizeRow[]> {
  const source = await prisma.product.findUniqueOrThrow({
    where: { id: input.productId },
    select: { id: true, name: true, brand: true, size: true, sizeGroupId: true, categoryId: true, unit: true, allowsFraction: true, standardSalePrice: true, brandOptions: { where: { isActive: true }, select: { brand: true, supplierId: true } } },
  });
  const base = composeProductName(source.name, {}, source);
  const group = source.sizeGroupId ?? source.id;
  const exists = await prisma.product.findFirst({ where: { OR: [{ sizeGroupId: group }, { id: group }], size: { equals: input.size.trim().toUpperCase() } }, select: { name: true } });
  if (exists) throw new Error(`VALIDATION_ERROR: Ya existe esa medida: ${exists.name}.`);

  const created = await createProduct({
    name: base, brand: source.brand, size: input.size, categoryId: source.categoryId, unit: source.unit, allowsFraction: source.allowsFraction,
    standardSalePrice: input.standardSalePrice ?? Number(source.standardSalePrice), isTimber: false, actorUserId: input.actorUserId,
  });
  await prisma.$transaction(async (tx) => {
    await tx.product.update({ where: { id: source.id }, data: { sizeGroupId: group } });
    await tx.product.update({ where: { id: created.id }, data: { sizeGroupId: group } });
    for (const b of source.brandOptions) await upsertBrandOption(tx, { productId: created.id, brand: b.brand, supplierId: b.supplierId });
  });
  return listProductSizes(created.id);
}
