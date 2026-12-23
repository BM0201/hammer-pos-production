# Revisión: cierre del día, Tesorería y a dónde va el dinero (2026-12-23)

Cómo se hizo: lectura del código (dos recorridos completos) y datos reales de
producción del 1 al 23 de diciembre de 2026, solo lectura. Los defectos marcados
"leído" salen de leer el código; no se reprodujeron en la app.

## 1. Cómo se usa de verdad (1 al 23-dic)

| Dato | Managua | Masaya | Rivas |
|---|---|---|---|
| Cajas cerradas por la cajera | 6 | 19 | 18 |
| Cajas que se cerraron solas | 7 | 0 | 1 |
| Horas hasta que alguien las contó | 18 | — | 14 |
| Efectivo declarado "se queda" | 100% | 98% | 100% |
| Efectivo declarado "a depositar" al cierre | C$0 | C$0 | C$0 |
| Guardado en sucursal según el sistema | C$290,385 | C$216,400 | C$181,030 |

- El sistema dice que hay **C$687,815 guardados en las sucursales** esperando depósito.
  Nadie cuenta ese dinero: el número solo sube con cada cierre.
- En todo el mes hay **4 depósitos al banco** (C$253,890). Tres salieron con
  "Depositar a cuenta" desde Tesorería; ninguno desde el cierre de caja.
- **Tarjetas:** 44 ventas (C$144,970) y una sola liquidación (C$6,782).
  "Por liquidar" lleva C$137,361.
- **Transferencias:** 94, entran solas a la cuenta (C$539,202). Funciona bien.
- **Días:** los 51 días están confirmados. Esa parte se usa y funciona.
- No hay política de depósito en ninguna sucursal y el ahorro de emergencia está en 0%.

## 2. Lo que está mal o sobra

### A. El rastro del dinero se corta en la sucursal
1. "Guardado en sucursal" es una cuenta que nadie verifica. No existe un conteo de
   lo guardado, así que si el dueño toma dinero, paga algo en efectivo o deposita
   sin anotarlo, el sistema nunca se entera.
2. Hay dos fórmulas para lo mismo. Tesorería (`treasury/cash-monitor.ts:364`) y
   Finanzas › Bancos (`treasury/service.ts:1859`) pueden dar números distintos.
3. Hay además un tercer registro paralelo, la cuenta "Caja fuerte" (SAFE), que
   recibe el sencillo y la otra fórmula no (`treasury/service.ts:2208`).

### B. El cierre pide más de lo que se usa
4. Al cerrar, la cajera reparte lo contado en 4 montos (sencillo, resguardado,
   lo lleva una persona, depositar). En 50 de 51 cierres la respuesta fue "se queda".
5. Hay 5 formas de decir "se fue al banco" (depósito al cierre, envío a media
   jornada, directo desde lo guardado, entrega a una persona, liquidación de tarjeta).
   Solo se usa una.
6. La bandera Gaveta / Caja fuerte se pregunta y se guarda, pero nadie la lee.

### C. La caja que se cierra sola es un camino de segunda
7. Una caja cerrada sola nunca puede tener destino real: al revisarla queda
   AUTO_CLOSED y declarar exige CLOSED (`treasury/service.ts:2063`). Leído.
8. El sencillo contado en esa revisión se pierde; la apertura del día siguiente
   usa el fondo configurado (`treasury/service.ts:2243`). Leído.
9. Master revisa con un solo número y la sucursal billete por billete
   (`app/master/page.tsx:1638` contra `cash-session-panel.tsx:301`).
10. En Managua 7 de 13 cajas se cerraron solas y el dueño manda el conteo por chat.

### D. Tarjetas
11. La comisión se resta dos veces de "Por liquidar": sale el bruto completo y
    después otra vez la comisión (`treasury/service.ts:1539-1554`). Confirmado en el código.
12. La comisión se escribe a mano cada vez y arranca en 0. No hay % guardado.

### E. Cosas rotas (leído en el código, sin reproducir en la app; 13 y 14 comprobados línea por línea)
13. "Enviar depósito" del panel lateral no manda la cuenta y la API la exige para un depósito:
    falla siempre (`components/navigation/cash-indicator-panel.tsx:203`, `treasury/validators.ts:137`).
14. "Gasto con efectivo retenido" da error 409 siempre: necesita un tope que
    ninguna pantalla escribe (`treasury/service.ts:2883`).
15. No se puede crear una cuenta "Caja fuerte" desde la pantalla
    (`treasury/page.tsx:993`, `validators.ts:8`).
16. Una cuenta desactivada desaparece de la lista y ya no se puede reactivar.
17. La revisión de caja busca su aviso de Brain con otra clave y no lo cierra
    (`cash-session/service.ts:852` contra `auto-close-service.ts:314`).
18. Un cierre sin declarar destino no entra a lo guardado y nadie lo vuelve a pedir
    (`after-close/route.ts:34`).
19. El checklist del día dice "abiertas o en conciliación" pero solo cuenta las
    abiertas (`operations/day-summary.ts:71`).

### F. Restos viejos todavía visibles
20. Menú "Cierres de Caja" lee una tabla que ya nada llena.
21. La limpieza forzada todavía puede copiar lo esperado como contado
    (`force-cleanup-service.ts:193`), lo mismo que se prohibió el 2026-12-18.
22. Hay dos pantallas para confirmar el día y dos paneles con el tipo de cambio.
23. "En tesorería", "Acumulado" y "Depositable ahora" son siempre el mismo número.

## 3. Propuesta: tres lugares y dos conteos

El dinero en efectivo vive en tres lugares: **Gaveta → Guardado en la sucursal → Banco.**
Todo lo demás (custodia por persona, caja fuerte paralela, envío a media jornada)
pasa a ser la excepción, no el camino normal.

**Conteo 1 — cerrar la caja (todos los días, cajera).**
Cuenta los billetes como hoy. Al guardar, el sistema hace solo lo que ya pasa
siempre: deja el sencillo en la gaveta y pasa el resto a Guardado. No hay ventana
de destino. Queda un botón pequeño "Alguien se llevó dinero" para el caso raro.
La caja que se cerró sola se cuenta en la misma pantalla y queda igual que una
cerrada a mano.

**Conteo 2 — contar lo guardado (cuando se deposita, o una vez por semana).**
Una pantalla nueva en Tesorería › Sucursales: "El sistema dice C$290,385. ¿Cuánto hay?"
Se cuenta, y la diferencia se explica con botones: lo deposité, pagué a un
proveedor, pagué un gasto, lo tomó el dueño, no sé. Cada respuesta crea el
movimiento que faltaba. Así el número vuelve a ser verdad cada semana.

**Depositar** sigue siendo el botón "Depositar a cuenta" de hoy, que ya es el
único que se usa.

**Tarjetas:** se guarda el % de comisión por cuenta y la liquidación se propone
sola con el neto; el dueño solo confirma lo que le llegó al banco.

### Qué se quita
- La ventana de 4 montos al cerrar (queda la excepción en un botón).
- El envío a media jornada, el posponer depósito y su panel lateral roto.
- La cuenta "Caja fuerte" paralela y la segunda fórmula de Finanzas.
- El menú "Cierres de Caja" y la copia de esperado en la limpieza forzada.

### Orden sugerido
| Fase | Qué | Tamaño |
|---|---|---|
| 1 | Arreglos chicos: comisión doble (11), caja cerrada sola igual que la manual (7, 8, 9), aviso de Brain (17), checklist (19), quitar menú viejo (20, 21) | chico |
| 2 | Cierre en un paso: sin ventana de destino, excepción en un botón | mediano |
| 3 | "Contar lo guardado" con la diferencia explicada + una sola fórmula | mediano |
| 4 | Tarjetas con % de comisión guardado | chico |

### Lo que hay que saber antes de empezar
- ¿Dónde están físicamente los C$687,815? Si ya se depositaron o gastaron, la
  fase 3 arranca con un primer conteo que pone el número real.
- Managua: ¿quién va a cerrar la caja cada día? Si va a seguir cerrándose sola,
  la fase 1 la deja al menos igual de completa que un cierre a mano.
