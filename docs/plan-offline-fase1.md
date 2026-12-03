# Modo sin conexión: Fase 1, base de sincronización

**Objetivo de la fase.** Dejar listo en el servidor todo lo que necesitan la PWA sin conexión (fase 2) y el servidor local (fase 3), **sin cambiar nada de lo que ve o hace hoy el restaurante que ya opera**.

Al terminar esta fase:

- Existe un interruptor **"Modo sin conexión"** por restaurante, apagado para todos.
- Existen las tablas y columnas nuevas, todas agregadas sin tocar las actuales.
- Las pantallas de pedido y cobro usan una sola lógica compartida, que también sabrá aplicar operaciones hechas sin internet.
- Hay endpoints de sincronización y bloques de facturas, probados en un restaurante de prueba.

Nada de esto se nota en el restaurante real mientras el interruptor esté apagado.

---

## 0. Lo que encontré en el código y que condiciona el plan

| Hallazgo | Dónde | Por qué importa |
|---|---|---|
| Los IDs son números autoincrementales del servidor | `prisma/schema.prisma` | Un aparato sin conexión no puede saber el siguiente ID. Necesita su propio identificador (UUID). |
| El cobro hace ~8 escrituras **sin transacción** (pago, descuento, inventario, ventas, factura, mesa) | `app/actions.ts` → `chargePayment` | Si algo falla a la mitad queda a medias. Para sincronizar con seguridad, cada operación debe aplicarse completa o no aplicarse. |
| El correlativo de factura sale del servidor con `SELECT … FOR UPDATE` | `lib/invoicing.ts` → `issueInvoice` | Sin conexión no se puede pedir el número. Hay que apartar bloques por adelantado. |
| El mesero entra por cookie firmada y PIN | `lib/waiter-session.ts`, `loginWaiter` | Un aparato sin conexión necesita otra forma de autenticarse (token del aparato) y de validar PIN localmente. |
| **Los PIN se guardan en texto plano** | `User.pin` | Antes de copiar los PIN a las tablets hay que guardarlos cifrados (hash), o cualquiera con una tablet podría verlos. |
| Varios modelos no tienen `updatedAt` (Product, Category, Area, User, combos…) | esquema | Para "dame lo que cambió desde X" hace falta saber cuándo cambió cada cosa. |
| Coolify aplica las migraciones solo al arrancar (`migrate deploy` en el `Dockerfile`) | `Dockerfile` | La migración corre sola al desplegar, así que tiene que ser rápida y solo agregar. |
| Aislamiento por restaurante con extensión de Prisma + triggers `tenant_guard` | `lib/tenant-scope.ts`, migración `multi_restaurante` | Toda tabla nueva lleva `restaurantId` y su trigger. El SQL directo filtra el restaurante a mano. |

---

## 1. Migración de la base (solo agrega)

Una migración escrita a mano: `prisma/migrations/2026120X000000_offline_base/migration.sql`.

### 1.1 Interruptor por restaurante
```sql
ALTER TABLE "Restaurant" ADD COLUMN "offlineMode" BOOLEAN NOT NULL DEFAULT false;
```
Se enciende **desde el panel de la plataforma**, no desde el restaurante, para que nadie lo active por accidente.

### 1.2 Identificador universal (UUID) en lo que se crea sin conexión
A `Order`, `OrderItem`, `OrderItemPart`, `KitchenItem`, `Payment`, `PaymentDiscount` e `Invoice`:
```sql
ALTER TABLE "Order" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX "Order_restaurantId_uid_key" ON "Order"("restaurantId", "uid");
-- igual para las demás
```
- El `id` numérico **se queda** y todas las relaciones siguen usándolo.
- Las filas existentes reciben su UUID automáticamente.
- El aparato crea el UUID y el servidor lo usa para no duplicar.
- Nota: el valor por defecto con `gen_random_uuid()` reescribe la tabla al agregarlo. Con el tamaño actual son segundos, pero igual se despliega fuera de horario.

### 1.3 Fecha real de la operación
A `Order`, `Payment` e `Invoice`: `deviceId INT NULL` (qué aparato lo hizo) y `syncedAt TIMESTAMP NULL` (cuándo llegó al servidor).
- Lo hecho sin conexión guarda en `createdAt` **la hora real del aparato**, para que reportes, cierre de caja y libro de ventas lo pongan en su día.
- `syncedAt` deja rastro de que llegó tarde.

### 1.4 `updatedAt` donde falta
`Product`, `Category`, `Area`, `User`, `ComboSlot`, `ComboOption`, `FiscalSettings` (ya lo tiene), `InvoiceRange`:
```sql
ALTER TABLE "Product" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
```
Sirve para que los aparatos bajen solo lo que cambió del menú.

### 1.5 Tablas nuevas

**`Device`**: cada caja, tablet o servidor local autorizado.
| Campo | Uso |
|---|---|
| `uid` | UUID que genera el aparato |
| `name` | "Caja 1", "Tablet terraza" |
| `kind` | `CAJA`, `MESERO`, `COCINA`, `SERVIDOR_LOCAL` |
| `tokenHash` | Hash del token con que se autentica (el token solo lo tiene el aparato) |
| `lastSeenAt`, `revokedAt` | Última conexión; desactivar un aparato perdido o robado |

**`SyncOperation`**: bitácora de cada operación recibida. Sirve de garantía de que nada se aplica dos veces.
| Campo | Uso |
|---|---|
| `opId` (UUID, único por restaurante) | Si llega dos veces, la segunda devuelve el mismo resultado sin aplicar nada |
| `deviceId`, `type`, `payload` (JSON) | Qué se hizo y desde dónde |
| `clientAt` | Hora del aparato |
| `status` | `APPLIED`, `CONFLICT` o `REJECTED` |
| `result` (JSON), `reviewedBy`, `reviewedAt` | Qué pasó; quién revisó un conflicto |

**`InvoiceBlock`**: números de factura apartados para un aparato.
| Campo | Uso |
|---|---|
| `rangeId`, `deviceId` | De qué rango CAI y para qué aparato |
| `fromNumber`, `toNumber` | Ej. 1201–1250 |
| `lastUsed` | Último número que el aparato reportó usado |
| `status` | `ACTIVE`, `EXHAUSTED` o `CLOSED` |

Y en `Invoice`: `blockId INT NULL` y `offline BOOLEAN NOT NULL DEFAULT false`.

### 1.6 Barreras por restaurante
- Las tablas nuevas llevan `restaurantId` con el mismo `dbgenerated` que el resto.
- Triggers `tenant_guard` nuevos: `SyncOperation(deviceId → Device)` e `InvoiceBlock(rangeId → InvoiceRange, deviceId → Device)`.
- Se **reemplaza** el trigger de `Invoice` para incluir `blockId → InvoiceBlock`, y los de `Order`/`Payment` para incluir `deviceId → Device`.

### 1.7 PIN cifrado
- Columna nueva `User.pinHash` (HMAC-SHA256 del PIN con una llave del restaurante). Se llena para todos en la misma migración, con un script de datos.
- `loginWaiter` busca primero por `pinHash` y, mientras tanto, también acepta `pin`.
- La columna `pin` en texto plano **se borra en una fase posterior**, cuando todo use `pinHash`.

---

## 2. Una sola lógica para pedido y cobro (`lib/ops/`)

Hoy la lógica vive dentro de las server actions. Se mueve a funciones que reciben **datos explícitos** (quién, qué aparato, a qué hora) en vez de leer cookies:

```
lib/ops/
  types.ts        // tipos de operación: order.addItem, order.removeItem, order.setName,
                  //  order.createTakeout, payment.charge, kitchen.markReady…
  order.ts        // agregar, quitar y limpiar líneas, nombre de la cuenta, para llevar
  charge.ts       // el cobro (lo que hoy es chargePayment), TODO en una transacción
  kitchen.ts      // listo / servido
  apply.ts        // applyOperation(op): valida, aplica en transacción y registra en SyncOperation
```

- Las **server actions actuales siguen existiendo con la misma firma**. Por dentro llaman a `lib/ops`, así que las pantallas no cambian.
- `chargePayment` pasa a una sola transacción `prisma.$transaction`: pago, descuento, inventario, líneas de venta, factura y estado de la mesa. Esto también corrige el riesgo actual de cobros a medias.
- `consumeForSale` e `issueInvoice` aceptan un `tx` para correr dentro de esa transacción.

**Este es el paso más delicado**, porque toca el cobro del restaurante en vivo. Va en su propio despliegue, con las pruebas de la sección 6, antes de cualquier otra cosa.

---

## 3. Bloques de facturas

### Cómo funciona
1. Un aparato con modo sin conexión pide un bloque (por ejemplo, 50 números).
2. El servidor, con el mismo `FOR UPDATE` de hoy, toma `nextNumber`, lo adelanta 50 y guarda el `InvoiceBlock`. El rango del servidor sigue con el 51, así que **nunca hay dos facturas con el mismo número**.
3. Sin conexión, el aparato emite con sus números en orden. Al sincronizar manda la factura completa (número, líneas y totales); el servidor la guarda tal cual, marcada `offline = true`.
4. Cuando le quedan pocos números, el aparato pide otro bloque en cuanto tiene conexión.
5. Si un aparato se da de baja con números sin usar, esos números se registran como **no utilizados** en el bloque (no se reasignan), para poder justificarlos ante el SAR.

### Con el interruptor apagado
`issueInvoice` sigue exactamente igual que hoy. Los bloques solo existen para aparatos registrados de restaurantes con el modo encendido.

### ⚠️ Antes de encenderlo: consulta fiscal
Con bloques dentro de un mismo rango, los números pueden quedar **fuera de orden de fecha** (la caja emite el 1201 a las 3 pm sin internet y el servidor ya emitió el 1251 a las 2 pm). Hay que confirmar con un contador si el SAR lo acepta.

- **Si no lo acepta**, la alternativa limpia es que cada caja sea su propio **punto de emisión** con su propio CAI (el `prefix` ya lo distingue: `000-002-01`).
- El diseño de bloques soporta las dos formas: en la segunda, el bloque es simplemente el rango completo asignado a esa caja.

---

## 4. Endpoints de sincronización

Todos bajo `app/api/sync/`. Se autentican con el token del aparato (`Authorization: Bearer …`, comparado contra `Device.tokenHash`) y el restaurante sale del subdominio, como hoy. Si el restaurante tiene el modo apagado, responden **403**.

| Endpoint | Qué hace |
|---|---|
| `POST /api/sync/pair` | Registra un aparato con un **código de emparejamiento** de un solo uso que se genera en el panel (válido 10 min). Devuelve el token, que solo se ve esa vez. |
| `GET /api/sync/snapshot` | Todo lo que el aparato necesita para trabajar solo: menú, combos, recetas (para avisar de agotados), mesas y salas, meseros con `pinHash`, datos fiscales, ajustes de descuento y propina, y cuentas abiertas. |
| `GET /api/sync/changes?since=<cursor>` | Lo que cambió desde la última vez (usa los `updatedAt`). |
| `POST /api/sync/push` | Recibe un lote de operaciones en orden. Cada una se aplica con `applyOperation` en su propia transacción. Responde el estado de cada una (`APPLIED` / `CONFLICT` / `REJECTED`) y los IDs del servidor. |
| `POST /api/sync/invoice-block` | Pide un bloque nuevo de facturas. |

El servidor local (fase 3) usará **estos mismos endpoints**, solo que en nombre de todo el restaurante.

---

## 5. Reglas de conflicto

| Situación | Regla |
|---|---|
| Dos aparatos agregan platos a la misma cuenta | Se aplican los dos: las operaciones son "+1 / −1", no "la cuenta queda así", así que se suman sin pisarse. |
| Quitar un plato que otro aparato ya quitó o cobró | Se ignora (`REJECTED`) y se avisa al aparato. |
| Una cuenta cobrada sin conexión que el servidor ya tenía cobrada | **Se guarda igual**: la factura ya se imprimió y es un documento fiscal. Queda `CONFLICT` y aparece en el panel para que el encargado decida (anular con motivo, como se hace hoy). **Nunca se descarta una factura emitida.** |
| El precio cambió mientras el aparato estaba sin conexión | Se respeta el precio que cobró el aparato (es lo que pagó el cliente) y se marca para revisión si difiere. |
| Inventario | Se descuenta al sincronizar. Puede quedar negativo, como ya ocurre hoy, y el conteo físico lo corrige. |
| Descuento que pide PIN de encargado | El aparato valida contra el `pinHash` guardado y la operación lleva `authorizedBy`. El servidor revisa que ese encargado exista y que el límite de descuento se respete. |
| Aparato dado de baja | Sus operaciones posteriores a la baja se rechazan. Las anteriores se aceptan. |

---

## 6. Pantallas mínimas de esta fase

- **Plataforma → Restaurante**: interruptor "Modo sin conexión".
- **Panel → Ajustes → Aparatos** (solo visible con el modo encendido): lista de aparatos, botón "Emparejar aparato" (muestra el código), dar de baja y bloques de facturas de cada uno.
- **Panel → Ajustes → Sincronización**: operaciones con conflicto pendientes de revisar.

La PWA que usa todo esto es la **fase 2**.

---

## 7. Pruebas

En local, con la base de prueba (ver la nota sobre `migrate deploy` bloqueado en Windows: las migraciones se aplican con el script de node + pg) y en un restaurante de prueba (`prueba.tudominio.com`) en producción.

1. **Sin regresiones (lo primero).** Con el modo apagado, recorrer todos los flujos actuales: pedido de mesa, para llevar, combos, cuenta dividida, cobro en efectivo, tarjeta, transferencia y mixto, descuentos con y sin PIN, propina, factura, anulación y reemisión, cierre de caja y reportes. Comparar los totales con los de antes del cambio.
2. **Atomicidad del cobro.** Forzar un error a mitad del cobro y comprobar que no queda nada a medias.
3. **Idempotencia.** Mandar el mismo lote de `push` dos veces y verificar que no se duplica nada.
4. **Facturas.** Cobros en línea y reservas de bloque a la vez, en paralelo: ningún número repetido, ningún hueco sin justificar, libro de ventas cuadrado.
5. **Conflictos.** Simular dos aparatos cobrando la misma cuenta y verificar que aparece en revisión.
6. **Aislamiento.** El token de un aparato del restaurante A no puede leer ni escribir en el B, ni usando el subdominio de B.

Un script `scripts/simular-aparato.mjs` hará de tablet: se empareja, baja el snapshot y manda operaciones, para repetir estas pruebas cuando haga falta.

---

## 8. Cómo se sube sin afectar al restaurante en operación

Cuatro despliegues separados, cada uno **fuera del horario de servicio** y con `pg_dump` antes:

| # | Qué sube | Riesgo para el restaurante actual |
|---|---|---|
| 1 | Migración (columnas, tablas, triggers) + `pinHash` | Bajo: solo agrega. El código que corre no usa nada nuevo. |
| 2 | `lib/ops` + cobro en una transacción | **Medio**: es el cobro de verdad. Prueba completa (sección 7.1) antes y vigilancia el primer día. |
| 3 | Bloques de facturas + endpoints de sincronización | Bajo: con el modo apagado responden 403 y `issueInvoice` no cambia. |
| 4 | Pantallas de plataforma y panel | Bajo: ocultas mientras el modo esté apagado. |

**Para revertir:** como la migración solo agrega, se puede volver a la versión anterior del código sin tocar la base.

---

## 9. Pendiente de decidir antes de empezar

1. **Facturas fuera de orden de fecha**: preguntar al contador (sección 3). Define si se usan bloques o un punto de emisión por caja.
2. **Tamaño del bloque**: propongo 50 por caja; depende de cuántas facturas emite el restaurante en un apagón largo.
3. **Quién enciende el modo**: propongo que solo la plataforma (ustedes), al menos al principio.
