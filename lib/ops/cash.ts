// Turnos de caja: abrir, anotar movimientos y cerrar. Lo usan los botones del punto de venta
// (app/cash-actions.ts) y las operaciones que sube un aparato que trabajó sin conexión (lib/sync/apply.ts).
// Quién puede hacerlo (PIN, cajero, encargado) se valida antes de llamar aquí.
import { OpError, type Tx } from "@/lib/ops/db";
import { isManualMovement } from "@/lib/cash";
import { EXPENSE_CATEGORY_LABEL } from "@/lib/expenses";
import { shiftSummary } from "@/lib/shift-summary";
import { currentRestaurantId } from "@/lib/tenant";

type Person = { id: number | null; name: string };

const money = (v: number) => Math.round(Number(v) * 100) / 100;
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Abre el turno de una caja. Falla con P2002 si la caja ya tiene uno abierto (índice único parcial). */
export async function openShiftTx(tx: Tx, input: { registerId: number; openingCash: number; by: Person; at?: Date }) {
  const openingCash = money(input.openingCash);
  if (!(openingCash >= 0 && openingCash <= 10_000_000)) throw new OpError("Escribe el fondo inicial (0 o más)");
  return tx.cashShift.create({
    data: {
      registerId: input.registerId,
      openingCash,
      openedById: input.by.id,
      openedByName: input.by.name,
      ...(input.at ? { openedAt: input.at } : {}),
    },
  });
}

export interface MovementData {
  type: string;
  amount: number;
  reason: string;
  /** Solo gastos: categoría de Gastos (OTHER si no se elige). */
  category?: string | null;
}

/** Revisa y normaliza un movimiento (tipo, monto y motivo). */
export function cleanMovement(input: MovementData) {
  if (!isManualMovement(input.type)) throw new OpError("Elige el tipo de movimiento");
  const amount = money(input.amount);
  if (!(amount > 0 && amount <= 10_000_000)) throw new OpError("Escribe el monto");
  const reason = clean(input.reason, 200);
  if (reason.length < 3) throw new OpError("Escribe el motivo");
  const category = input.type === "EXPENSE" ? (EXPENSE_CATEGORY_LABEL[input.category ?? ""] ? input.category! : "OTHER") : null;
  return { type: input.type, amount, reason, category };
}

/**
 * Anota un movimiento en un turno (ya bloqueado por quien llama). Un gasto también queda en Gastos,
 * pagado con efectivo de la caja.
 */
export async function addMovementTx(
  tx: Tx,
  input: MovementData & { shiftId: number; by: Person; authorizedBy: Person | null; at?: Date }
) {
  const m = cleanMovement(input);
  const at = input.at ?? new Date();
  let expenseId: number | null = null;
  if (m.category) {
    const expense = await tx.expense.create({
      data: {
        date: at,
        category: m.category,
        description: m.reason,
        hasInvoice: false,
        exempt: m.amount,
        total: m.amount,
        method: "REGISTER",
        paid: true,
        paidAt: at,
        shiftId: input.shiftId,
        createdBy: input.by.name,
      },
    });
    expenseId = expense.id;
  }
  return tx.cashMovement.create({
    data: {
      shiftId: input.shiftId,
      type: m.type,
      amount: m.amount,
      reason: m.reason,
      userId: input.by.id,
      userName: input.by.name,
      authorizedById: input.authorizedBy?.id ?? null,
      authorizedByName: input.authorizedBy?.name ?? null,
      expenseId,
      ...(input.at ? { createdAt: input.at } : {}),
    },
  });
}

/** Bloquea un turno (FOR UPDATE) para cerrarlo: espera a los cobros y movimientos en curso. */
export async function lockShiftForClose(tx: Tx, where: { shiftId: number } | { registerId: number }) {
  const rid = await currentRestaurantId();
  const rows =
    "shiftId" in where
      ? await tx.$queryRaw<{ id: number; status: string; registerId: number }[]>`
          SELECT id, status, "registerId" FROM "CashShift" WHERE id = ${where.shiftId} AND "restaurantId" = ${rid} FOR UPDATE`
      : await tx.$queryRaw<{ id: number; status: string; registerId: number }[]>`
          SELECT id, status, "registerId" FROM "CashShift" WHERE "registerId" = ${where.registerId} AND "restaurantId" = ${rid} AND status = 'OPEN' FOR UPDATE`;
  return rows[0] ?? null;
}

/**
 * Cierra un turno abierto (ya bloqueado con lockShiftForClose) con el efectivo contado por total.
 * Guarda el esperado y la diferencia (negativa = faltante, positiva = sobrante).
 * `at` es cuándo se cerró (un aparato sin conexión lo sube después); closeRecordedAt, cuándo llegó.
 */
export async function closeShiftTx(
  tx: Tx,
  input: { shiftId: number; countedCash: number; note: string; by: Person; at?: Date; requireNote?: boolean }
) {
  const counted = money(input.countedCash);
  if (!(counted >= 0 && counted <= 100_000_000)) throw new OpError("Escribe el efectivo contado (0 o más)");
  const note = clean(input.note, 300);
  const summary = await shiftSummary(input.shiftId, tx);
  const expected = summary!.expectedCash;
  const difference = money(counted - expected);
  if (difference !== 0 && input.requireNote && note.length < 3) throw new OpError("NOTE_REQUIRED");
  const now = new Date();
  await tx.cashShift.update({
    where: { id: input.shiftId },
    data: {
      status: "CLOSED",
      closedById: input.by.id,
      closedByName: input.by.name,
      closedAt: input.at ?? now,
      closeRecordedAt: now,
      expectedCash: expected,
      countedCash: counted,
      difference,
      closeNote: note,
    },
  });
  // Los gastos de la caja de este turno ya entraron en un cierre (el panel no deja cambiarles el monto)
  await tx.expense.updateMany({ where: { shiftId: input.shiftId }, data: { registerClosed: true } });
  // Cuentas cobradas por completo en este turno: pasan a cerradas (como en el cierre de antes)
  await tx.order.updateMany({
    where: { status: "PAID", payments: { some: { shiftId: input.shiftId }, every: { shiftId: input.shiftId } } },
    data: { status: "CLOSED" },
  });
  return { expected, counted, difference };
}
