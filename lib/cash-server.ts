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

/**
 * Turno al que va un cobro. Con los turnos apagados: null (se cobra como siempre).
 * - Cobro en línea: la caja debe tener turno abierto; si no, no se cobra.
 * - Cobro que un aparato ya hizo sin conexión: va al turno abierto de su caja, si hay; nunca se rechaza.
 * Bloquea el turno (FOR SHARE) para que no se cierre mientras se registra el cobro.
 */
export async function shiftForCharge(tx: Tx, opts: { registerId?: number | null; deviceId?: number | null }) {
  const restaurant = await getRestaurant();
  if (!restaurant?.shiftsEnabled) return null;
  const rid = await currentRestaurantId();
  let registerId = opts.registerId ?? null;
  if (opts.deviceId) {
    const device = await tx.device.findUnique({ where: { id: opts.deviceId }, select: { registerId: true } });
    registerId = device?.registerId ?? null;
    if (!registerId) {
      const only = await tx.cashRegister.findMany({ where: { active: true }, select: { id: true }, take: 2 });
      registerId = only.length === 1 ? only[0].id : null;
    }
    if (!registerId) return null;
  }
  if (!registerId) throw new OpError("Elige en qué caja estás cobrando (botón de la caja en la pantalla principal).");
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "CashShift"
    WHERE "registerId" = ${registerId} AND "restaurantId" = ${rid} AND status = 'OPEN'
    FOR SHARE`;
  if (rows[0]) return rows[0].id;
  if (opts.deviceId) return null;
  throw new OpError("Esta caja no tiene turno abierto. Abre el turno en la pantalla principal antes de cobrar.");
}
