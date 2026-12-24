# API de sincronización (aparatos sin conexión)

Contrato entre el servidor y los aparatos (PWA en la fase 2, servidor local en la fase 3). Plan general: [plan-offline-fase1.md](plan-offline-fase1.md).

Todo funciona solo si el restaurante tiene `offlineMode` encendido. Si no, las rutas responden **403**. El restaurante sale del subdominio, como en el resto del sistema.

## Emparejar

1. En el panel se registra el aparato y se muestra un código de un solo uso, válido 10 minutos (`startPairing` en `lib/sync/device.ts`).
2. El aparato genera su UUID y canjea el código:

```
POST /api/sync/pair
{ "code": "ABCD-2345", "uid": "<UUID del aparato>" }
→ 200 { "token": "rdv_…", "device": { "id", "name", "kind", "canInvoice" } }
```

El token se muestra **una sola vez**; el servidor guarda solo su hash. Todas las demás rutas llevan `Authorization: Bearer <token>`. Respuestas de error:
- **401**: token falso, de otro restaurante o de un aparato dado de baja.
- **429**: demasiados intentos de emparejar.

## Datos para trabajar solo

```
GET /api/sync/snapshot?version=<versión que ya tiene el aparato>
```

Devuelve `serverTime`, `version`, `device`, `catalog`, `outOfStock` (ids de productos agotados), `openOrders` (cuentas abiertas con líneas y cocina) e `invoiceBlocks` (los bloques activos del aparato).

- `catalog` es `null` si el aparato ya tiene esa versión.
- Si no, trae:
  - `business`: datos del ticket;
  - `rules`: `pinKey`, límite de descuento, % de tercera edad y propina;
  - `fiscal`;
  - `categories`, `products` (con combos), `areas` y `tables`;
  - `users`: `id`, `name`, `role` y `pinHash`. **Nunca trae el PIN.**

Para validar un PIN sin conexión: `sha256(pinKey + ":" + pin)` en hex, comparado con `pinHash`.

## Bloques de facturas

```
POST /api/sync/invoice-block
{ "size": 50 }
→ 200 { "block": { "id", "fromNumber", "toNumber", "lastUsed", "prefix", "cai", "rangeFrom", "rangeTo", "deadline" } }
```

- Solo para aparatos con `canInvoice`. Máximo 2 bloques activos (si no, **409**).
- El número impreso es `prefix-` más el correlativo con 8 dígitos (ej. `000-001-01-00001004`).
- No se emite después de `deadline`.

## Subir operaciones

```
POST /api/sync/push
{ "ops": [ { "opId": "<UUID>", "type": "…", "clientAt": "<ISO>", "payload": { … } } ] }
→ 200 { "results": [ { "opId", "status", "result"?, "error"? } ], "retryFrom"?: n }
```

- **Orden.** Se aplican en el orden enviado, hasta 200 por envío.
- **Sin duplicados.** Cada `opId` se aplica una sola vez: reenviar el lote devuelve los mismos resultados.
- **Estados:**
  - `APPLIED`: aplicada.
  - `CONFLICT`: aplicada o registrada, pero queda para que el encargado la revise.
  - `REJECTED`: no se aplicó. Queda guardada con su contenido.
- **`retryFrom`.** Si viene, el servidor se detuvo por un error pasajero: hay que reenviar desde esa operación.
- **Hora.** `clientAt` es la hora real de la operación (la del pago, la venta y la factura). Si está más de 5 minutos en el futuro, se usa la hora de llegada.
- **Mesero.** `waiterId` (opcional en cualquier operación) es el mesero con sesión en el aparato.

| type | payload |
|---|---|
| `order.open` | `orderUid`, y `tableId` o `takeout: true`; opcionales `name`, `phone`. Si la mesa ya tenía cuenta abierta en el servidor, se juntan (`result.merged`) y el `orderUid` del aparato apunta a esa cuenta. |
| `order.addItem` | `orderUid`, `productId`, `price` (el que tenía el aparato), `quantity`, `selection` (combos: `{ slotId: optionId }`). Si el precio difiere del menú, se respeta el del aparato y queda `CONFLICT`. |
| `order.removeItem` | `orderUid`, `productId`, `variant`, `price`, `quantity`; opcionales `authorizedById`, `authorizedByName` (ver abajo) |
| `order.setName` | `orderUid`, `name`, `phone` |
| `order.clear` | `orderUid`; opcionales `authorizedById`, `authorizedByName` |
| `order.cancelTakeout` | `orderUid`; opcionales `authorizedById`, `authorizedByName` |
| `kitchen.orderReady` / `kitchen.orderServed` | `orderUid` |
| `payment.charge` | Ver abajo. |
| `shift.open` | Turnos de caja: `shiftUid` (UUID que pone el aparato), `openingCash`, `userId`, `userName`. Abre el turno de la caja del aparato a la hora del aparato. Si la caja ya tenía turno abierto, todo se junta con ese turno (`CONFLICT`, `result.merged`). |
| `shift.movement` | `shiftId` o `shiftUid`, `type` (WITHDRAWAL, EXPENSE, DEPOSIT, TIP_PAYOUT), `amount`, `reason`, `category` (gastos), `userId`, `userName`, `authorizedById`, `authorizedByName`. Si el turno ya estaba cerrado, o una salida pasa del límite sin encargado, se anota igual y queda `CONFLICT`. |
| `shift.close` | `shiftId` o `shiftUid`, `countedCash` (total), `note`, `userId`, `userName`. El servidor calcula el esperado y la diferencia. Si el turno ya estaba cerrado, no se aplica (`CONFLICT`). |

Si el restaurante pide autorización para quitar productos (`rules.removalPin` del catálogo), `order.removeItem`, `order.clear` y `order.cancelTakeout` llevan al encargado que puso su PIN. Sin él (y si `waiterId` no es encargado) se aplican igual, quedan en el reporte de borrados como "sin autorización" y la operación queda `CONFLICT`.

`payment.charge` lleva:
- `orderUid`, `paymentUid` (UUID del pago) y `method`;
- `lines`: `[{ productId, variant, price, quantity, parts? }]`;
- opcionales:
  - `extra`, `customer`, `tip`, igual que en línea;
  - `discount`: en un descuento por producto, `itemId` es la posición de la línea en `lines`;
  - `authorizedBy`: nombre del encargado que puso su PIN en el aparato;
  - `invoice`: `{ blockId, sequence }`;
  - `expectedAmount`;
  - `shiftId` o `shiftUid`: el turno de caja del aparato al cobrar (`shiftUid` si lo abrió sin conexión).

Si la cuenta ya estaba cobrada en el servidor o ya no tiene esas líneas, el pago y la factura **se guardan igual** (el cliente ya pagó y la factura se imprimió), pero no se toca la cuenta, y queda `CONFLICT`.

## Pruebas

`scripts/pruebas-offline/`:
- `ops-test.cjs`: pedido y cobro en línea.
- `sync-test.cjs`: todo lo de este documento.
- `caja-offline-test.cjs`: turnos de caja sin conexión (`shift.*`).

Corren contra una base de **prueba**:

```
TEST_DATABASE_URL=postgresql://… node scripts/pruebas-offline/sync-test.cjs
```

La base necesita las migraciones y `datos-ejemplo.sql`.
