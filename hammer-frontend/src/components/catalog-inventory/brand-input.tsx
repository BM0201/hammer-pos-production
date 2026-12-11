"use client";

import { useEffect, useState } from "react";
import { apiFetch, unwrapApiData } from "@/lib/client/api";

/** Quita " (MARCA)" del final del nombre — el servidor lo vuelve a poner al guardar (brand-name.ts). */
export function nameWithoutBrand(name: string, brand?: string | null): string {
  const b = (brand ?? "").trim().toUpperCase();
  const suffix = ` (${b})`;
  return b && name.toUpperCase().endsWith(suffix) ? name.slice(0, -suffix.length).trim() : name;
}

// Una sola consulta por carga de página aunque haya muchos campos (hoja de entrada).
let brandsRequest: Promise<string[]> | null = null;

/** Campo Marca: escoger de las marcas ya registradas o escribir una nueva. */
export function BrandInput({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  const [brands, setBrands] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    brandsRequest ??= apiFetch("/api/catalog/brands")
      .then(async (r) => (r.ok ? (unwrapApiData(await r.json()) as string[]) : []))
      .catch(() => { brandsRequest = null; return [] as string[]; });
    brandsRequest
      .then((list) => { if (alive) setBrands(list); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return (
    <>
      <input
        id={id}
        className="hm-input h-10 w-full uppercase"
        list={`${id}-list`}
        value={value}
        placeholder="GENERICA, STANLEY, TRUPER…"
        aria-label="Marca"
        onChange={(e) => onChange(e.target.value.toUpperCase())}
      />
      <datalist id={`${id}-list`}>
        {brands.map((b) => <option key={b} value={b} />)}
      </datalist>
    </>
  );
}

/** Quita " MEDIDA" del final (después de quitar la marca) — el servidor arma "BASE MEDIDA (MARCA)" al guardar. */
export function nameBase(name: string, brand?: string | null, size?: string | null): string {
  const n = nameWithoutBrand(name, brand);
  const s = (size ?? "").trim().toUpperCase();
  return s && n.toUpperCase().endsWith(` ${s}`) ? n.slice(0, -(s.length + 1)).trim() : n;
}

/** Cómo se verá el nombre guardado. */
export function previewName(base: string, size: string, brand: string): string {
  return `${base.trim() || "…"}${size.trim() ? ` ${size.trim().toUpperCase()}` : ""}${brand.trim() ? ` (${brand.trim().toUpperCase()})` : ""}`;
}

/** Campo Medida: "2MM", "1/2", "4X4". Cada medida es su propio producto con su existencia. */
export function SizeInput({ id, value, onChange }: { id: string; value: string; onChange: (v: string) => void }) {
  return <input id={id} className="hm-input h-10 w-full uppercase" value={value} placeholder="2MM, 1/2, 4X4…" aria-label="Medida" onChange={(e) => onChange(e.target.value.toUpperCase())} />;
}
