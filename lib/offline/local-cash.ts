// Turno de caja del aparato sin conexión: abrirlo, anotar movimientos y cerrarlo (docs/plan-turnos-caja.md).
// Mismas reglas que app/cash-actions.ts. Cada cambio deja una operación (shift.open, shift.movement,
// shift.close) para subir; el servidor la aplica con lib/ops/cash.ts (ver lib/sync/apply.ts).
// - Un turno abierto sin conexión no tiene id del servidor todavía: se nombra con su uid. Los cobros y
//   movimientos que se hacen en él mandan ese uid.
// - El cierre es siempre ciego: el aparato no sabe todo lo que se cobró en la caja (otros aparatos, en
//   línea). El servidor calcula el esperado y la diferencia al recibirlo.
// - Anular un movimiento necesita conexión.
import { canHandleCash, isManualMovement, movementSign } from "../cash";
import { EXPENSE_CATEGORY_LABEL } from "../expenses";
import type { SnapshotResponse } from "./device";
import { clone, makeOp, type LocalState, type OpCtx, type Outcome } from "./local-ops";

export interface LocalMovement {
  /** Id del servidor; negativo si se anotó sin conexión. */
  id: number;
  type: string;
  amount: number;
  reason: string;
  userName: string;
  authorizedByName: string | null;
  status: string;
  voidReason: string | null;
  createdAt: string;
}

export interface LocalShift {
  /** Id del servidor; null si se abrió sin conexión. */
  id: number | null;
  /** uid del turno abierto sin conexión (null si es el del servidor). */
  uid: string | null;
  openingCash: number;
  openedByName: string;
  openedAt: string;
  movements: LocalMovement[];
}

export interface LocalCash {
  register: { id: number; name: string } | null;
  shift: LocalShift | null;
  /** Último cierre hecho en el aparato (para avisar que el reporte sale al volver la conexión). */
  lastClose?: { at: string; counted: number; byName: string } | null;
}

export interface CashPerson {
  id: number;
  name: string;
  role: string;
  canHandleCash: boolean;
}

type SnapshotCash = SnapshotResponse["cash"];

/** Caja y turno según lo último que mandó el servidor. */
export function cashFromSnapshot(cash: SnapshotCash | undefined): LocalCash | null {
  if (!cash) return null;
  return {
    register: cash.register,
    shift: cash.shift
      ? {
          id: cash.shift.id,
          uid: null,
          openingCash: cash.shift.openingCash,
          openedByName: cash.shift.openedByName,
          openedAt: cash.shift.openedAt,
          movements: cash.shift.movements.map((m) => ({ ...m })),
        }
      : null,
    lastClose: null,
  };
}

/** Lo que llevan los cobros y movimientos para decir a qué turno van. */
export function shiftRef(state: LocalState) {
  const shift = state.cash?.shift;
  return { shiftId: shift?.id ?? null, shiftUid: shift?.uid ?? null };
}

const money = (v: number) => Math.round(Number(v) * 100) / 100;
const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const who = (p: CashPerson) => ({ userId: p.id, userName: p.name });

function ready(state: LocalState, ctx: OpCtx): { error: string } | { cash: LocalCash } {
  if (!ctx.catalog.rules.shiftsEnabled) return { error: "Los turnos de caja están apagados" };
  const cash = state.cash;
  if (!cash?.register) return { error: "Este aparato no tiene caja asignada. Asígnala en Ajustes → Caja cuando vuelva la conexión." };
  return { cash };
}

export function openShiftLocal(state: LocalState, ctx: OpCtx, input: { openingCash: number; by: CashPerson }): Outcome {
  const r = ready(state, ctx);
  if ("error" in r) return { error: r.error };
  if (r.cash.shift) return { error: "Esta caja ya tiene un turno abierto" };
  if (!canHandleCash(input.by)) return { error: `${input.by.name} no es cajero ni encargado` };
  const openingCash = money(input.openingCash);
  if (!(openingCash >= 0 && openingCash <= 10_000_000)) return { error: "Escribe el fondo inicial (0 o más)" };

  const s = clone(state);
  const uid = (ctx.uuid ?? (() => crypto.randomUUID()))();
  const at = (ctx.now ?? new Date()).toISOString();
  s.cash = { ...r.cash, shift: { id: null, uid, openingCash, openedByName: input.by.name, openedAt: at, movements: [] }, lastClose: null };
  return { state: s, ops: [makeOp(ctx, "shift.open", { shiftUid: uid, openingCash, ...who(input.by) })] };
}

export function addMovementLocal(
  state: LocalState,
  ctx: OpCtx,
  input: { type: string; amount: number; reason: string; category?: string; by: CashPerson; manager?: CashPerson | null }
): Outcome {
  const r = ready(state, ctx);
  if ("error" in r) return { error: r.error };
  const shift = r.cash.shift;
  if (!shift) return { error: "Esta caja no tiene turno abierto" };
  if (!canHandleCash(input.by)) return { error: "Solo un cajero o encargado puede anotar movimientos de caja" };
  if (!isManualMovement(input.type)) return { error: "Elige el tipo de movimiento" };
  const amount = money(input.amount);
  if (!(amount > 0 && amount <= 10_000_000)) return { error: "Escribe el monto" };
  const reason = clean(input.reason, 200);
  if (reason.length < 3) return { error: "Escribe el motivo" };
  const category = input.type === "EXPENSE" ? (EXPENSE_CATEGORY_LABEL[input.category ?? ""] ? input.category! : "OTHER") : null;

  // Salidas arriba del límite: un encargado (el mismo, o el dueño del PIN)
  let authorizedBy: CashPerson | null = null;
  if (movementSign(input.type) < 0 && amount > ctx.catalog.rules.withdrawalLimit) {
    if (input.by.role === "ADMIN") authorizedBy = input.by;
    else if (input.manager?.role === "ADMIN") authorizedBy = input.manager;
    else return { error: input.manager ? `${input.manager.name} no es encargado` : "Hace falta el PIN de un encargado" };
  }

  const s = clone(state);
  const at = (ctx.now ?? new Date()).toISOString();
  const nextId = Math.min(0, ...shift.movements.map((m) => m.id)) - 1;
  s.cash!.shift!.movements.push({
    id: nextId,
    type: input.type,
    amount,
    reason,
    userName: input.by.name,
    authorizedByName: authorizedBy?.name ?? null,
    status: "ACTIVE",
    voidReason: null,
    createdAt: at,
  });
  const op = makeOp(ctx, "shift.movement", {
    ...shiftRef(state),
    type: input.type,
    amount,
    reason,
    category,
    ...who(input.by),
    authorizedById: authorizedBy?.id ?? null,
    authorizedByName: authorizedBy?.name ?? null,
  });
  return { state: s, ops: [op] };
}

export function closeShiftLocal(state: LocalState, ctx: OpCtx, input: { countedCash: number; note?: string; by: CashPerson }): Outcome {
  const r = ready(state, ctx);
  if ("error" in r) return { error: r.error };
  if (!r.cash.shift) return { error: "Esta caja no tiene turno abierto" };
  if (!canHandleCash(input.by)) return { error: `${input.by.name} no es cajero ni encargado` };
  const counted = money(input.countedCash);
  if (!(counted >= 0 && counted <= 100_000_000)) return { error: "Escribe el efectivo contado (0 o más)" };

  const s = clone(state);
  const at = (ctx.now ?? new Date()).toISOString();
  s.cash = { ...r.cash, shift: null, lastClose: { at, counted, byName: input.by.name } };
  const op = makeOp(ctx, "shift.close", { ...shiftRef(state), countedCash: counted, note: clean(input.note, 300), ...who(input.by) });
  return { state: s, ops: [op] };
}
