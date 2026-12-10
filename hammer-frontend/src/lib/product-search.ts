// Búsqueda de productos — versión cliente (sin Prisma) del módulo
// compartido hammer-api/src/modules/catalog/product-search.ts. Se porta en
// vez de importar directamente porque hammer-frontend y hammer-api son
// paquetes npm separados sin workspace compartido. Mantener el mismo
// criterio en ambos lados: tokenizar + exigir todos los tokens + ranking
// simple + agrupar por primera palabra del nombre.

/**
 * Parte la búsqueda en palabras: recorta espacios, separa por espacios en
 * blanco, descarta vacíos, normaliza a mayúsculas. "LIJA METAL" → ["LIJA", "METAL"].
 */
export function tokenize(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .map((token) => token.toUpperCase())
    .filter((token) => token.length > 0);
}

/** Igual que el backend (product-search.ts): MAYÚSCULAS, sin tildes, sin comillas, "2"X 2"" → "2X2". */
export function normalizeSearchText(text: string): string {
  return text.toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/["”]/g, "").replace(/\s*X\s*(\d)/g, "X$1");
}

function stemSearchToken(token: string): string {
  const inch = token.match(/^(\d+(?:[./]\d+)?)(?:P|PULG|PULGADAS?|')$/);
  if (inch) return inch[1];
  if (/^[A-Z]{4,}$/.test(token)) {
    if (token.length >= 6 && /[NRLD]ES$/.test(token)) return token.slice(0, -2);
    if (token.endsWith("S")) return token.slice(0, -1);
  }
  return token;
}

/** Igual que el backend: sin tildes ni comillas, plural → singular, "2P" → "2". */
export function searchTokens(query: string): string[] {
  return [...new Set(normalizeSearchText(query.trim()).split(/\s+/).map(stemSearchToken).filter(Boolean))];
}

type SearchableItem = {
  name: string;
  sku: string;
  barcode?: string | null;
  // prompt-codigos-y-duplicados.md Fase 1 — códigos secundarios (otro
  // proveedor, empaque nuevo), para que la búsqueda offline del POS
  // encuentre el producto por cualquiera de ellos, no solo el principal.
  barcodes?: string[];
  categoryName?: string | null;
};

/** Todos los tokens deben aparecer en al menos uno de los campos buscables. */
export function matchesAllTokens(item: SearchableItem, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const words = searchTokens(tokens.join(" "));
  const name = normalizeSearchText(item.name);
  const sku = item.sku.toUpperCase();
  const barcode = (item.barcode ?? "").toUpperCase();
  const otherBarcodes = (item.barcodes ?? []).map((b) => b.toUpperCase());
  const categoryName = normalizeSearchText(item.categoryName ?? "");
  return words.every((token) =>
    name.includes(token) || sku.includes(token) || barcode.includes(token) || otherBarcodes.some((b) => b.includes(token)) || categoryName.includes(token),
  );
}

/**
 * Mismo ranking que el módulo del backend: empieza-con > contiene-frase >
 * todos-los-tokens-en-el-nombre > matchea-por-sku > resto (categoría/otros).
 */
export function rankProductMatches<T extends SearchableItem>(products: T[], query: string): T[] {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return products;

  const queryUpper = normalizeSearchText(query.trim());

  function rankOf(product: T): number {
    const nameUpper = normalizeSearchText(product.name);
    if (nameUpper.startsWith(queryUpper)) return 1;
    if (nameUpper.includes(queryUpper)) return 2;
    if (tokens.every((token) => nameUpper.includes(token))) return 3;
    const skuUpper = product.sku.toUpperCase();
    if (tokens.every((token) => skuUpper.includes(token))) return 4;
    return 5;
  }

  return products
    .map((product, index) => ({ product, index, rank: rankOf(product) }))
    .sort((a, b) => a.rank - b.rank || a.product.name.localeCompare(b.product.name) || a.index - b.index)
    .map((entry) => entry.product);
}

export type FamilyGroup<T> = {
  family: string;
  categoryName: string | null;
  items: T[];
};

const OTHER_MATCHES_FAMILY = "Otras coincidencias";

function firstWordOf(name: string): string {
  const trimmed = name.trim();
  const spaceIndex = trimmed.search(/\s/);
  return spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
}

function toTitleCase(word: string): string {
  if (!word) return word;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

/**
 * Agrupa por la primera palabra del nombre. Asume `products` ya viene
 * ordenado por relevancia (rankProductMatches): la familia del primer
 * producto es la dominante — todo lo que no la comparte (típicamente
 * porque solo matcheó por categoría) va a "Otras coincidencias" al final.
 */
export function groupProductsByFamily<T extends { name: string; categoryName?: string | null }>(
  products: T[],
): FamilyGroup<T>[] {
  if (products.length === 0) return [];

  const dominantFamilyKey = firstWordOf(products[0].name).toUpperCase();
  const dominantGroup: FamilyGroup<T> = {
    family: toTitleCase(firstWordOf(products[0].name)),
    categoryName: products[0].categoryName ?? null,
    items: [],
  };
  const otherMatches: T[] = [];

  for (const product of products) {
    if (firstWordOf(product.name).toUpperCase() === dominantFamilyKey) {
      dominantGroup.items.push(product);
    } else {
      otherMatches.push(product);
    }
  }

  const groups: FamilyGroup<T>[] = [dominantGroup];
  if (otherMatches.length > 0) {
    groups.push({ family: OTHER_MATCHES_FAMILY, categoryName: null, items: otherMatches });
  }
  return groups;
}
