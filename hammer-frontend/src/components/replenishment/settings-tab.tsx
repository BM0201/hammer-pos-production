"use client";

import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useSubmitting } from "@/lib/client/use-submitting";
import { qty } from "@/lib/format";
import { matchesAllTokens, tokenize } from "@/lib/product-search";
import { Card, ErrorBlock, getErr, LoadingBlock, requestJson, type Branch } from "./shared";

type ParamRow = {
  productId: string;
  sku: string;
  name: string;
  mode: "AUTO" | "MANUAL_OVERRIDE" | "EXCLUDED";
  reorderPoint: number | null;
  targetQuantity: number | null;
  leadTimeDays: number | null;
  preferredSupplierId: string | null;
  preferredSupplierName: string | null;
};
type Supplier = { id: string; name: string };
type Edit = { row: ParamRow; reorderPoint: string; targetQuantity: string; leadTimeDays: string; preferredSupplierId: string };

const PAGE = 50;

export function SettingsTab({ branches, branchId }: { branches: Branch[]; branchId: string | null }) {
  const [targetId, setTargetId] = useState(branchId ?? branches[0]?.id ?? "");
  const [rows, setRows] = useState<ParamRow[] | null>(null);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, run] = useSubmitting();

  useEffect(() => { if (branchId) setTargetId(branchId); }, [branchId]);
  useEffect(() => {
    requestJson<Supplier[]>("/api/suppliers", "").then((list) => setSuppliers(Array.isArray(list) ? list : [])).catch(() => setSuppliers([]));
  }, []);

  const load = useCallback(async () => {
    if (!targetId) return;
    try {
      setError("");
      const list = await requestJson<ParamRow[]>(`/api/master/replenishment/params?branchId=${targetId}`, "No se pudieron cargar los ajustes.");
      setRows(Array.isArray(list) ? list : []);
    } catch (e) {
      setError(getErr(e, "No se pudieron cargar los ajustes."));
    }
  }, [targetId]);
  useEffect(() => { setRows(null); void load(); }, [load]);

  async function save(url: string, body: unknown, message: string) {
    await run(async () => {
      try {
        await requestJson(url, "No se pudo guardar.", { method: "POST", body });
        toast.success(message);
        setEdit(null);
        await load();
      } catch (e) {
        toast.error(getErr(e, "No se pudo guardar."));
      }
    });
  }

  const tokens = tokenize(search);
  const filtered = (rows ?? []).filter((r) => (!onlyChanged || r.mode !== "AUTO") && matchesAllTokens(r, tokens));
  const editInvalid = edit !== null && (!(Number(edit.reorderPoint) >= 0) || !(Number(edit.targetQuantity) > 0) || Number(edit.targetQuantity) < Number(edit.reorderPoint));

  return (
    <div className="space-y-4">
      <p className="text-sm text-[var(--color-text-muted)]">El sistema calcula cuánto debe haber según lo que vende cada sucursal. Aquí puedes poner tus propias cantidades o dejar de sugerir un producto.</p>
      <div className="flex flex-wrap items-center gap-2">
        {!branchId && (
          <select value={targetId} onChange={(e) => setTargetId(e.target.value)} aria-label="Sucursal" className="hm-input h-11 sm:w-48">
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        )}
        <div className="relative min-w-0 flex-1 basis-60">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--color-text-soft)]" aria-hidden />
          <input type="search" value={search} onChange={(e) => { setSearch(e.target.value); setShown(PAGE); }} placeholder="Buscar producto" aria-label="Buscar producto" className="hm-input h-11 pl-10" />
        </div>
        <label className="flex min-h-11 items-center gap-2 text-sm text-[var(--color-text)]">
          <input type="checkbox" className="h-5 w-5 accent-[var(--color-master-600)]" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} />
          Solo los que cambié
        </label>
      </div>

      {error ? <ErrorBlock message={error} onRetry={load} /> : !rows ? <LoadingBlock label="Cargando ajustes…" /> : (
        <Card header={<h3 className="flex min-h-11 items-center text-sm font-bold text-[var(--color-text)]">{branches.find((b) => b.id === targetId)?.name} · {filtered.length} producto{filtered.length === 1 ? "" : "s"}</h3>}>
          <ul className="divide-y divide-[var(--color-border)]">
            {filtered.slice(0, shown).map((row) => (
              <li key={row.productId} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                <div className="min-w-0 flex-1 basis-60">
                  <p className="text-sm font-semibold text-[var(--color-text)]">{row.name}</p>
                  <p className="text-[13px] text-[var(--color-text-muted)]">
                    {row.mode === "AUTO" && "Automático, según lo que vende"}
                    {row.mode === "EXCLUDED" && <b>No se sugiere</b>}
                    {row.mode === "MANUAL_OVERRIDE" && <><b>Pedir cuando queden {qty(row.reorderPoint)}</b>, hasta tener {qty(row.targetQuantity)}{row.preferredSupplierName && ` · ${row.preferredSupplierName}`}</>}
                  </p>
                </div>
                {row.mode !== "EXCLUDED" && (
                  <Button variant="secondary" className="min-h-11" onClick={() => setEdit({ row, reorderPoint: String(row.reorderPoint ?? ""), targetQuantity: String(row.targetQuantity ?? ""), leadTimeDays: String(row.leadTimeDays ?? 7), preferredSupplierId: row.preferredSupplierId ?? "" })}>Poner cantidades</Button>
                )}
                <Button variant="ghost" className="min-h-11" disabled={busy} onClick={() => save("/api/master/replenishment/params/excluded", { branchId: targetId, productId: row.productId, excluded: row.mode !== "EXCLUDED" }, row.mode === "EXCLUDED" ? "Se vuelve a sugerir" : "Ya no se sugiere")}>
                  {row.mode === "EXCLUDED" ? "Volver a sugerir" : "No sugerir"}
                </Button>
              </li>
            ))}
          </ul>
          {filtered.length > shown && <div className="border-t border-[var(--color-border)] p-3"><Button variant="secondary" className="min-h-11 w-full" onClick={() => setShown((n) => n + PAGE)}>Ver más</Button></div>}
        </Card>
      )}

      {edit && (
        <Dialog
          size="sm"
          title={edit.row.name}
          subtitle={`En ${branches.find((b) => b.id === targetId)?.name}`}
          onClose={() => setEdit(null)}
          busy={busy}
          footer={
            <>
              <Button variant="ghost" className="min-h-11" disabled={busy} onClick={() => setEdit(null)}>Volver</Button>
              <Button className="min-h-11" loading={busy} disabled={editInvalid} onClick={() => save("/api/master/reorder/policies", { branchId: targetId, productId: edit.row.productId, reorderPoint: Number(edit.reorderPoint), targetQuantity: Number(edit.targetQuantity), leadTimeDays: Math.round(Number(edit.leadTimeDays)) || 0, preferredSupplierId: edit.preferredSupplierId || null }, "Cantidades guardadas")}>Guardar</Button>
            </>
          }
        >
          <div className="space-y-3">
            {([["reorderPoint", "Avisar cuando queden"], ["targetQuantity", "Reponer hasta tener"], ["leadTimeDays", "Días que tarda en llegar"]] as const).map(([field, label], i) => (
              <label key={field} className="block text-sm font-semibold text-[var(--color-text)]">
                {label}
                <input type="number" inputMode="decimal" min="0" step={field === "leadTimeDays" ? "1" : "any"} data-autofocus={i === 0 || undefined} value={edit[field]} onChange={(e) => setEdit({ ...edit, [field]: e.target.value })} className="hm-input mt-1 h-11 font-normal" />
              </label>
            ))}
            {edit.targetQuantity !== "" && Number(edit.targetQuantity) < Number(edit.reorderPoint) && <p role="alert" className="text-sm font-semibold text-[var(--color-danger-700)]">Debe ser al menos {qty(edit.reorderPoint)}, la cantidad en que avisa.</p>}
            <label className="block text-sm font-semibold text-[var(--color-text)]">
              Proveedor
              <select value={edit.preferredSupplierId} onChange={(e) => setEdit({ ...edit, preferredSupplierId: e.target.value })} className="hm-input mt-1 h-11 font-normal">
                <option value="">Sin proveedor</option>
                {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
          </div>
        </Dialog>
      )}
    </div>
  );
}
