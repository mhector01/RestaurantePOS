// Movimientos de efectivo de un turno de caja (retiros, gastos, entradas, propinas entregadas).
// Un gasto pagado "con efectivo de la caja" siempre tiene su movimiento EXPENSE en el turno,
// así el cierre calcula el efectivo esperado solo con los movimientos.
import type { Expense } from "@prisma/client";
import { OpError, type Tx } from "@/lib/ops/db";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";

/** Bloquea el turno abierto para que no se cierre mientras se anota un movimiento. */
export async function lockOpenShift(tx: Tx, shiftId: number) {
  const rid = await currentRestaurantId();
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "CashShift" WHERE id = ${shiftId} AND "restaurantId" = ${rid} AND status = 'OPEN' FOR SHARE`;
  return rows.length > 0;
}

const isCashFromRegister = (e: Pick<Expense, "status" | "paid" | "method">) => e.status === "ACTIVE" && e.paid && e.method === "REGISTER";

/**
 * Después de crear, editar, pagar o anular un gasto desde el panel (con turnos encendidos):
 * - pagado con efectivo de la caja → queda en el turno abierto, con su movimiento del mismo monto;
 * - si deja de serlo (anulado, otra forma de pago) → su movimiento se anula, mientras el turno siga abierto.
 * Con varias cajas abiertas no se sabe de cuál salió: se pide anotarlo desde el punto de venta.
 */
export async function syncExpenseMovement(tx: Tx, expense: Expense, by: string) {
  if (!(await getRestaurant())?.shiftsEnabled) return;
  const movement = await tx.cashMovement.findFirst({ where: { expenseId: expense.id, status: "ACTIVE" } });

  if (!isCashFromRegister(expense)) {
    if (movement && (await lockOpenShift(tx, movement.shiftId))) {
      await tx.cashMovement.update({ where: { id: movement.id }, data: { status: "VOID", voidReason: "El gasto se anuló o cambió de forma de pago" } });
    }
    return;
  }

  let shiftId = expense.shiftId;
  if (!shiftId) {
    const open = await tx.cashShift.findMany({ where: { status: "OPEN" }, select: { id: true }, take: 2 });
    if (open.length === 0) throw new OpError("No hay turno de caja abierto: un gasto con efectivo de la caja se anota durante un turno.");
    if (open.length > 1) throw new OpError("Hay varias cajas abiertas: anota este gasto desde el punto de venta (botón de la caja → Gasto).");
    shiftId = open[0].id;
    await tx.expense.update({ where: { id: expense.id }, data: { shiftId } });
  }
  if (!(await lockOpenShift(tx, shiftId))) {
    // Turno ya cerrado: el monto quedó en su cierre (el panel no deja cambiarlo)
    if (movement && movement.amount !== expense.total) throw new OpError("Ese turno ya se cerró: no se puede cambiar el monto.");
    return;
  }
  if (movement) {
    if (movement.amount !== expense.total || movement.reason !== expense.description) {
      await tx.cashMovement.update({ where: { id: movement.id }, data: { amount: expense.total, reason: expense.description } });
    }
  } else {
    await tx.cashMovement.create({
      data: { shiftId, type: "EXPENSE", amount: expense.total, reason: expense.description, userName: by, authorizedByName: by, expenseId: expense.id },
    });
  }
}
