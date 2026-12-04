# Modo sin conexión — Fase 2: la caja que sigue trabajando sin internet

**Objetivo.** Que una caja emparejada siga atendiendo mesas, pedidos para llevar y cobros (con factura) cuando se cae el internet, y que todo suba solo al volver. Usa lo que dejó la fase 1: [plan-offline-fase1.md](plan-offline-fase1.md) y el contrato [api-sync.md](api-sync.md).

**Regla de siempre.** El restaurante que ya opera no debe notar nada. Todo lo nuevo funciona solo si:
1. la plataforma encendió `offlineMode` para ese restaurante, **y**
2. ese navegador está emparejado como aparato (tiene su token guardado).

En cualquier otro caso no se registra el service worker, no se guarda nada en el navegador y las pantallas son las de hoy.

## 0. Lo que encontré y que condiciona el plan

- Las pantallas de mesas, pedido y cobro se arman en el servidor (`app/(restaurante)/page.tsx`, `OrderScreen.tsx`) y llaman acciones del servidor. Sin internet no hay servidor: hace falta una versión que arme la pantalla con datos guardados en el aparato.
- Las piezas de pantalla (`FloorPlan`, `OrderWorkspace`, `CheckoutDialog`, `ComboPicker`, `DiscountPanel`, `TicketPrint`, `InvoicePrint`) ya son componentes del navegador que reciben los datos por props. **Se reusan tal cual**; solo cambia de dónde salen los datos y a quién llaman sus botones.
- Los cálculos de factura, descuento y propina (`lib/fiscal.ts`, `lib/discounts.ts`, `lib/tips.ts`, `lib/payments.ts`) son funciones puras: sirven igual en el aparato.
- El PIN del mesero se puede validar sin conexión con `pinHash` (fase 1).

## 1. Cómo funciona para el cajero

- **Con internet** la caja usa el sistema de siempre. En segundo plano mantiene al día una copia del menú, las mesas, las cuentas abiertas y sus números de factura apartados. Un indicador pequeño en la cabecera dice "Listo para trabajar sin conexión" o qué falta.
- **Se cae el internet.** La caja pasa sola a la **pantalla sin conexión** (`/sin-conexion`), con las mismas mesas, menú y cobro. Arriba se ve claramente "Sin conexión · N cambios por subir".
- **Vuelve el internet.** La caja sube los cambios en orden. Cuando no queda nada pendiente, ofrece "Volver al sistema en línea". Lo que no cuadró aparece en Ajustes → Sin conexión → Por revisar (fase 1).

### Límite importante de la fase 2

Sin el servidor local (fase 3), **cada aparato trabaja solo mientras no hay internet**: lo que hace la caja no lo ven la cocina ni los teléfonos de los meseros hasta que vuelva la conexión. Por eso en esta fase:
- la pantalla sin conexión es **solo para aparatos tipo Caja**;
- durante el corte, los pedidos se toman en la caja y la cocina trabaja con la pre-cuenta impresa (botón "Imprimir para cocina" en la pantalla sin conexión);
- los meseros con teléfono ven un aviso "Sin conexión: toma el pedido en la caja".

La fase 3 quita este límite.

## 2. Qué se guarda en el aparato

En IndexedDB (`ristemo-offline`), solo en aparatos emparejados:

| Almacén | Contenido |
|---|---|
| `device` | token, uid y datos del aparato |
| `snapshot` | último snapshot: catálogo (con su versión), agotados, cuentas abiertas, bloques |
| `orders` | estado local de las cuentas (las del snapshot más lo hecho sin conexión), por `orderUid` |
| `queue` | operaciones por subir, en orden (`opId`, `type`, `clientAt`, `payload`, estado) |
| `invoices` | facturas emitidas sin conexión, para reimprimir |

Nunca se guarda el PIN: solo `pinHash`, que ya viene en el snapshot.

## 3. Service worker

- Se registra **solo** en aparatos emparejados con el modo encendido.
- Guarda el armazón de la app: `/_next/static/*` (archivos con nombre único por versión), la página `/sin-conexion`, íconos y el manifiesto.
- **Nunca guarda** `/api/*`, acciones del servidor ni páginas del panel.
- Navegación: primero la red; si falla, responde con `/sin-conexion`.
- **Interruptor de emergencia.** Si el servidor contesta 401/403 (aparato dado de baja o modo apagado), el service worker se borra solo y borra lo guardado, salvo la cola de operaciones si aún tiene algo por subir.
- Cada versión nueva del sistema reemplaza la anterior al recargar (no se queda pegada una versión vieja).

## 4. La pantalla sin conexión

Una sola página del navegador (`/sin-conexion`) con vistas internas: PIN → mesas → pedido → cobro, y "para llevar".

- Arma las props de `FloorPlan`, `OrderWorkspace` y `CheckoutDialog` desde `orders` y `snapshot`.
- Los botones no llaman al servidor. Cada acción:
  1. se guarda como operación en `queue` (formato de `api-sync.md`);
  2. se aplica al estado local con las mismas reglas que el servidor (`lib/ops`), en una versión pura para el navegador (`lib/offline/local-ops.ts`).
- Para que los componentes puedan llamar a una cosa u otra, reciben sus acciones por un contexto (`PosActionsProvider`): en línea apunta a las acciones de hoy y sin conexión a las locales.

### Cobro y factura sin conexión

- Total, ISV, descuento y propina con las mismas funciones que el servidor.
- Descuento que necesita autorización: PIN del encargado validado con `pinHash`; viaja su nombre en `authorizedBy`.
- Factura: toma el siguiente número del bloque activo del aparato (`invoice: { blockId, sequence }`) e imprime con `InvoicePrint`, con el CAI y la fecha límite del bloque. Si el bloque no tiene números o pasó `deadline`, el cobro se hace **sin factura** y lo avisa.
- Con internet, la caja aparta un bloque nuevo cuando le quedan menos de 15 números (máximo 2 bloques, fase 1).

## 5. Subir los cambios

- Al volver la conexión, y cada 30 s mientras haya cola: `POST /api/sync/push` con hasta 200 operaciones en orden.
- `APPLIED`/`CONFLICT`/`REJECTED` se quitan de la cola (los dos últimos los ve el encargado en el panel); con `retryFrom` se reintenta desde ahí.
- Después: snapshot nuevo, para que el estado local quede igual al del servidor.
- El botón "Volver al sistema en línea" solo aparece con la cola vacía.

## 6. Despliegues

Cada uno en su PR, fuera de horas de servicio. **Ninguno necesita migración.**

| # | Qué trae | Qué cambia para el restaurante en operación |
|---|---|---|
| 1 | Emparejar el navegador (`/aparato`), IndexedDB, service worker, manifiesto, copia al día en segundo plano, bloques automáticos e indicador en la cabecera. Sin internet muestra una página de aviso. | Nada: sin aparato emparejado no se carga nada de esto. |
| 2 | `PosActionsProvider`: los componentes de pedido y cobro reciben sus acciones por contexto. En línea apuntan a las mismas acciones de hoy. | Ninguno visible. Es el único que toca pantallas en uso: se prueba entero en el navegador (pedido, combo, descuento, cobro dividido, factura). |
| 3 | Pantalla sin conexión: PIN, mesas, para llevar, pedido, vaciar, nombre, imprimir para cocina; cola y subida. Sin cobro todavía. | Nada fuera de aparatos emparejados. |
| 4 | Cobro sin conexión con factura de los bloques, reimpresión, regreso al sistema en línea. | Igual. |

## 7. Pruebas

- `scripts/pruebas-offline/local-ops-test.cjs`: el estado local da lo mismo que el servidor para la misma secuencia (pedido, combo, quitar, vaciar, cobro con descuento y propina, factura).
- Navegador (base de prueba):
  - emparejar, cortar la red (DevTools → Offline), atender dos mesas y un para llevar, cobrar con y sin factura, volver a conectar y ver que todo llega;
  - dar de baja el aparato y ver que el service worker se borra;
  - un navegador sin emparejar no registra service worker ni crea IndexedDB.

## 8. Pendiente de decidir

- **Consulta fiscal** (viene de la fase 1): bloques dentro de un mismo rango o un punto de emisión por caja. No bloquea los despliegues 1 a 3; sí el 4 en producción.
- **Impresora.** La impresión es la del navegador, que funciona sin internet. Si alguna caja imprime por otro medio, avisar.
- ~~Abonos en el snapshot~~: resuelto en el despliegue 4 (`openOrders[].payments`).
- **Sin números apartados.** Si la caja se queda sin números (o vence el rango) cobra igual y avisa; al subir el cobro el servidor emite la factura con el rango vigente. La caja no imprime factura en ese caso, solo el ticket.
