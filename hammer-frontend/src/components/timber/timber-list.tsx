"use client";

import { money } from "@/lib/format";
import { useState, useCallback, useEffect } from "react";
import Link from "next/link";
import {
  Plus,
  Search,
  Trash2,
  Edit2,
  TreePine,
  ChevronLeft,
  ChevronRight,
  Loader2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { apiFetch, unwrapApiData } from "@/lib/client/api";
import { ConfirmDialog } from "@/components/ui/dialog";

type TimberItem = {
  id: string;
  catalogProductId?: string;
  isCatalogOnly?: boolean;
  timberType: string;
  woodSubtype?: string;
  thickness: string | number | { toString(): string };
  width: string | number | { toString(): string };
  length: string | number | { toString(): string };
  varaLength?: number;
  boardFeet: string | number | { toString(): string };
  baseCost: string | number | { toString(): string };
  sellingPrice: string | number | { toString(): string };
  stockOnHand?: number;
  effectiveCost?: number | null;
  effectivePrice?: number | null;
  priceSource?: "BRANCH" | "STANDARD" | "MISSING" | "FUSION_DERIVED";
  costSource?: "BRANCH" | "WAC" | "NONE";
  warnings?: string[];
  product: {
    id: string;
    name: string;
    sku: string;
    isActive: boolean;
    category: { name: string };
  };
};

/**
 * "STANDARD" (precio general, sin fila por sucursal) no es "Sin precio" —
 * antes de que effective-pricing.ts respaldara al precio estándar, la única
 * alternativa a BRANCH era efectivamente no tener precio; ya no es así
 * (prompt-costos-precios-sucursal.md B1).
 */
const PRICE_SOURCE_LABEL: Record<"BRANCH" | "STANDARD" | "MISSING" | "FUSION_DERIVED", string> = {
  BRANCH: "Sucursal",
  STANDARD: "Precio estándar",
  FUSION_DERIVED: "Derivado de fusión",
  MISSING: "Sin precio",
};

type TimberListData = {
  items: TimberItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
};

export function TimberList() {
  const [data, setData] = useState<TimberListData | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [page, setPage] = useState(1);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [askDelete, setAskDelete] = useState<TimberItem | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [branches, setBranches] = useState<Array<{ id: string; code: string; name: string }>>([]);
  // null = todavía sin resolver. Precio y stock son por sucursal: el precio general del catálogo es un relleno (C$1).
  const [branchId, setBranchId] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      apiFetch("/api/branches").then((r) => (r.ok ? r.json() : null)),
      apiFetch("/api/master/inventory/config/primary-branch").then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([rawBranches, rawPrimary]) => {
        const list = rawBranches ? unwrapApiData(rawBranches) ?? [] : [];
        setBranches(list);
        setBranchId((rawPrimary ? unwrapApiData(rawPrimary)?.branchId : null) ?? list[0]?.id ?? "");
      })
      .catch(() => setBranchId(""));
  }, []);

  const fetchData = useCallback(async () => {
    if (branchId === null) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (branchId) params.set("branchId", branchId);
      if (search) params.set("search", search);
      if (typeFilter) params.set("timberType", typeFilter);
      params.set("page", String(page));
      params.set("limit", "15");

      const res = await apiFetch(`/api/timber?${params.toString()}`);
      if (res.ok) {
        const json = unwrapApiData(await res.json());
        setData(json);
      } else {
        setError("Error al cargar productos de madera");
      }
    } catch {
      setError("Error de conexión");
    } finally {
      setLoading(false);
    }
  }, [search, typeFilter, page, branchId]);

  useEffect(() => {
    const handle = setTimeout(() => { void fetchData(); }, 250);
    return () => clearTimeout(handle);
  }, [fetchData]);

  const handleDelete = useCallback(async (id: string) => {
    setDeletingId(id);
    setError(null);
    try {
      const res = await apiFetch(`/api/timber/${id}`, { method: "DELETE" });
      if (res.ok) {
        await fetchData();
      } else {
        const data = await res.json().catch(() => ({}));
        setError(data.error?.message ?? data.message ?? "Error al eliminar producto");
      }
    } catch {
      setError("Error de conexión al eliminar");
    } finally {
      setDeletingId(null);
      setAskDelete(null);
    }
  }, [fetchData]);

  const calcMargin = (baseCost: string, sellingPrice: string) => {
    const bc = parseFloat(baseCost);
    const sp = parseFloat(sellingPrice);
    if (sp === 0) return "0";
    return (((sp - bc) / sp) * 100).toFixed(1);
  };

  const timberBadgeVariant = (type: string): "success" | "info" | "warning" => {
    if (type === "TABLA" || type === "REGLA") return "success";
    if (type === "TABLILLA" || type === "LISTON") return "info";
    return "warning";
  };

  return (
    <div className="space-y-4">
      {/* Error notification */}
      {error && (
        <div className="hm-alert hm-alert-danger">
          {error}
        </div>
      )}

      {askDelete && (
        <ConfirmDialog
          title={`¿Eliminar ${askDelete.product.name}?`}
          message="La medida sale del catálogo y del POS. Solo se puede si nunca tuvo movimientos ni viajes."
          confirmLabel="Eliminar"
          busy={deletingId === askDelete.id}
          onConfirm={() => void handleDelete(askDelete.id)}
          onCancel={() => setAskDelete(null)}
        />
      )}

      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row gap-3 sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2 flex-1">
          <div className="relative flex-1 min-w-[14rem] max-w-xs">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[var(--color-text-soft)]" />
            <Input
              type="text"
              className="pl-9"
              placeholder="Buscar: tabla, 2x4, 1x12x16…"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            />
          </div>
          <select
            className="hm-input min-w-[140px]" style={{ width: "auto" }}
            value={typeFilter}
            onChange={(e) => { setTypeFilter(e.target.value); setPage(1); }}
          >
            <option value="">Todos los tipos</option>
            <option value="TABLA">Tabla</option>
            <option value="REGLA">Regla</option>
            <option value="CUARTON">Cuarton</option>
            <option value="TABLILLA">Tablilla</option>
            <option value="CUADRO">Cuadro</option>
            <option value="LISTON">Liston</option>
            <option value="VIGA">Viga</option>
            <option value="OTRO">Pieza especial</option>
          </select>
          {branches.length > 0 && (
            <select
              className="hm-input min-w-[140px]" style={{ width: "auto" }}
              aria-label="Sucursal"
              value={branchId ?? ""}
              onChange={(e) => { setBranchId(e.target.value); setPage(1); }}
            >
              {branches.map((b) => <option key={b.id} value={b.id}>{b.code} — {b.name}</option>)}
            </select>
          )}
        </div>

        <Link href="/app/master/timber/new">
          <Button variant="primary" icon={<Plus className="h-4 w-4" />}>
            Nuevo Producto
          </Button>
        </Link>
      </div>

      {/* Table */}
      <Card noPadding>
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--color-text-soft)]" />
          </div>
        ) : !data || data.items.length === 0 ? (
          <div className="text-center py-12 px-4">
            <TreePine className="h-10 w-10 mx-auto mb-3 text-[var(--color-text-soft)] opacity-30" />
            <p className="text-sm font-medium text-[var(--color-text-muted)]">
              {search || typeFilter ? "No se encontraron productos" : "No hay productos de madera"}
            </p>
            <p className="text-xs text-[var(--color-text-soft)] mt-1">
              {!search && !typeFilter && "Crea tu primer producto de madera con el botón de arriba."}
            </p>
          </div>
        ) : (
          <>
            <div className="overflow-x-auto">
            <Table>
              <THead>
                <TR>
                  <TH>Producto</TH>
                  <TH>Tipo</TH>
                  <TH className="text-center">Dimensiones</TH>
                  <TH className="text-right">Stock</TH>
                  <TH className="text-right">Pies/pza</TH>
                  <TH className="text-right">Pies total</TH>
                  <TH className="text-right">Costo Base</TH>
                  <TH className="text-right">Precio Venta</TH>
                  <TH className="text-right">Margen</TH>
                  <TH className="text-center">Acciones</TH>
                </TR>
              </THead>
              <TBody>
                {data.items.map((item) => {
                  const timberType = item.woodSubtype ?? item.timberType;
                  const baseCost = item.effectiveCost ?? parseFloat(item.baseCost.toString());
                  const sellingPriceRaw = item.sellingPrice.toString();
                  const sellingPrice = item.effectivePrice ?? (sellingPriceRaw === "" ? null : parseFloat(sellingPriceRaw));
                  const canEditTimber = !item.isCatalogOnly;
                  return (
                  <TR key={item.id}>
                    <TD>
                      <div className="flex items-center gap-2.5">
                        <span className="flex items-center justify-center w-8 h-8 rounded-lg bg-[var(--color-warehouse-50)] text-[var(--color-warehouse-700)]">
                          <TreePine className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <p className="font-medium text-[var(--color-text)] truncate">{item.product.name}</p>
                          <p className="text-[0.65rem] text-[var(--color-text-soft)]">
                            {item.product.sku}
                            {item.isCatalogOnly ? <span className="ml-2 rounded bg-[var(--color-info-50)] px-1.5 py-0.5 text-[var(--color-info-700)]">Catalogo real</span> : null}
                          </p>
                          {item.warnings?.[0] ? <p className="mt-1 text-[0.65rem] text-[var(--color-warning-700)]">{item.warnings[0]}</p> : null}
                        </div>
                      </div>
                    </TD>
                    <TD>
                      <Badge variant={timberBadgeVariant(timberType)}>
                        {timberType}
                      </Badge>
                    </TD>
                    <TD className="text-center">
                      <span className="font-mono text-xs">
                        {item.thickness.toString()}&quot;×{item.width.toString()}&quot;×{item.length.toString()} pies
                        {item.varaLength ? ` · ${item.varaLength} varas` : ""}
                      </span>
                    </TD>
                    <TD className="text-right font-mono">{item.stockOnHand !== undefined ? item.stockOnHand.toFixed(2) : "N/D"}</TD>
                    <TD className="text-right font-mono">{parseFloat(item.boardFeet.toString()).toFixed(2)}</TD>
                    <TD className="text-right font-mono">{item.stockOnHand !== undefined ? (item.stockOnHand * parseFloat(item.boardFeet.toString())).toFixed(2) : "N/D"}</TD>
                    <TD className="text-right font-mono">
                      {baseCost > 0 ? money(baseCost) : "N/D"}
                      {item.costSource ? <div className="text-[0.6rem] text-[var(--color-text-soft)]">{item.costSource}</div> : null}
                    </TD>
                    <TD className="text-right font-mono font-semibold text-[var(--color-warehouse-700)]">
                      {sellingPrice !== null ? money(sellingPrice) : "Sin precio"}
                      {item.priceSource ? <div className="text-[0.6rem] text-[var(--color-text-soft)]">{PRICE_SOURCE_LABEL[item.priceSource]}</div> : null}
                    </TD>
                    <TD className="text-right">
                      <Badge variant={sellingPrice === null ? "neutral" : "success"}>
                        {sellingPrice === null ? "N/D" : `${calcMargin(String(baseCost), String(sellingPrice))}%`}
                      </Badge>
                    </TD>
                    <TD>
                      <div className="flex items-center justify-center gap-1">
                        <Link href={canEditTimber ? `/app/master/timber/${item.id}/edit` : `/app/master/catalog-inventory?tab=products&q=${encodeURIComponent(item.product.sku)}`}>
                          <Button variant="ghost" size="sm" title="Editar">
                            <Edit2 className="h-3.5 w-3.5" />
                          </Button>
                        </Link>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-[var(--color-danger-600)] hover:text-[var(--color-danger-700)]"
                          title="Eliminar"
                          onClick={() => setAskDelete(item)}
                          disabled={!canEditTimber || deletingId === item.id}
                        >
                          {deletingId === item.id ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </Button>
                      </div>
                    </TD>
                  </TR>
                );})}
              </TBody>
            </Table>
            </div>

            {/* Pagination */}
            {data.totalPages > 1 && (
              <div className="flex items-center justify-between px-5 py-3 border-t border-[var(--color-border)]">
                <p className="text-xs text-[var(--color-text-muted)]">
                  {data.total} productos · Página {data.page} de {data.totalPages}
                </p>
                <div className="flex gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={page <= 1}
                    onClick={() => setPage((p) => p - 1)}
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={page >= data.totalPages}
                    onClick={() => setPage((p) => p + 1)}
                  >
                    <ChevronRight className="h-4 w-4" />
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>
    </div>
  );
}
