# Auditoría Hammer POS — 2026-12-10

Solo lectura: no se cambió código. Rama `Hammer-V1`, commit `2453de5`.

**Qué hace este repo:** Hammer es el POS/ERP de una ferretería con 3 sucursales (Managua, Masaya, Rivas). Vende por unidad, peso, metro y madera; maneja caja, tesorería, inventario con "fusión" (paquete y suelto comparten stock), compras, planilla y un motor de alertas (Brain). Backend Next.js + Prisma + Neon; frontend Next.js como PWA en tablets.
**Carga asumida:** 3 cajas vendiendo a la vez, 2–3 encargados y un Master; ~3,000 productos × 3 sucursales; crons cada 10 min y cada hora. No es "un usuario", así que las carreras de doble clic y los N+1 sí cuentan.

**Estado automático:** `tsc` limpio en API y frontend; 2,289 pruebas del API y 607 del frontend pasan; knip del API: 52 exports y 14 tipos sin uso fuera de su archivo.

---

## Hay que arreglar (dinero, seguridad, datos)

**1. Un cajero puede cerrar una caja auto-cerrada con faltante como "cuadrada" sin contar** (`hammer-api/src/app/api/branch/cash/sessions/[id]/review-auto-close/route.ts:57-63`, `hammer-api/src/modules/cash-session/review-policy.ts:11`)
- **Qué es:** Cuando una caja se cierra sola (auto-cierre), alguien de la sucursal la revisa y pone cuánto contó.
- **Problema:** La ruta de sucursal reenvía `confirmOk` del cuerpo y la política hace `countedCash = confirmOk ? expectedCash : counted`. Un POST `{cashSessionId, confirmOk:true}` de cualquier usuario con permiso de operar caja cierra una sesión con faltante de C$5,000 con diferencia 0, sin ver ni contar nada. La pantalla de sucursal no manda ese campo, pero el API lo acepta; solo Master debía poder.
- **Arreglo:** En esa ruta pasar `confirmOk: false` fijo (una línea).
- **Si se omite:** El faltante desaparece del P&L y del conteo a ciegas.

**2. El MFA se apaga sin código** (`hammer-api/src/modules/auth/mfa-service.ts:105-108`, `hammer-api/src/app/api/account/mfa/route.ts:51-67`)
- **Qué es:** `POST /api/account/mfa` inicia la configuración del segundo factor.
- **Problema:** `initMfaSetup` hace `update({ mfaSecret: nuevo, mfaEnabled: false })` sin mirar si ya estaba activo. Un Master deja la tablet abierta → un POST deja el MFA apagado y el siguiente login entra solo con contraseña. El `DELETE` sí pide código; este camino no, y no audita ni revoca sesiones.
- **Arreglo:** En `initMfaSetup`, si `user.mfaEnabled` lanzar error "desactivá el MFA con tu código antes de reconfigurarlo".
- **Si se omite:** El segundo factor de los roles críticos se anula desde cualquier sesión viva.

**3. Anular o devolver una venta por tarjeta/transferencia deja el dinero en Tesorería** (`hammer-api/src/modules/sales/service.ts:1423-1427`, `hammer-api/src/modules/sales-returns/service.ts` rama no-CASH ~690-720)
- **Qué es:** Al cobrar, `recordSaleTenderEntriesTx` escribe una entrada IN en `TreasuryEntry` por cada pago TRANSFER/CARD; el saldo de cuenta es SUM(IN) − SUM(OUT).
- **Problema:** La anulación solo marca `Payment.status = VOIDED`; la devolución solo crea `Refund`. Nadie escribe la salida. Venta C$5,000 por transferencia a BAC → Master la anula → BAC sigue mostrando +5,000. No existe ninguna reversión (grep `SALE_TRANSFER|SALE_CARD`).
- **Arreglo:** En `cancelSaleOrderTx` y en `executeSaleReturn`, por cada tender con entrada de tesorería crear la contraparte OUT (`createTreasuryEntryTx` con `direction: "OUT"`, nota "Anulación orden X").
- **Si se omite:** El saldo bancario del sistema crece con cada anulación.

**4. Un total con 3 o más decimales no se puede cobrar** (`hammer-api/src/modules/sales/totals.ts:3-10`, `hammer-api/src/modules/payments/service.ts:340`, `hammer-api/src/modules/discounts/service.ts:224`)
- **Qué es:** El subtotal de línea se guarda tal cual sale de `cantidad × precio − descuento`, y al cobrar el servidor exige `total.eq(grandTotal)` exacto. La respuesta al POS sale redondeada a 2 decimales.
- **Problema:** 1.5 m × C$12.75 = 19.125 → pantalla 19.13 → "Monto de pago inválido". Campaña 15% sobre C$365.50: `unitPrice * (val/100)` en flotante da 54.824999… → orden imposible de pagar.
- **Arreglo:** `calculateLineSubtotal` termina con `.toDecimalPlaces(2, ROUND_HALF_UP)` (ya lo hace `line-surcharge.ts:30`); `calculateDiscountForProduct` devuelve `Math.round(x*100)/100`.
- **Si se omite:** La cajera borra la línea o cambia cantidad para poder cobrar; cualquier campaña porcentual bloquea ventas.

**5. Cuentas por pagar pierde el IVA en pedidos con productos de fusión** (`hammer-api/src/modules/purchase-orders/payables.ts:56-74,105-106`)
- **Qué es:** La deuda de un pedido se calcula desde los movimientos PURCHASE_IN más `recibido × IVA por unidad` de cada línea, buscando el movimiento por `line.productId`.
- **Problema:** El movimiento se guarda con el producto canónico (varilla) y cantidad en unidad base; la línea tiene la presentación (quintal). El mapa no encuentra el id → IVA = 0. Pedido de 10 quintales a C$1,000 + IVA C$150: deuda C$10,000 en vez de C$11,500. El test solo cubre productos sin fusión.
- **Arreglo:** En el llamador, resolver `line.productId` al canónico y dividir `unitTaxAmount` por el factor (igual que `resolveReceptionForOrders`, `purchase-orders/service.ts:262`); un test con línea de fusión.
- **Si se omite:** Se paga al proveedor menos de lo debido en cada pedido de hierro o cemento por presentación.

**6. Aprobar marca APPROVED antes de ejecutar; si la acción falla queda aprobado sin aplicarse** (`hammer-api/src/app/api/approvals/[id]/route.ts:96-150` y ramas DISPATCH_OVERRIDE, RETAINED_CASH_EXPENSE, préstamo; `hammer-api/src/modules/inventory/stock-count-service.ts:250,270`)
- **Qué es:** La cola de aprobaciones resuelve la solicitud y luego ejecuta la acción real (ajuste de stock, gasto de caja retenida, préstamo). El conteo físico aprobado crea la Entrada después, fuera de su transacción.
- **Problema:** `resolveRequest` confirma en su propia transacción; la acción corre después en un `try`. Si falla (sin costo, timeout), la solicitud queda APPROVED y no se puede reintentar (`APPROVAL_ALREADY_RESOLVED`). Peor: en STOCK_ADJUSTMENT, si `payloadJson` no trae `desiredQuantity` se aprueba en silencio sin mover nada. La rama de compra de material ya lo hace bien (ejecuta primero, resuelve después).
- **Arreglo:** Mismo orden que la compra de material en las otras 4 ramas; en el conteo, devolver a SUBMITTED si el intake falla.
- **Si se omite:** Ajustes y gastos "aprobados" que nunca pasaron, sin forma de repetirlos.

**7. Confirmar un depósito bancario dos veces crea dos depósitos** (`hammer-api/src/modules/treasury/service.ts:811-997`, `prisma/schema.prisma` BankDeposit.referenceNumber sin unique)
- **Qué es:** `confirmBankDeposit` crea `BankDeposit` + transferencia y baja la custodia de la sucursal.
- **Problema:** El único freno es que la custodia tenga saldo. Doble clic o reintento de red con la misma boleta y custodia ≥ 2× el monto → dos depósitos reales. Es el mismo síntoma que obligó a reiniciar Tesorería en 0 el 2026-12-01 (Rivas).
- **Arreglo:** Dentro del tx (ya hay FOR UPDATE de la custodia), `findFirst({ bankAccountId, referenceNumber, voidedAt: null })` y rechazar con 409 si existe y viene boleta.
- **Si se omite:** Vuelve a pasar lo de Rivas.

**8. Devolución en efectivo desde la caja de otra sucursal** (`hammer-api/src/modules/sales-returns/service.ts:726-727`)
- **Qué es:** Al ejecutar una devolución en efectivo el cliente manda el `cashSessionId` de donde sale la plata.
- **Problema:** Solo se valida `status === OPEN`. Un usuario de Masaya con permiso de devolver manda la sesión abierta de Rivas → `REFUND_OUT` en la gaveta de Rivas, que sale corta.
- **Arreglo:** `include: { physicalCashBox: true }` y comparar `branchId` con el de la devolución (como `sales/service.ts:935`).
- **Si se omite:** Faltantes inexplicables en otra sucursal.

**9. Cambiar la cantidad de una línea rompe el descuento de campaña** (`hammer-api/src/modules/sales/service.ts:468-470`)
- **Qué es:** El POS cambia cantidad con `PATCH { quantity }`; el descuento guardado es un monto absoluto.
- **Problema:** Se conserva el monto sin escalar. Cemento C$440 con campaña 10%: 1 → 2 sacos deja descuento C$44 (ahora 5%) → cliente paga 836 en vez de 792. 2 → 1 deja C$88 sobre 440 (20%) → "Este rol no puede aplicar ese descuento" y la cajera queda bloqueada.
- **Arreglo:** Si cambia `quantity` sin `discountAmount`: `existing.discountAmount.mul(quantity).div(existing.quantity)`.
- **Si se omite:** Cobros de más y cajeras bloqueadas en cada campaña.

**10. "Fijar stock" en productos de fusión o con paquetes suma o multiplica en vez de fijar** (`hammer-api/src/modules/catalog-inventory/import-service.ts:1345-1349`; `hammer-api/src/modules/inventory/service.ts:1929-1942,2073-2090`)
- **Qué es:** Importar un conteo desde Excel o cargar "solo cantidad" en un producto con paquetes.
- **Problema:** La importación lee el saldo del miembro derivado (siempre 0, el stock vive en el canónico) → delta = cantidad → SUMA 10 quintales encima de las 300 varillas. En la Entrada, si el usuario elige la unidad base, "500 UNIDAD" se guarda como 500 cajas = 5,000 unidades; y contar "2 cajas" genera un kardex −5 con el saldo intacto.
- **Arreglo:** Leer con `getSharedInventoryBalance` y comparar en unidad base; si `isBaseUnit` tratar la cantidad como sueltos y derivar el movimiento de `equivalentBaseAfter − equivalentBaseBefore`.
- **Si se omite:** Cada conteo importado duplica stock en lo fusionado.

**11. El seed de desarrollo corre contra cualquier base y siembra contraseñas conocidas** (`hammer-api/prisma/seed.ts:34,45,139-162`)
- **Qué es:** `prisma db seed` crea el Master y 4 usuarios demo (`vendedor`, `cajero`, …).
- **Problema:** Sin chequeo de `NODE_ENV` ni de host. Con el `DATABASE_URL` de producción en el `.env`, deja 4 usuarios activos con contraseña pública (`Hammer1234!`), `mustChangePassword: false`, y reactiva a cualquier "cajero" desactivado.
- **Arreglo:** 3 líneas al inicio de `main()`: abortar si `NODE_ENV === "production"` o si `DATABASE_URL` no apunta a localhost.
- **Si se omite:** Una corrida accidental abre la caja a quien conozca el repo.

**12. Traslados en tránsito no tienen salida** (`hammer-api/src/modules/transfers/service.ts:480-482`)
- **Qué es:** Cancelar un traslado IN_TRANSIT/PARTIALLY_RECEIVED lanza "requiere flujo de retorno".
- **Problema:** Ese flujo no existe en API ni frontend. MGA manda 20 sacos, RIV recibe 15: los 5 restantes no están en ningún saldo y el traslado queda abierto para siempre. `staleTransfers` los cuenta pero nadie puede cerrarlos.
- **Arreglo:** En `cancelTransferTx` permitir esos estados posteando TRANSFER_IN en origen por `quantity − receivedQuantity` y cerrar con nota (reusa `createInventoryMovementTx`).
- **Si se omite:** Stock fantasma e inventario de red inflado.

**13. Cualquier usuario lee cualquier Entrada de inventario con costos** (`hammer-api/src/app/api/inventory/multi-branch-intake/[id]/route.ts:8-15`)
- **Qué es:** GET de una entrada devuelve `linesJson` con `unitCost` y `salePrice` de todas las sucursales.
- **Problema:** Solo `assertAuthenticated`. Un cajero de Rivas con el id (aparece en el historial) ve los costos de compra de Managua. El POST hermano sí exige permiso por sucursal.
- **Arreglo:** Tras cargar, exigir Master o `canInBranch(INVENTORY_MOVEMENT_POST)` en alguna de sus sucursales.
- **Si se omite:** Fuga de costos y márgenes entre sucursales.

**14. "Hoy" en el frontend es el día UTC: después de las 6 pm ya es mañana** (18 usos; p. ej. `hammer-frontend/src/components/finance/attendance-panel.tsx:260,376`, `src/app/app/master/treasury/page.tsx:772,1444`, `src/app/app/branch/money-week/page.tsx:124`, `src/components/payroll/employee-manager.tsx:705`, `employee-profile-drawer.tsx:90`)
- **Qué es:** `new Date().toISOString().slice(0,10)` como fecha por defecto y como `max` de inputs de fecha.
- **Problema:** Managua es UTC-6. Falta registrada a las 6:30 pm queda fechada mañana (y el `max` también lo permite). Saldo inicial de cuenta en Tesorería fechado mañana. El 31 a las 7 pm "Entradas por cuenta" arranca el mes siguiente → panel vacío.
- **Arreglo:** Mover `localToday()` (`attendance-roll-call-modal.tsx:24`) a `lib/format.ts`, reemplazar las 18 llamadas, borrar `todayManaguaYmd`.
- **Si se omite:** Asistencia y saldos fechados al día siguiente en cada turno de tarde.

## Conviene arreglar

**15. El modo offline casi nunca funciona y su API acepta cualquier precio** (`hammer-frontend/src/app/app/layout.tsx:35-39`, `public/sw.js:57-64`, `src/hooks/use-offline-mode.ts:55-66`, `src/components/pos/hooks/use-pos-catalog.ts:104,194`; `hammer-api/src/modules/sales/offline-sync.service.ts:131-133`)
- **Qué es:** ~600 líneas de carrito offline, cola en IndexedDB, catálogo cacheado y sincronización.
- **Problema:** Sin red, recargar la PWA pide `/api/auth/session`, el service worker responde 503 y el layout manda a `/login`, que no funciona sin red: el offline solo sirve si la pestaña ya estaba abierta. El catálogo cacheado se pisa con cada búsqueda (solo top 5 + últimos 24). Una venta que el servidor rechaza queda "1 fallida" para siempre sin mostrar por qué ni poder descartarla. Y el API offline mide el % de descuento contra el `unitPrice` que manda el dispositivo (online ya se corrigió con `computeDiscountAgainstCatalogPrice`): `unitPrice: 300` para catálogo C$440 pasa como 0%.
- **Arreglo:** Decidir primero. Si se mantiene: guardar la sesión en IndexedDB al autenticar y usarla cuando `!navigator.onLine`; fusionar el catálogo por id; mostrar `syncError` con botón "Descartar"; validar el descuento contra el catálogo en `syncOfflineSale`. Si no: borrar todo el camino offline.
- **Si se omite:** Promesa que no se cumple y una puerta de venta a precio libre.

**16. El precio dinámico de Analítica suma la planilla de todos los meses pasados** (`hammer-api/src/modules/analytics/dynamic-pricing.ts:69-72`)
- **Qué es:** Prorratea el gasto operativo mensual por unidad para sugerir precio (`/api/analytics/products?withPricing=true`).
- **Problema:** `aggregate` sobre `isActive: true, kind != PAID` sin ventana de vigencia. La planilla crea una fila por empleado y mes y nunca desactiva las anteriores; además entran Equipo y Personal del dueño. Tras 12 planillas, "gasto mensual" = 12 planillas.
- **Arreglo:** Reemplazar el aggregate por `getMonthlyExpensesByBranch(branchId)` (`pricing/service.ts:229`), que ya filtra vigencia y categorías fuera de operación.
- **Si se omite:** El precio sugerido sube con cada mes que pasa.

**17. Brain genera ruido y esconde lo grave** (`hammer-api/src/modules/brain/engine.ts:264-270,294`; `detectors/inventory-detector.ts:71-81`; `detectors/purchasing-detector.ts:32-45,67-89`)
- **Qué es:** Cada detector devuelve alertas; el motor recorta a 150 por detector y auto-cierra las que ya no se detectan.
- **Problema:** El recorte es `slice(0,150)` en orden de llegada, no por gravedad: con 1,379 productos sin costo, las CRÍTICAS de "vende bajo costo" que salen después nunca se guardan, y como hay un detector "capped" el auto-cierre se apaga para TODOS. Las "ventas recientes" de inventario son `take: 2000` sin `orderBy`: una muestra distinta cada hora, así que un producto tiene ventas una hora y no la siguiente → la alerta se cierra y se reabre. "Compra sugerida por stock crítico" emite una ALTA por cada existencia en cero rotando de 100 en 100 (miles de ceros legítimos), duplicando a reorder e inventory.
- **Arreglo:** Ordenar `filtered` por gravedad antes del `slice` y auto-cerrar por detector; `groupBy` por producto/sucursal en lugar de `take: 2000` (como `reconcileSales90dTx`); borrar la regla de stock cero del purchasing-detector.
- **Si se omite:** La bandeja acumula ruido, la gente deja de mirarla y lo crítico se pierde.

**18. La sesión sigue válida si la base falla al verificar revocación** (`hammer-api/src/modules/auth/service.ts:247-283`)
- **Qué es:** En cada petición se verifica que el token no esté revocado y que el usuario siga activo; se cachea 30 s.
- **Problema:** El `catch` solo loguea y después cachea la sesión como buena. Con Neon inestable, un usuario desactivado o con contraseña cambiada sigue operando.
- **Arreglo:** En el `catch`, `return null` (401; el cliente reintenta).
- **Si se omite:** La revocación es "a veces" justo cuando el sistema está raro.

**19. La revisión de una caja auto-cerrada ignora los dólares** (`hammer-api/src/modules/cash-session/service.ts:777-797`)
- **Qué es:** El auto-cierre guarda `expectedUsdAmount`; la revisión pide solo el conteo en C$.
- **Problema:** Sesión con venta de US$100 que se auto-cierra → el revisor cuenta C$, diferencia 0, los US$100 nunca se reconcilian ni entran a custodia.
- **Arreglo:** Exigir `countedUsdAmount` cuando `expectedUsdAmount > 0` y reusar `cashCloseDifference` (ya existe y tiene test).
- **Si se omite:** Dólares de días auto-cerrados fuera de todo control.

**20. El +6% de tarjeta y la retención se redondean distinto en pantalla y servidor** (`hammer-frontend/src/components/payments/payment-composer.tsx:83-85,131-132` vs `hammer-api/src/modules/payments/card-price.ts:19`, `retention.ts:101`)
- **Qué es:** La pantalla calcula el cargo con flotantes; el servidor con Decimal HALF_UP.
- **Problema:** Todo monto con centavos .25/.75 difiere 1 centavo: C$466.25 → pantalla 494.22, servidor cobra 494.23 (8,120 montos bajo C$20,000). "Otro %" de retención con 1.333% sobre C$1,000: cliente manda 13.30, servidor exige 13.33 → "El monto del pago no coincide". Sin test para `cardCharge` ni `retentionCharge`.
- **Arreglo:** Calcular en centavos como ya hace `usdToNio` en el mismo archivo; limitar "Otro %" a 2 decimales; dos `it()` con 2.75 y 466.25.
- **Si se omite:** Ticket y datáfono difieren 1 centavo; retenciones raras rechazadas.

---

**Veredicto:** No está sano. Primero el 1 (faltante que desaparece), el 2 (MFA) y el 3 (Tesorería que crece con anulaciones); luego 4–7, que afectan cobros y deuda a proveedores todos los días.

**Lean: −~1,900 líneas posibles, −0 dependencias.** Rutas cron `cash-auto-close` y `operational-day-sweep` (duplican `operational-automation`, nadie las llama); `normalizeDirectSaleTenders` (= `normalizeTenders`, `sales/service.ts:775-809`); `round2` definido 7 veces en el frontend; `productTextSearchSql` (envoltorio de una línea); pantalla Cobros + `use-cash-session-status` (~900 líneas) si el dueño confirma que no vuelve; 52 exports + 14 tipos del knip del API y 8 + 8 del frontend. `@neondatabase/serverless` aparece "sin uso" en knip pero es peer de `@prisma/adapter-neon`: no borrar.

**Dejé fuera 22 hallazgos menores** (lista completa abajo).

**No revisado:** no se corrió nada contra la base de producción (todos los casos son por lectura de código); knip del frontend bloqueado por política del equipo (binario nativo); `hammer-agent/` (cámaras); `production/` (recetas), `timber/` salvo confirmación de viaje, `payroll-calculator.ts` a fondo, `rbac/policies.ts` matriz completa, tests e2e, migraciones SQL, `master/page.tsx` (1,892 líneas), `catalog-inventory/service.ts` L30-130 (posible segundo resolvedor de costo), `import-service.ts` vista previa, barcode-search, fusion-wizard, replenishment desde L120.

---

## Menores (fuera del top 20)

Caja/Tesorería: guardia de órdenes pendientes usa la ventana de hoy, no la del turno, y la misma consulta está duplicada en `cashier/cash-sessions/close/route.ts:73-95` (muerta); depósitos no validan que la cuenta sea de la sucursal (`assertCashDepositTargetTx` sin `accountsForBranchWhere`); dos cálculos del efectivo esperado (number en `cash-session/service.ts:52-70`, Decimal en `day-summary.ts:391-400`); `getBranchCashPosition` cuenta una sola caja abierta (`findFirst`); N+1 en `listPendingReviewDays` (100 días × ~20 consultas) y `cash-positions`; `getTodayClosure` escribe un AuditLog en cada GET.

Ventas: dos solicitudes de devolución a la vez sobre la misma línea pasan (sin FOR UPDATE; la cancelación sí lo tiene); buscador de clientes de crédito hace 41 consultas por tecla.

Inventario: conteo manual calcula el delta antes del lock (`inventory/service.ts:1666,1792`); numeración IM-/TRG-/POG- por max+1 choca con dos usuarios a la vez (P2002 en `sequence`); abrir/cerrar paquete no refresca `ProductBranchState`; borrar producto con pedido pendiente da 500 por FK en vez de "desactivar".

Frontend: cantidad del ticket no acepta coma decimal (teclado Android en español); Cobros apagada pero alcanzable desde Mi día con 4 polls cada 12 s con `critical`; 47 `toLocaleString("es-NI")` fuera de `format.ts` (5 son dinero a mano).

Jobs: detector legado `ai-insights` dentro de Brain crea una decisión por línea de venta y usa horas UTC (quitar de `engine.ts:219` y `detector-registry.ts:19`); cron cleanup con 7 pasos secuenciales sin try/catch y 60 s; "Estado de inventario desactualizado" nueva cada noche (fecha en el fingerprint); dos reglas de "gasto del mes" en Precios (`getExpenseSummaryByBranch` sin `OUTSIDE_OPERATION_CATEGORIES`); cash-detector abre una transacción por sesión de 30 días cada hora; `POST /api/analytics/classify` ~6,000 consultas secuenciales sin `maxDuration`.

Seguridad: `receipt-upload` devuelve el mensaje crudo de `@vercel/blob`; MFA es opcional para roles críticos (decisión pendiente del dueño).
