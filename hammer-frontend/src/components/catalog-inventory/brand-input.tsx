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
