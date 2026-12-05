# Plan: turnos de caja (apertura, movimientos y cierre)

Cubre las mejoras 3, 4 y 5 que pidió el cliente. Como Ristemo es un SaaS, todo se
configura por restaurante, y los restaurantes que ya lo usan **no cambian** hasta
que enciendan los turnos.

## Idea general

- Un restaurante tiene una o varias **cajas** (Caja 1, Barra…). Si tiene una sola,
  se crea sola y nadie la ve.
- En cada caja hay un **turno**. Se abre con un fondo inicial, durante el turno se
  registran cobros y movimientos, y se cierra contando el efectivo **por total**.
- Cada cobro queda ligado al turno de la caja donde se hizo. Así el efectivo
  esperado se calcula exacto, aunque haya dos cajas abiertas a la vez.

## Ajustes por restaurante (Ajustes → Caja)

| Ajuste | Opciones | Por defecto |
|---|---|---|
| Turnos de caja | Apagado (cierre actual) / Encendido | Apagado en los que ya existen, encendido en los nuevos |
| Cajas | Lista de cajas con nombre | Una: "Caja principal" |
| Retiro sin autorización hasta | Monto en L (0 = siempre pide autorización) | L 0 |
| Cierre ciego | El cajero cuenta sin ver el esperado | Encendido |
| Quién maneja caja | Administradores + usuarios marcados como "cajero" | Solo administradores |

Con los turnos encendidos **no se puede cobrar sin un turno abierto** en esa caja: sin
eso el efectivo no cuadra. La pantalla de cobro pide abrir el turno en un paso.

## Datos nuevos

- **CashRegister**: id, restaurantId, name, active.
- **CashShift**: registerId, openedById, openedAt, openingCash, closedById,
  closedAt, expectedCash, countedCash, difference, closeNote, status (OPEN/CLOSED).
  Un solo turno abierto por caja (índice único parcial).
- **CashMovement**: shiftId, type (WITHDRAWAL retiro, EXPENSE gasto, DEPOSIT entrada
  de cambio, TIP_PAYOUT propinas entregadas), amount, reason, userId (quién lo hizo),
  authorizedById (quién autorizó, validado con PIN), expenseId opcional, createdAt.
  Los movimientos no se borran: se anulan con motivo.
- **Payment.shiftId** y **Expense.shiftId** (opcionales).
- **User.canHandleCash** (marca de cajero).
- **Restaurant**: cashShifts, withdrawalLimit, blindClose.

Todas las tablas nuevas siguen las reglas del multi-tenant (restaurantId con su
default, RLS, índice por restaurantId). Las migraciones se escriben a mano.

## Movimientos

- Retiro, gasto o entrada: monto, motivo, quién lo hace. Si supera el límite, pide el
  **PIN de un administrador**. Se guarda quién autorizó, no un nombre escrito.
- Un gasto hecho desde la caja crea también el gasto en Gastos (método "Efectivo de
  la caja"), para que entre en Ganancias y en el reporte mensual sin capturarlo dos
  veces.
- Historial de movimientos con filtros por fecha, caja, tipo y usuario.

## Cierre

1. El cajero escribe el **total** de efectivo contado (con cierre ciego no ve el
   esperado antes).
2. Esperado = fondo inicial + ventas en efectivo + propinas en efectivo + entradas
   − retiros − gastos − propinas entregadas.
3. Diferencia = contado − esperado: **faltante** si es negativa, **sobrante** si es
   positiva. Si no es cero pide una nota.
4. Reporte del turno (pantalla, ticket de 80 mm y Excel): caja, quién abrió y
   cerró con fecha y hora, fondo inicial, ventas por método de pago (efectivo,
   tarjeta, transferencia, mixto), descuentos, propinas, cada movimiento, esperado,
   contado y diferencia.
5. Si quedan cuentas abiertas, avisa (no bloquea, porque pueden pasar al siguiente
   turno).

Historial de turnos en Reportes → Turnos, con faltantes y sobrantes por cajero.

## Sin conexión

- El aparato guarda el turno abierto de su caja. Los cobros que hace sin internet
  guardan ese shiftId en la cola. Al sincronizar, el servidor valida que el turno
  sea de la misma caja y que el cobro corresponda al horario del turno. No usa como
  reemplazo el turno abierto en ese momento.
- Si el turno ya cerró, el cobro se ve aparte en su reporte, sin modificar el
  arqueo. Si no se puede validar el turno original (o una cola anterior no lo
  tiene), el cobro se registra sin turno y se marca para revisión en Sin conexión.
- Antes de salir de línea, sincronizar con el turno abierto. Antes de cerrar,
  comprobar que los aparatos de la caja hayan subido sus cobros pendientes.
- Abrir, anotar movimientos y cerrar también funcionan sin conexión
  (operaciones shift.open, shift.movement y shift.close; ver docs/api-sync.md):
  - Un turno abierto sin conexión se nombra con un uid; los cobros y movimientos
    hechos en él lo llevan, y el servidor lo cambia por el id al subir. Si la caja
    ya tenía turno abierto en el servidor, todo se junta con ese turno y queda
    para revisión.
  - Sin conexión el cierre es siempre ciego: el aparato no ve lo que se cobró en
    otros aparatos. El servidor calcula el esperado al recibirlo. closedAt es la
    hora del aparato y closeRecordedAt cuándo llegó; los cobros que lleguen
    después de closeRecordedAt quedan aparte, sin cambiar el arqueo.
  - Sin conexión no se cobra si la caja del aparato no tiene turno abierto
    (como en línea).
  - Anular un movimiento y cambiar de caja necesitan conexión.

## Orden de trabajo

1. Migración y modelos; ajustes de Caja; cajas y marca de cajero.
2. Abrir turno; cobro ligado al turno; bloqueo de cobro sin turno.
3. Movimientos con autorización por PIN; gastos desde la caja.
4. Cierre por total y reporte del turno (pantalla e impreso).
5. Historial de turnos y movimientos.
6. Cobros sin conexión ligados al turno.
7. Excel del reporte de turno (junto con la mejora 1).

Los restaurantes que ya existen siguen con el cierre actual hasta que encienden
"Turnos de caja". Nada cambia para el restaurante en vivo hasta entonces.
