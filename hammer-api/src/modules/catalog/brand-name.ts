/**
 * Marca del producto. Se guarda en Product.brand y el nombre la lleva al final
 * entre paréntesis ("BISAGRAS PAR 2X2 (STANLEY)"): así se ve igual en Vender,
 * recibos y reportes sin tocar cada pantalla, y la búsqueda por texto la encuentra.
 */
export function normalizeBrand(brand: string | null | undefined): string | null {
  const b = (brand ?? "").replace(/[()]/g, " ").replace(/\s+/g, " ").trim().toUpperCase();
  return b || null;
}

/** Quita " (MARCA)" del final del nombre si es esa marca. */
export function stripBrandSuffix(name: string, brand: string | null | undefined): string {
  const b = normalizeBrand(brand);
  const n = name.replace(/\s+/g, " ").trim();
  if (!b) return n;
  const suffix = ` (${b})`;
  return n.toUpperCase().endsWith(suffix) ? n.slice(0, -suffix.length).trim() : n;
}

/** Nombre final: base sin marca(s) vieja/nueva + " (MARCA)". */
export function composeBrandName(name: string, brand: string | null | undefined, previousBrand?: string | null): string {
  const b = normalizeBrand(brand);
  const base = stripBrandSuffix(stripBrandSuffix(name, previousBrand), b);
  return b ? `${base} (${b})` : base;
}
