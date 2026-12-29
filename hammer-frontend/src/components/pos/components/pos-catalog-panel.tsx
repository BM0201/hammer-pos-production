"use client";

import { money } from "@/lib/format";
import { useState, type Dispatch, type KeyboardEvent, type SetStateAction } from "react";
import { Search, ScanLine } from "lucide-react";
import { Card } from "@/components/ui/card";
import { CameraScanner } from "@/components/scanner/camera-scanner";
import type { FamilyGroup } from "@/lib/product-search";
import type { ProductRow } from "../types";

type PosCatalogPanelProps = {
  search: string;
  setSearch: (value: string) => void;
  products: ProductRow[];
  productGroups: FamilyGroup<ProductRow>[];
  loadingProducts: boolean;
  showingTopSelling: boolean;
  stockByProductId: Record<string, number>;
  activeProductIndex: number;
  setActiveProductIndex: Dispatch<SetStateAction<number>>;
  catalogScrollTop: number;
  setCatalogScrollTop: (top: number) => void;
  catalogViewportRef: { current: HTMLDivElement | null };
  searchInputRef: { current: HTMLInputElement | null };
  isBusy: boolean;
  onAddProduct: (product: ProductRow) => void;
  /**
   * prompt-codigos-y-duplicados.md Fase 5 — Enter ya no agrega
   * products[activeIndex] ?? products[0] localmente: el padre (branch-pos.tsx)
   * tiene el contexto completo (si la lista está desactualizada, si hace
   * falta consultar el servidor por un código que no está entre los
   * primeros resultados) para decidir con resolvePosEnter.
   */
  onSearchEnter: () => void;
  /** Código leído por la cámara — función estable (CameraScanner la guarda al abrir). */
  onCameraCode: (rawText: string) => void;
  onTabToTicket: () => void;
  onClearSearch: () => void;
};

const OTHER_MATCHES_FAMILY = "Otras coincidencias";

// Familia coincidente resaltada, resto del nombre atenuado — ej. "Lija" en
// "Lija 3M #150 Metal" cuando el grupo es "Lija". "Otras coincidencias" no
// resalta nada porque el nombre no necesariamente empieza con esa etiqueta.
function ProductNameHighlight({ name, family }: { name: string; family?: string }) {
  if (!family || family === OTHER_MATCHES_FAMILY || !name.toUpperCase().startsWith(family.toUpperCase())) {
    return <>{name}</>;
  }
  return (
    <>
      <span className="text-[var(--color-text)]">{name.slice(0, family.length)}</span>
      <span className="text-[var(--color-text-soft)]">{name.slice(family.length)}</span>
    </>
  );
}

export function PosCatalogPanel({
  search,
  setSearch,
  products,
  productGroups,
  loadingProducts,
  showingTopSelling,
  stockByProductId,
  activeProductIndex,
  setActiveProductIndex,
  setCatalogScrollTop,
  catalogViewportRef,
  searchInputRef,
  isBusy,
  onAddProduct,
  onSearchEnter,
  onCameraCode,
  onTabToTicket,
  onClearSearch,
}: PosCatalogPanelProps) {
  const [showCamera, setShowCamera] = useState(false);

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveProductIndex((prev) => Math.min(prev + 1, products.length - 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveProductIndex((prev) => Math.max(prev - 1, 0));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      onSearchEnter();
      return;
    }
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      onTabToTicket();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClearSearch();
    }
  }

  function stockOf(product: ProductRow): number {
    return product.availableSaleStock ?? product.sharedStock?.saleQuantity ?? product.availableStock ?? stockByProductId[product.id] ?? 0;
  }

  /** Medidas de un mismo producto (sizeGroupId) en UNA tarjeta: un chip por medida con su existencia; tocar el chip agrega esa medida. */
  function renderSizeGroupCard(sizes: ProductRow[], firstIndex: number, familyForHighlight?: string) {
    const selected = sizes.some((_, i) => firstIndex + i === activeProductIndex);
    const first = sizes[0];
    const noBrand = first.name.replace(/\s*\([^)]*\)\s*$/, "");
    const baseName = first.size && noBrand.toUpperCase().endsWith(` ${first.size}`) ? noBrand.slice(0, -(first.size.length + 1)) : noBrand;
    return (
      <div
        key={`size-group-${first.sizeGroupId}`}
        className={[
          "flex min-h-[92px] flex-col gap-1.5 rounded-[14px] border p-3 text-left",
          selected ? "border-[var(--color-pay)] bg-[color-mix(in_srgb,var(--color-pay)_8%,transparent)]" : "border-[var(--color-border)] bg-[var(--color-surface)]",
        ].join(" ")}
        data-testid={`pos-size-group-${first.sizeGroupId}`}
      >
        <div className="line-clamp-2 text-[13px] font-medium leading-snug text-[var(--color-text)]">
          <ProductNameHighlight name={baseName} family={familyForHighlight} />
          <span className="ml-1 text-[11px] text-[var(--color-text-soft)]">¿Qué medida?</span>
        </div>
        <div className="mt-auto flex flex-wrap gap-1.5">
          {sizes.map((p, i) => {
            const stock = stockOf(p);
            const noPrice = (p.effectivePrice ?? null) === null;
            const off = stock <= 0 || noPrice;
            return (
              <button
                key={p.id}
                type="button"
                disabled={isBusy || off}
                onClick={() => { setActiveProductIndex(firstIndex + i); onAddProduct(p); }}
                className={[
                  "flex min-h-11 flex-col items-center justify-center rounded-lg border px-2.5 py-1 text-[12px] font-semibold tabular-nums",
                  off ? "border-[var(--color-border)] text-[var(--color-text-soft)] opacity-60" : "border-[var(--color-pay)] text-[var(--color-pay)] active:scale-95",
                ].join(" ")}
                data-testid={`pos-product-${p.id}`}
              >
                <span>{p.size ?? "—"}</span>
                <span className="text-[10px] font-normal">{noPrice ? "Sin precio" : stock <= 0 ? "Sin stock" : `${money(Number(p.effectivePrice))} · ${stock % 1 === 0 ? stock : stock.toFixed(2)}`}</span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  /** Tarjetas de un grupo de resultados; las medidas de un mismo producto se juntan en una sola. */
  function renderCards(items: ProductRow[], startIndex: number, familyForHighlight?: string) {
    const seen = new Set<string>();
    return items.flatMap((product, i) => {
      const g = product.sizeGroupId;
      if (!g) return [renderProductCard(product, startIndex + i, familyForHighlight)];
      if (seen.has(g)) return [];
      seen.add(g);
      const sizes = items.filter((p) => p.sizeGroupId === g);
      if (sizes.length === 1) return [renderProductCard(product, startIndex + i, familyForHighlight)];
      return [renderSizeGroupCard(sizes, startIndex + i, familyForHighlight)];
    });
  }

  function renderProductCard(product: ProductRow, index: number, familyForHighlight?: string) {
    const selected = index === activeProductIndex;
    const displayPrice = product.effectivePrice ?? null;
    const hasNoPrice = displayPrice === null;
    const availableStock = stockOf(product);
    const hasNoStock = availableStock <= 0;
    const isLowStock = !hasNoStock && availableStock < 5;
    // El clic NO se deshabilita acá: el rechazo real sigue siendo del
    // backend (addSaleOrderLine), la tarjeta solo lo anticipa para que el
    // cajero no lo descubra recién con el cliente enfrente.
    const isBelowCost = product.sellability === "BELOW_COST";

    return (
      <button
        key={product.id}
        className={[
          "flex min-h-[92px] flex-col gap-1 rounded-[14px] border p-3 text-left",
          "transition-[border-color,background-color,transform] active:scale-[0.97]",
          selected
            ? "border-[var(--color-pay)] bg-[color-mix(in_srgb,var(--color-pay)_8%,transparent)]"
            : "border-[var(--color-border)] bg-[var(--color-surface)] hover:border-[var(--color-border-strong)]",
          hasNoStock || hasNoPrice || isBelowCost ? "opacity-60" : "",
        ].join(" ")}
        onClick={() => {
          setActiveProductIndex(index);
          onAddProduct(product);
        }}
        disabled={isBusy || hasNoStock || hasNoPrice}
        data-testid={`pos-product-${product.id}`}
      >
        <div className="line-clamp-2 text-[13px] font-medium leading-snug text-[var(--color-text)]">
          <ProductNameHighlight name={product.name} family={familyForHighlight} />
        </div>
        <div className="mt-auto text-[17px] font-semibold tabular-nums text-[var(--color-text)]">
          {hasNoPrice ? "Sin precio" : money(Number(displayPrice))}
        </div>
        <div
          className={[
            "text-[11px]",
            hasNoPrice || isLowStock || isBelowCost
              ? "text-[var(--color-warning-700)]"
              : hasNoStock
                ? "text-[var(--color-danger-600)]"
                : "text-[var(--color-text-soft)]",
          ].join(" ")}
        >
          {hasNoPrice
            ? "Sin precio asignado"
            : hasNoStock
            ? "Sin stock"
            : isBelowCost
            ? "No vendible — costo sobre precio"
            : `Stock ${availableStock % 1 === 0 ? availableStock : availableStock.toFixed(2)}`}
          {!hasNoPrice && !hasNoStock && !isBelowCost && product.saleUnit ? ` ${product.saleUnit}` : ""}
        </div>
      </button>
    );
  }

  // Agrupado por familia solo cuando hay una búsqueda activa con grupos
  // (el POS lo pide con ?group=true) — el grid de "Top vendidos" se queda
  // plano, sin encabezados, porque no es un resultado de búsqueda.
  const useGrouped = productGroups.length > 0 && !showingTopSelling;

  return (
    <Card
      noPadding
      className="flex h-full min-h-0 flex-col overflow-hidden rounded-lg border-[var(--color-border)] shadow-sm"
      data-testid="pos-catalog-zone"
    >
      {/* Header */}
      <div className="flex flex-shrink-0 items-center justify-between border-b border-[var(--color-border)] px-4 py-3">
        <h2 className="text-sm font-semibold text-[var(--color-text)]">Catálogo</h2>
        {showingTopSelling && !search.trim() ? (
          <span className="rounded-full bg-[var(--color-success-100)] px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-success-700)]">
            Top vendidos
          </span>
        ) : null}
      </div>

      {/* Search bar */}
      <div className="flex flex-shrink-0 gap-2 border-b border-[var(--color-border)] px-4 py-2.5">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-soft)]" />
          <input
            ref={searchInputRef}
            className="w-full rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] py-3 pl-9 pr-3 text-sm text-[var(--color-text)] outline-none placeholder:text-[var(--color-text-soft)] transition-colors focus:border-[var(--color-pay)] focus:ring-2 focus:ring-[var(--color-pay)]/10"
            placeholder="Buscar o escanear · Enter agrega"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            disabled={isBusy}
            data-testid="pos-search-input"
          />
        </div>
        <button
          type="button"
          className="flex w-12 flex-shrink-0 items-center justify-center rounded-xl border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-muted)]"
          tabIndex={-1}
          aria-label="Escanear código con la cámara"
          aria-pressed={showCamera}
          onClick={() => setShowCamera((open) => !open)}
          data-testid="pos-camera-toggle"
        >
          <ScanLine className="h-5 w-5" />
        </button>
      </div>
      {showCamera ? (
        <div className="flex-shrink-0 border-b border-[var(--color-border)] px-4 py-2.5">
          <CameraScanner className="mx-auto max-w-sm" onDecode={onCameraCode} onClose={() => setShowCamera(false)} />
        </div>
      ) : null}

      {/* Product grid */}
      <div
        ref={catalogViewportRef}
        className="min-h-0 flex-1 overflow-y-auto p-3"
        onScroll={(e) => setCatalogScrollTop(e.currentTarget.scrollTop)}
        data-testid="pos-catalog-viewport"
      >
        {loadingProducts ? (
          <p className="p-2 text-xs text-[var(--color-text-soft)]">Cargando catálogo...</p>
        ) : null}
        {!loadingProducts && products.length === 0 ? (
          <p className="p-2 text-xs text-[var(--color-text-soft)]">
            No hay productos para esta búsqueda.
          </p>
        ) : null}

        {useGrouped ? (
          <div className="flex flex-col gap-4">
            {(() => {
              let runningIndex = 0;
              return productGroups.map((group) => {
                const startIndex = runningIndex;
                runningIndex += group.items.length;
                return (
                  <div key={group.family} className="flex flex-col gap-2">
                    <div className="flex items-center gap-2 px-1">
                      <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-soft)]">
                        {group.family} · {group.items.length} producto{group.items.length === 1 ? "" : "s"}
                      </span>
                      {group.categoryName ? (
                        <span className="rounded-full bg-[var(--color-surface-muted)] px-2 py-0.5 text-[0.6875rem] font-medium text-[var(--color-text-secondary)]">
                          {group.categoryName}
                        </span>
                      ) : null}
                    </div>
                    <div
                      className="grid gap-2.5"
                      style={{ gridTemplateColumns: "repeat(auto-fill, minmax(148px, 1fr))" }}
                    >
                      {renderCards(group.items, startIndex, group.family)}
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        ) : (
          <div
            className="grid gap-2.5"
            style={{ gridTemplateColumns: "repeat(auto-fill, minmax(148px, 1fr))" }}
          >
            {renderCards(products, 0)}
          </div>
        )}
      </div>
    </Card>
  );
}
