/**
 * catalog-filtros-y-alcance.test.mjs
 * ────────────────────────────────────────────────────────────────────────────
 * docs/COSTO-UNA-FUENTE.md, ciclo de blindaje — dos cosas que este prompt
 * pedía cerrar en catalog-inventory-admin.tsx: la barra de filtros dejó de
 * apilarse (Parte A), y "Todas las sucursales" dejó de mostrar costos de
 * una sucursal arbitraria (Parte B/C).
 *
 * Tests estructurales (leen el código fuente), sin backend ni render —
 * misma convención que fusion-cost-reconciliation.test.mjs.
 *
 * Ejecutar: npm run test:unit
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(__dirname, "..", "..", "src");

function read(rel) {
  const abs = join(SRC, rel);
  assert.ok(existsSync(abs), `Archivo no existe: ${rel}`);
  return readFileSync(abs, "utf8");
}

const ADMIN = "components/catalog-inventory/catalog-inventory-admin.tsx";

test("Parte A: la barra de filtros no usa .hm-input directo sin envolver — el control que queda (categoría) sigue en su propio div con ancho fijo", () => {
  const c = read(ADMIN);
  // El bug: .hm-input declara width:100% (globals.css), así que un select
  // sin envolver ocupa la fila entera. La barra de filtros envuelve
  // buscar/categoría cada uno en su propio div w-[NNNpx].
  assert.match(c, /<div className="w-\[200px\]">\s*<label htmlFor="cat-category"/, "categoría envuelta en div de ancho fijo, con label");
});

test("Parte A.2: el select que queda (categoría) tiene label real (htmlFor/id)", () => {
  const c = read(ADMIN);
  assert.ok(c.includes('id="cat-category"'), "select de categoría debe tener id");
  assert.ok(c.includes('htmlFor="cat-category"'), "debe existir un label asociado a cat-category");
});

// prompt-inventario-unificado.md Commit 1 §4 — "un solo selector de
// sucursal: el desplegable que ya está en la barra... se borran el
// <select> 'Sucursal' del encabezado viejo". El de acá (id="cat-branch")
// contradecía al de la barra (bug #4 del doc: "Managua Central" en la
// barra, "Todas las sucursales" en esta pantalla, al mismo tiempo).
test("Parte A.4 — LA QUE IMPORTA: el <select> de sucursal propio de este encabezado se borró, branchId viene de useInventoryScope (la barra)", () => {
  const c = read(ADMIN);
  assert.ok(!c.includes('id="cat-branch"'), "el select de sucursal propio del encabezado viejo no debe existir más — contradecía al de la barra");
  assert.ok(c.includes("useInventoryScope()"), "branchId debe salir del hook de alcance compartido, no de un useState propio");
  assert.ok(!c.includes('const [branchId, setBranchId] = useState("")'), "ya no debe haber un useState local de branchId");
});

test("Parte A.3: sin botón Aplicar en la barra de filtros — branchId/categoryId ya disparan recarga sola", () => {
  const c = read(ADMIN);
  const barraFiltros = c.slice(c.indexOf("Barra de filtros"), c.indexOf("Tabs — subrayado"));
  assert.ok(!barraFiltros.includes(">Aplicar<"), "el botón Aplicar debe haberse eliminado de la barra de filtros");
});

test("Parte B (backend): getCatalogInventoryCenter ya no cae a branches[0] — resolveCostScope no tiene ese fallback", () => {
  const service = readFileSync(resolve(__dirname, "..", "..", "..", "hammer-api", "src", "modules", "catalog-inventory", "service.ts"), "utf8");
  assert.ok(!service.includes("branches[0]?.id ?? null"), "el fallback viejo (costBranchId = params.branchId ?? branches[0]?.id ?? null) no debe existir más");
  assert.ok(service.includes("export function resolveCostScope"), "debe existir resolveCostScope, pura y exportada para test");
  assert.ok(service.includes('const { costBranchId, costScope, costBranchName } = resolveCostScope('), "getCatalogInventoryCenter debe llamar a la función real, no reimplementar la lógica");
});

test("Parte C.1/C.3: el frontend renombró baseCost a effectiveCost y agrega costScope/costBranchId/costBranchName al tipo de respuesta", () => {
  const c = read(ADMIN);
  assert.ok(!c.includes("baseCost: number"), "el campo viejo (siempre-número, sin scope) no debe existir en el tipo ProductRow");
  assert.ok(c.includes("effectiveCost: number | null"), "ProductRow debe declarar effectiveCost como nullable");
  assert.ok(c.includes('costScope: "BRANCH" | "NETWORK"'), "CenterData debe declarar costScope");
  assert.ok(c.includes("costBranchId: string | null"), "CenterData debe declarar costBranchId");
});

test("Parte C.1: las celdas de costo/precio de la tabla de Productos usan formatCostOrDash — '—', no 'C$0.00' ni 'N/D'", () => {
  const c = read(ADMIN);
  assert.ok(c.includes("function formatCostOrDash"), "debe existir el formateador dedicado (guion, no N/D)");
  assert.match(c, /formatCostOrDash\(value: number \| null\)[\s\S]{0,80}value === null \? "—"/, "sin valor, formatCostOrDash debe devolver el guion, nunca N/D ni 0");
  // Las celdas de la tabla de Productos deben usar el formateador nuevo.
  assert.ok(c.includes("formatCostOrDash(product.effectiveCost)"), "la celda de Costo debe leer product.effectiveCost con formatCostOrDash");
  assert.ok(c.includes("formatCostOrDash(rowEffectivePrice)"), "la celda de Precio debe usar el mismo formateador");
});

test("Parte C.1: el encabezado de las columnas de costo/precio trae un tooltip cuando costScope es NETWORK", () => {
  const c = read(ADMIN);
  assert.ok(c.includes("Elegí una sucursal para ver costos y precios"), "debe existir el tooltip exacto pedido");
});

test("Parte C.2: aviso de alcance de red — una línea de texto, no una alerta ámbar", () => {
  const c = read(ADMIN);
  assert.ok(c.includes("Mostrando existencias de todas las sucursales"), "debe existir el aviso cuando costScope es NETWORK");
  assert.ok(c.includes("Los costos y precios dependen de la sucursal"), "debe explicar por qué costo/precio no se muestran");
});

test("Parte C.3: con sucursal elegida, el encabezado de columna dice 'Costo · {código}' — mismo patrón que Precios y costos", () => {
  const c = read(ADMIN);
  assert.match(c, /Costo\{data\.costScope === "BRANCH" && costBranchCode \? ` · \$\{costBranchCode\}` : ""\}/, "el encabezado de Costo debe incluir el código de sucursal cuando hay una elegida");
});


test("'Precios y costos' (?tab=pricing) se retiró del centro: links viejos se redirigen y cada camino lleva a un lugar real", () => {
  const c = read(ADMIN);
  assert.ok(!existsSync(join(SRC, "components/catalog-inventory/pricing-panel.tsx")), "PricingPanel (buscador que filtraba solo la página cargada) ya no existe");
  assert.ok(!c.includes('tab === "pricing"'), "el centro ya no dibuja esa pestaña");
  assert.match(c, /RETIRED_PRICING_TAB_HREF = "\/app\/master\/pricing\?tab=current"/, "?tab=pricing redirige a Precios vigentes");
  assert.ok(c.includes("router.replace(RETIRED_PRICING_TAB_HREF"), "la redirección es replace, no deja la URL vieja en el historial");
  assert.ok(c.includes("/products/${product.id}?tab=pricing"), "el botón Precio de la fila abre el perfil en Precios y costos");
  assert.ok(c.includes('onNavigate("products", "NO_PRICE")'), "'Sin precio de venta' filtra la Lista como 'Sin costo'");
  const profile = read("components/catalog-inventory/product-360.tsx");
  assert.ok(profile.includes("/branch-settings"), "la asignación manual por sucursal (lo único propio de la pestaña retirada) vive en el perfil");
});

test("los buscadores de productos buscan en el servidor — cargar la lista topa en 1000 y hay más productos", () => {
  const combobox = read("components/catalog-inventory/product-combobox.tsx");
  assert.ok(combobox.includes('new URLSearchParams({ isActive: "true", limit: String(limit), q })'), "el buscador pide al servidor por lo escrito");
  const calculator = read("components/pricing/pricing-calculator-panel.tsx");
  assert.ok(!calculator.includes("productOptions"), "la Calculadora ya no carga la lista completa en un <select>");
  assert.ok(calculator.includes("<ProductCombobox"));
  const barcodes = read("components/catalog-inventory/product-barcodes-tab.tsx");
  assert.ok(!barcodes.includes("limit=1000"), "mover un código tampoco carga la lista completa");
  for (const page of ["app/app/master/purchase-orders/page.tsx", "components/replenishment/new-shipment-dialog.tsx", "components/replenishment/purchase-list-tab.tsx"]) {
    assert.ok(!read(page).includes('fetch("/api/catalog/products")'), `${page} no debe cargar la lista completa`);
  }
  assert.ok(read("components/replenishment/new-shipment-dialog.tsx").includes("inStockOnly: true, limit: 100"), "Nuevo envío ofrece todo lo que tiene existencia en el origen, madera incluida");
  assert.ok(read("components/replenishment/purchase-list-tab.tsx").includes("excludeTimber"), "Compras sigue sin ofrecer madera");
});

test("el perfil permite cambiar precios: el general y el propio de cada sucursal, incluso si ya tiene uno", () => {
  const profile = read("components/catalog-inventory/product-360.tsx");
  assert.ok(profile.includes("JSON.stringify({ standardSalePrice: price"), "el precio general se guarda desde el perfil");
  assert.ok(profile.includes('raw?.error?.code === "PRICE_DEVIATES_FROM_FUSION"'), "el desvío de fusión se confirma, igual que en Fusiones");
  assert.match(profile, /"Agregar motivo" : "Cambiar precio aquí"/, "una sucursal con precio propio también puede cambiarlo sin volver al general");
});
