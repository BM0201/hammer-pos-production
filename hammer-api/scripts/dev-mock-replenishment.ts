/**
 * Reposición y envíos del mock: existencias en memoria y el cálculo REAL
 * (replenishment-allocation.ts), para probar el flujo completo sin base de datos.
 */
import { randomUUID } from "node:crypto";
import { allocateTransfers, evaluateBranchProduct } from "../src/modules/inventory/replenishment-allocation";

const branches = [
  { id: "br-bodega", code: "BOD", name: "Bodega", sells: false },
  { id: "br-central", code: "CEN", name: "Central", sells: true },
  { id: "br-demo", code: "DEMO", name: "Demo antigüedad", sells: true },
];
type Row = { id: string; sku: string; name: string; unit: string; pkg?: { label: string; factor: number }; stock: Record<string, number>; perDay: Record<string, number> };
const rows: Row[] = [
  { id: "p-clavo", sku: "CLA-0001", name: 'CLAVO ACERO 2 1/2" UD.', unit: "UNIDAD", pkg: { label: "KILO", factor: 142 }, stock: { "br-bodega": 1785, "br-central": 0, "br-demo": 162 }, perDay: { "br-central": 27.2, "br-demo": 10.8 } },
  { id: "p-varilla", sku: "MET-HIE-0001", name: "VARILLA DE HIERRO 3/8 STD", unit: "VARILLA", pkg: { label: "QUINTAL", factor: 14 }, stock: { "br-bodega": 30, "br-central": 300, "br-demo": 2 }, perDay: { "br-central": 3, "br-demo": 2 } },
  { id: "p-bondex", sku: "ADH-0001", name: "BONDEX CEMEX ESTANDAR", unit: "BOLSA", stock: { "br-bodega": 0, "br-central": 33, "br-demo": 0 }, perDay: { "br-demo": 0.67 } },
  { id: "p-brocha", sku: "PIN-0002", name: 'BROCHA 2 P" COVO', unit: "UNIDAD", stock: { "br-bodega": 0, "br-central": 11, "br-demo": 3 }, perDay: { "br-demo": 0.33 } },
  { id: "p-codo", sku: "PVC-0003", name: 'CODO LISO PVC 2"', unit: "UNIDAD", stock: { "br-bodega": 51, "br-central": 1, "br-demo": 0 }, perDay: { "br-central": 0.4, "br-demo": 0.05 } },
  { id: "p-bloque", sku: "BLO-0001", name: 'BLOQUE DE 4"', unit: "UNIDAD", stock: { "br-bodega": 0, "br-central": 765, "br-demo": 0 }, perDay: { "br-central": 6.7 } },
  { id: "p-cemento", sku: "CEM-0001", name: "CEMENTO CONTINENTAL", unit: "BOLSA", stock: { "br-bodega": 0, "br-central": 1, "br-demo": 56 }, perDay: { "br-central": 2, "br-demo": 8 } },
  { id: "p-pintura", sku: "PIN-ACE-0001", name: "PINTURA DE ACEITE BLANCA", unit: "UN", stock: { "br-bodega": 0, "br-central": 0, "br-demo": 2 }, perDay: { "br-central": 0.3, "br-demo": 0.2 } },
];
type Line = { id: string; productId: string; quantityRequested: number; quantityDispatched: number; quantityReceived: number };
type Transfer = { id: string; transferNumber: string; status: string; fromBranchId: string; toBranchId: string; notes: string | null; createdAt: string; dispatchedAt: string | null; receivedAt: string | null; lines: Line[] };
const transfers: Transfer[] = [];
type Item = { id: string; productId: string; productName: string; recommendedSource: string; finalQuantity: number; supplierId: null; supplierName: null; estimatedUnitCost: number | null };
const drafts = new Map<string, Item[]>();
const excluded = new Set<string>();

const rowById = (id: string) => rows.find((r) => r.id === id);
const branchById = (id: string) => branches.find((b) => b.id === id)!;

class MockError extends Error {}

function sumLines(productId: string, pick: (t: Transfer, l: Line) => number) {
  return transfers.reduce((total, t) => total + t.lines.filter((l) => l.productId === productId).reduce((s, l) => s + pick(t, l), 0), 0);
}

function network() {
  const products = rows.flatMap((p) => {
    const demands = Object.values(p.perDay);
    const avg = demands.reduce((a, b) => a + b, 0) / Math.max(1, demands.length);
    const results = branches.map((b) => {
      const inbound = sumLines(p.id, (t, l) => t.toBranchId !== b.id ? 0 : ["DRAFT", "APPROVED"].includes(t.status) ? l.quantityRequested : ["IN_TRANSIT", "PARTIALLY_RECEIVED"].includes(t.status) ? l.quantityDispatched - l.quantityReceived : 0);
      const outgoing = sumLines(p.id, (t, l) => t.fromBranchId === b.id && ["DRAFT", "APPROVED"].includes(t.status) ? l.quantityRequested : 0);
      return { b, inbound, stock: p.stock[b.id] ?? 0, r: evaluateBranchProduct({ stock: p.stock[b.id] ?? 0, ownDailyDemand: p.perDay[b.id] ?? 0, networkDailyDemand: avg, branchSells: b.sells, safetyDays: 10, coverageDays: 14, mode: excluded.has(`${b.id}:${p.id}`) ? "EXCLUDED" : "AUTO", inbound, outgoing }) };
    });
    const moves = allocateTransfers(results.map((x) => ({ branchId: x.b.id, sells: x.b.sells, need: x.r.netNeed, surplus: x.r.surplus, daysLeft: x.r.demandSource === "OWN" ? x.r.daysLeft : null })));
    const signals = results.filter((x) => x.r.severity).map((x) => {
      const sources: Array<Record<string, unknown> & { quantity: number }> = moves.filter((m) => m.toBranchId === x.b.id).map((m) => ({ type: "TRANSFER", quantity: m.quantity, branchId: m.fromBranchId, branchName: branchById(m.fromBranchId).name }));
      const rest = Math.ceil(x.r.netNeed) - sources.reduce((s, m) => s + m.quantity, 0);
      if (rest > 0) sources.push({ type: "PURCHASE", quantity: rest, supplierId: null, supplierName: null });
      return { productId: p.id, sku: p.sku, name: p.name, branchId: x.b.id, stockOnHand: x.stock, averageDailyDemand: x.r.dailyDemand, demandSource: x.r.demandSource, coverageDaysRemaining: x.r.daysLeft, inboundQuantity: x.inbound, netNeed: x.r.netNeed, severity: x.r.severity, sources };
    });
    if (signals.length === 0) return [];
    return [{ productId: p.id, sku: p.sku, name: p.name, unit: p.unit, packageUnit: p.pkg ?? null, stocks: results.map((x) => ({ branchId: x.b.id, stock: x.stock, surplus: x.r.surplus })), signals }];
  });
  return { generatedAt: new Date().toISOString(), branches, products };
}

const transferJson = (t: Transfer) => ({ ...t, fromBranch: branchById(t.fromBranchId), toBranch: branchById(t.toBranchId), requestedBy: { username: "preview", fullName: "Preview Master" }, lines: t.lines.map((l) => ({ ...l, product: { id: l.productId, sku: rowById(l.productId)?.sku, name: rowById(l.productId)?.name, unit: rowById(l.productId)?.unit } })) });

function dispatch(t: Transfer) {
  for (const l of t.lines) {
    const row = rowById(l.productId)!;
    const available = row.stock[t.fromBranchId] ?? 0;
    if (available < l.quantityRequested) throw new MockError(`Stock insuficiente para ${row.name}. Disponible: ${available}, Solicitado: ${l.quantityRequested}`);
  }
  for (const l of t.lines) { rowById(l.productId)!.stock[t.fromBranchId] -= l.quantityRequested; l.quantityDispatched = l.quantityRequested; }
  t.status = "IN_TRANSIT";
  t.dispatchedAt = new Date().toISOString();
}

type Body = Record<string, unknown>;
function create(body: Body, toBranchId = String(body.toBranchId)) {
  const lines = (body.lines as Array<{ productId: string; quantity: number; overrides?: Record<string, number> }>)
    .map((l) => ({ id: randomUUID(), productId: l.productId, quantityRequested: l.overrides?.[toBranchId] ?? l.quantity, quantityDispatched: 0, quantityReceived: 0 }));
  const t: Transfer = { id: randomUUID(), transferNumber: `TR-MOCK-${transfers.length + 1}`, status: "DRAFT", fromBranchId: String(body.fromBranchId), toBranchId, notes: (body.notes as string) ?? null, createdAt: new Date().toISOString(), dispatchedAt: null, receivedAt: null, lines };
  if (body.sendNow) dispatch(t);
  transfers.unshift(t);
  return t;
}

const draftJson = (branchId: string) => ({ id: `draft-${branchId}`, branchId, branchName: branchById(branchId).name, status: "DRAFT", items: drafts.get(branchId) ?? [] });
function addItem(branchId: string, productId: string, quantity: number, productName: string, source = "SUPPLIER") {
  const items = drafts.get(branchId) ?? [];
  items.push({ id: randomUUID(), productId, productName, recommendedSource: source, finalQuantity: quantity, supplierId: null, supplierName: null, estimatedUnitCost: productId === "p-pintura" ? null : 120 });
  drafts.set(branchId, items);
}

/** Devuelve undefined si la ruta no es de reposición. Los MockError se responden como 400. */
export function handleReplenishmentMock(path: string, method: string, query: URLSearchParams, body: Body): unknown {
  const branchId = query.get("branchId") ?? String(body.branchId ?? "");
  if (path === "/api/inventory/replenishment/network") return network();
  if (path === "/api/inventory/replenishment/inbound-documents") return [];
  if (path === "/api/inventory/replenishment/timber-signals") return { items: branchId === "br-central" ? [{ productId: "t1", sku: "T", name: "TABLA 1X12X6", unitsSoldLast30Days: 12, unitsSoldLast90Days: 40, lastSoldAt: "2026-12-01T18:00:00Z" }] : [] };
  if (path === "/api/catalog/products" && method === "GET" && branchId) {
    const q = (query.get("q") ?? "").toUpperCase();
    const ids = query.get("ids")?.split(",");
    const inStockOnly = query.get("inStockOnly") === "true";
    const found = rows.filter((r) => (!inStockOnly || (r.stock[branchId] ?? 0) > 0) && (ids ? ids.includes(r.id) : q && q.split(/\s+/).every((w) => r.name.includes(w))));
    return found.length > 0 ? found.map((r) => ({ id: r.id, sku: r.sku, name: r.name, unit: r.unit, availableSaleStock: r.stock[branchId] ?? 0, effectivePrice: 100 })) : undefined;
  }
  if (path === "/api/master/replenishment/params") return rows.map((r) => ({ productId: r.id, sku: r.sku, name: r.name, mode: excluded.has(`${branchId}:${r.id}`) ? "EXCLUDED" : "AUTO", reorderPoint: null, targetQuantity: null, leadTimeDays: null, preferredSupplierId: null, preferredSupplierName: null }));
  if (path === "/api/master/replenishment/params/excluded") {
    const key = `${branchId}:${body.productId}`;
    if (body.excluded) excluded.add(key); else excluded.delete(key);
    return {};
  }
  if (path === "/api/master/replenishment/drafts") return (drafts.get(branchId)?.length ?? 0) > 0 ? [{ id: `draft-${branchId}` }] : [];
  if (path === "/api/master/replenishment/drafts/add-signals") {
    for (const s of body.signals as Array<{ productId: string; name: string; sources: Array<{ quantity: number }> }>) addItem(branchId, s.productId, s.sources[0].quantity, s.name);
    return draftJson(branchId);
  }
  if (path === "/api/master/replenishment/drafts/add-manual-item") { addItem(branchId, String(body.productId), Number(body.quantity), rowById(String(body.productId))?.name ?? "Producto"); return draftJson(branchId); }
  const draft = path.match(/^\/api\/master\/replenishment\/drafts\/draft-([^/]+)(?:\/(discard|convert|items)(?:\/(.+))?)?$/);
  if (draft) {
    const [, id, action, itemId] = draft;
    const items = drafts.get(id) ?? [];
    if (!action) return draftJson(id);
    if (action === "items" && method === "DELETE") drafts.set(id, items.filter((i) => i.id !== itemId));
    else if (action === "items") items.find((i) => i.id === itemId)!.finalQuantity = Number(body.finalQuantity);
    else drafts.delete(id);
    return action === "convert" ? { purchaseOrdersCreated: ["po-1"], transfersCreated: [], warnings: items.filter((i) => !i.estimatedUnitCost).map((i) => `${i.productName}: sin costo de compra conocido — revisar antes de aprobar el pedido.`) } : {};
  }
  if (path === "/api/transfers/groups" && method === "POST") return { transfers: (body.toBranchIds as string[]).map((to) => ({ id: create(body, to).id })), skipped: [] };
  if (path === "/api/master/transfers") return method === "POST" ? transferJson(create(body)) : transfers.map(transferJson);
  const action = path.match(/^\/api\/master\/transfers\/([^/]+)\/(approve|dispatch|receive|cancel)$/);
  const transfer = action && transfers.find((t) => t.id === action[1]);
  if (!action || !transfer) return undefined;
  if (action[2] === "approve") transfer.status = "APPROVED";
  if (action[2] === "cancel") transfer.status = "CANCELLED";
  if (action[2] === "dispatch") dispatch(transfer);
  if (action[2] === "receive") {
    for (const item of body.items as Array<{ transferLineId: string; quantityReceived: number }>) {
      const line = transfer.lines.find((l) => l.id === item.transferLineId)!;
      line.quantityReceived += item.quantityReceived;
      const stock = rowById(line.productId)!.stock;
      stock[transfer.toBranchId] = (stock[transfer.toBranchId] ?? 0) + item.quantityReceived;
    }
    const done = transfer.lines.every((l) => l.quantityReceived >= l.quantityDispatched);
    transfer.status = done ? "RECEIVED" : "PARTIALLY_RECEIVED";
    if (done) transfer.receivedAt = new Date().toISOString();
  }
  return transferJson(transfer);
}

export { MockError };
export const mockWarehouse = branches[0];
