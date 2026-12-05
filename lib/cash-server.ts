// Turnos de caja en el servidor: en qué caja cobra este navegador y cuál es su turno abierto.
import { cookies } from "next/headers";
import prisma from "@/lib/prisma";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";
import { OpError, type Tx } from "@/lib/ops/db";
import { shiftSummary } from "@/lib/shift-summary";

/** Cookie con la caja elegida en este navegador (solo hace falta si hay más de una caja). */
export const REGISTER_COOKIE = "ristemo_register";

export interface CashState {
  enabled: boolean;
  registers: { id: number; name: string }[];
  register: { id: number; name: string } | null;
  shift: { id: number; openedByName: string; openedAt: string; openingCash: number } | null;
  /** Salidas hasta este monto no piden PIN de encargado. */
  withdrawalLimit: number;
  /** Movimientos del turno abierto, del más reciente al más antiguo. */
  movements: CashMovementRow[];
  /** Cierre ciego: no se muestra el esperado antes de contar. */
  blindClose: boolean;
  /** Efectivo esperado del turno abierto (null con cierre ciego). */
  expectedCash: number | null;
  /** Cuentas abiertas con productos (se avisa al cerrar). */
  openAccounts: number;
  /** Aparato sin conexión: el cierre se sube después y el reporte se imprime al volver el internet. */
  offline?: boolean;
}

export interface CashMovementRow {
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

/** Caja de este navegador: la única activa, o la que se eligió (si sigue activa). Null con los turnos apagados. */
export async function currentRegister(registers?: { id: number; name: string }[]) {
  if (!registers && !(await getRestaurant())?.shiftsEnabled) return null;
  const list = registers ?? (await activeRegisters());
  if (list.length === 1) return list[0];
  const chosen = Number((await cookies()).get(REGISTER_COOKIE)?.value);
  return list.find((r) => r.id === chosen) ?? null;
}

function activeRegisters() {
  return prisma.cashRegister.findMany({
    where: { active: true },
    orderBy: [{ position: "asc" }, { id: "asc" }],
    select: { id: true, name: true },
  });
}

/** Lo que el punto de venta necesita saber de la caja. */
export async function cashState(): Promise<CashState> {
  const restaurant = await getRestaurant();
  if (!restaurant?.shiftsEnabled) return { enabled: false, registers: [], register: null, shift: null, withdrawalLimit: 0, movements: [], blindClose: true, expectedCash: null, openAccounts: 0 };
  const registers = await activeRegisters();
  const register = await currentRegister(registers);
  const shift = register
    ? await prisma.cashShift.findFirst({
        where: { registerId: register.id, status: "OPEN" },
        select: { id: true, openedByName: true, openedAt: true, openingCash: true },
      })
    : null;
  const movements = shift
    ? await prisma.cashMovement.findMany({
        where: { shiftId: shift.id },
        orderBy: { createdAt: "desc" },
        select: { id: true, type: true, amount: true, reason: true, userName: true, authorizedByName: true, status: true, voidReason: true, createdAt: true },
      })
    : [];
  const expectedCash = shift && !restaurant.blindClose ? ((await shiftSummary(shift.id))?.expectedCash ?? null) : null;
  const openAccounts = shift ? await prisma.order.count({ where: { status: "OPEN", items: { some: {} } } }) : 0;
  return {
    enabled: true,
    registers,
    register,
    shift: shift ? { ...shift, openedAt: shift.openedAt.toISOString() } : null,
    withdrawalLimit: restaurant.withdrawalLimit,
    movements: movements.map((m) => ({ ...m, createdAt: m.createdAt.toISOString() })),
    blindClose: restaurant.blindClose,
    expectedCash,
    openAccounts,
  };
}

/** La caja del aparato, o la única activa si todavía no se le asignó una. */
export async function registerForDevice(db: Tx | typeof prisma, assigned: number | null) {
  if (assigned != null) return assigned;
  const active = await db.cashRegister.findMany({ where: { active: true }, select: { id: true }, take: 2 });
  return active.length === 1 ? active[0].id : null;
}

/** En línea usa el turno abierto. Un aparato solo puede usar el turno que guardó al cobrar. */
export async function shiftForCharge(tx: Tx, opts: {
  registerId?: number | null;
  device?: { deviceId: number; shiftId?: number | null; at: Date };
}): Promise<{ shiftId: number | null; needsReview: boolean }> {
  const restaurant = await getRestaurant();
  if (!restaurant?.shiftsEnabled) return { shiftId: null, needsReview: false };
  const rid = await currentRestaurantId();
  if (opts.device) {
    const { deviceId, shiftId, at } = opts.device;
    const unassigned = { shiftId: null, needsReview: true };
    if (shiftId == null || !Number.isSafeInteger(shiftId) || shiftId <= 0 || shiftId > 2147483647) return unassigned;

    const device = await tx.device.findUnique({ where: { id: deviceId }, select: { registerId: true } });
    if (!device) return unassigned;
    const registerId = await registerForDevice(tx, device.registerId);
    if (!registerId) return unassigned;

    // Incluso si se cerró, se conserva el turno original si el cobro ocurrió durante él.
    // El bloqueo mantiene el cierre y el registro del cobro en orden.
    const [shift] = await tx.$queryRaw<{ id: number; openedAt: Date; closedAt: Date | null; status: string }[]>`
      SELECT id, "openedAt", "closedAt", status FROM "CashShift"
      WHERE id = ${shiftId} AND "registerId" = ${registerId} AND "restaurantId" = ${rid}
      FOR SHARE`;
    const time = at.getTime();
    if (!shift || !Number.isFinite(time) || time < shift.openedAt.getTime()) return unassigned;
    if (shift.status === "OPEN" || (shift.status === "CLOSED" && shift.closedAt && time <= shift.closedAt.getTime())) {
      return { shiftId: shift.id, needsReview: false };
    }
    return unassigned;
  }

  const registerId = opts.registerId;
  if (!registerId) throw new OpError("Elige en qué caja estás cobrando (botón de la caja en la pantalla principal).");
  const [shift] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "CashShift"
    WHERE "registerId" = ${registerId} AND "restaurantId" = ${rid} AND status = 'OPEN'
    FOR SHARE`;
  if (shift) return { shiftId: shift.id, needsReview: false };
  throw new OpError("Esta caja no tiene turno abierto. Abre el turno en la pantalla principal antes de cobrar.");
}
