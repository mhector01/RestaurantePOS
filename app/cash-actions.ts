"use server";

// Turnos de caja: ajustes del restaurante y cajas (docs/plan-turnos-caja.md).
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import prisma from "@/lib/prisma";
import { rootPrisma } from "@/lib/prisma-base";
import { requireAdmin } from "@/lib/session";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";
import { DEFAULT_REGISTER_NAME, MOVEMENT_LABEL, canHandleCash, movementSign } from "@/lib/cash";
import { lockOpenShift } from "@/lib/cash-movements";
import { shiftSummary } from "@/lib/shift-summary";
import { EXPENSE_CATEGORY_LABEL } from "@/lib/expenses";
import { OpError, runOp } from "@/lib/ops/db";
import { REGISTER_COOKIE, currentRegister } from "@/lib/cash-server";
import { WAITER_COOKIE, verifiedWaiterId } from "@/lib/waiter-session";
import { pinWhere } from "@/lib/pin";
import { PIN_LIMIT, blockedMinutes, clearFailures, registerFailure } from "@/lib/rate-limit";

type Result = { success: boolean; error?: string };

const clean = (v: unknown, max = 40) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function refresh() {
  revalidatePath("/admin/ajustes/caja");
  revalidatePath("/", "layout");
}

/** Deja al menos una caja activa (la primera vez que se encienden los turnos). */
async function ensureRegister() {
  if ((await prisma.cashRegister.count({ where: { active: true } })) > 0) return;
  const existing = await prisma.cashRegister.findFirst({ orderBy: { position: "asc" } });
  if (existing) await prisma.cashRegister.update({ where: { id: existing.id }, data: { active: true } });
  else await prisma.cashRegister.create({ data: { name: DEFAULT_REGISTER_NAME } });
}

export async function saveCashSettings(input: { enabled: boolean; withdrawalLimit: number; blindClose: boolean }): Promise<Result> {
  await requireAdmin("OWNER");
  const limit = Math.round(Number(input.withdrawalLimit) * 100) / 100;
  if (!(limit >= 0 && limit <= 1_000_000)) return { success: false, error: "El límite debe ser un monto válido (0 o más)" };
  const enabled = !!input.enabled;
  if (!enabled && (await prisma.cashShift.count({ where: { status: "OPEN" } })) > 0) {
    return { success: false, error: "Hay turnos abiertos. Ciérralos antes de apagar los turnos de caja." };
  }
  if (enabled) await ensureRegister();
  await rootPrisma.restaurant.update({
    where: { id: await currentRestaurantId() },
    data: { shiftsEnabled: enabled, withdrawalLimit: limit, blindClose: !!input.blindClose },
  });
  refresh();
  return { success: true };
}

export async function saveRegister(id: number | null, rawName: string): Promise<Result> {
  await requireAdmin("OWNER");
  const name = clean(rawName);
  if (!name) return { success: false, error: "Escribe el nombre de la caja" };
  const clash = await prisma.cashRegister.findFirst({ where: { name: { equals: name, mode: "insensitive" } } });
  if (clash && clash.id !== id) return { success: false, error: "Ya hay una caja con ese nombre" };
  if (id) {
    await prisma.cashRegister.update({ where: { id }, data: { name } });
  } else {
    const last = await prisma.cashRegister.aggregate({ _max: { position: true } });
    await prisma.cashRegister.create({ data: { name, position: (last._max.position ?? 0) + 1 } });
  }
  refresh();
  return { success: true };
}

/** Las cajas no se borran (sus turnos quedan en el historial): se desactivan. */
export async function setRegisterActive(id: number, active: boolean): Promise<Result> {
  await requireAdmin("OWNER");
  if (!active) {
    if (await prisma.cashShift.findFirst({ where: { registerId: id, status: "OPEN" } })) {
      return { success: false, error: "Esta caja tiene un turno abierto. Ciérralo primero." };
    }
    if ((await prisma.cashRegister.count({ where: { active: true, id: { not: id } } })) === 0) {
      return { success: false, error: "Debe quedar al menos una caja activa" };
    }
  }
  await prisma.cashRegister.update({ where: { id }, data: { active } });
  refresh();
  return { success: true };
}

// ---------------------------------------------------------------------------
// PUNTO DE VENTA: elegir caja y abrir turno
// ---------------------------------------------------------------------------

/** Quién tiene la sesión de mesero abierta en este navegador. */
async function posUser() {
  const id = verifiedWaiterId((await cookies()).get(WAITER_COOKIE)?.value);
  return id ? prisma.user.findUnique({ where: { id: Number(id) } }) : null;
}

/** Persona dueña de este PIN, con freno contra intentos (igual que el PIN de encargado). */
async function userByPin(pin: string) {
  const h = await headers();
  const key = `cash-pin:${h.get("host")}:${h.get("x-forwarded-for")?.split(",")[0]?.trim() || "local"}`;
  const wait = blockedMinutes(key);
  if (wait) return { error: `Demasiados intentos de PIN. Espera ${wait} min.` };
  const user = /^\d{4}$/.test(pin) ? await prisma.user.findFirst({ where: await pinWhere(pin) }) : null;
  if (!user) {
    registerFailure(key, PIN_LIMIT);
    return { error: "PIN incorrecto" };
  }
  clearFailures(key);
  return { user };
}

/** Caja en la que cobra este navegador (cuando el restaurante tiene varias). */
export async function chooseRegister(id: number): Promise<Result> {
  if (!(await posUser())) return { success: false, error: "Entra con tu PIN primero" };
  const register = await prisma.cashRegister.findFirst({ where: { id, active: true } });
  if (!register) return { success: false, error: "Esa caja ya no está activa" };
  (await cookies()).set(REGISTER_COOKIE, String(register.id), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  });
  revalidatePath("/", "layout");
  return { success: true };
}

/**
 * Abre el turno de la caja de este navegador con su fondo inicial.
 * Lo abre quien tiene la sesión si es cajero o encargado; si no, se pide el PIN de uno.
 */
export async function openShift(input: { openingCash: number; pin?: string }): Promise<Result> {
  const restaurant = await getRestaurant();
  if (!restaurant?.shiftsEnabled) return { success: false, error: "Los turnos de caja están apagados" };
  const session = await posUser();
  if (!session) return { success: false, error: "Entra con tu PIN primero" };
  const register = await currentRegister();
  if (!register) return { success: false, error: "Elige primero en qué caja estás" };
  const openingCash = Math.round(Number(input.openingCash) * 100) / 100;
  if (!(openingCash >= 0 && openingCash <= 10_000_000)) return { success: false, error: "Escribe el fondo inicial (0 o más)" };

  let who = session;
  if (input.pin) {
    const r = await userByPin(input.pin);
    if ("error" in r) return { success: false, error: r.error };
    who = r.user;
  }
  if (!canHandleCash(who)) {
    return { success: false, error: input.pin ? `${who.name} no es cajero ni encargado` : "Solo un cajero o encargado puede abrir el turno: pide su PIN" };
  }
  try {
    await prisma.cashShift.create({
      data: { registerId: register.id, openingCash, openedById: who.id, openedByName: who.name },
    });
  } catch (e) {
    // Índice único parcial: otro navegador abrió el turno de esta caja un momento antes
    if (e && typeof e === "object" && "code" in e && e.code === "P2002") {
      revalidatePath("/", "layout");
      return { success: false, error: "Esta caja ya tiene un turno abierto" };
    }
    throw e;
  }
  revalidatePath("/", "layout");
  return { success: true };
}

// ---------------------------------------------------------------------------
// PUNTO DE VENTA: movimientos de efectivo del turno
// ---------------------------------------------------------------------------

/** Encargado dueño del PIN (para autorizar). */
async function managerFromPin(pin: string | undefined) {
  if (!pin) return { error: "Hace falta el PIN de un encargado" };
  const r = await userByPin(pin);
  if ("error" in r) return { error: r.error };
  if (r.user.role !== "ADMIN") return { error: `${r.user.name} no es encargado` };
  return { user: r.user };
}

/** Quién anota y el turno abierto de la caja de este navegador. */
async function movementContext() {
  if (!(await getRestaurant())?.shiftsEnabled) return { error: "Los turnos de caja están apagados" };
  const session = await posUser();
  if (!session) return { error: "Entra con tu PIN primero" };
  if (!canHandleCash(session)) return { error: "Solo un cajero o encargado puede anotar movimientos de caja" };
  const register = await currentRegister();
  if (!register) return { error: "Elige primero en qué caja estás" };
  const shift = await prisma.cashShift.findFirst({ where: { registerId: register.id, status: "OPEN" }, select: { id: true } });
  if (!shift) return { error: "Esta caja no tiene turno abierto" };
  return { session, shift };
}

export interface MovementInput {
  type: string;
  amount: number;
  reason: string;
  /** Solo gastos: categoría de Gastos (OTHER si no se elige). */
  category?: string;
  /** PIN del encargado que autoriza (salidas arriba del límite). */
  pin?: string;
}

/** Retiro, gasto, entrada o propinas entregadas. Arriba del límite, una salida necesita el PIN de un encargado. */
export async function addCashMovement(input: MovementInput): Promise<Result> {
  const ctx = await movementContext();
  if ("error" in ctx) return { success: false, error: ctx.error };
  const { session, shift } = ctx;
  if (!MOVEMENT_LABEL[input.type]) return { success: false, error: "Elige el tipo de movimiento" };
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!(amount > 0 && amount <= 10_000_000)) return { success: false, error: "Escribe el monto" };
  const reason = clean(input.reason, 200);
  if (reason.length < 3) return { success: false, error: "Escribe el motivo" };
  const category = input.type === "EXPENSE" ? (EXPENSE_CATEGORY_LABEL[input.category ?? ""] ? input.category! : "OTHER") : null;

  // Autorización: salidas arriba del límite. Un encargado se autoriza a sí mismo.
  let authorizedBy: { id: number; name: string } | null = null;
  const limit = (await getRestaurant())?.withdrawalLimit ?? 0;
  if (movementSign(input.type) < 0 && amount > limit) {
    if (session.role === "ADMIN") authorizedBy = session;
    else {
      const m = await managerFromPin(input.pin);
      if ("error" in m) return { success: false, error: m.error };
      authorizedBy = m.user;
    }
  }

  try {
    await runOp(async (tx) => {
      if (!(await lockOpenShift(tx, shift.id))) throw new OpError("El turno se cerró mientras tanto");
      let expenseId: number | null = null;
      if (category) {
        const now = new Date();
        const expense = await tx.expense.create({
          data: {
            date: now,
            category,
            description: reason,
            hasInvoice: false,
            exempt: amount,
            total: amount,
            method: "REGISTER",
            paid: true,
            paidAt: now,
            shiftId: shift.id,
            createdBy: session.name,
          },
        });
        expenseId = expense.id;
      }
      await tx.cashMovement.create({
        data: {
          shiftId: shift.id,
          type: input.type,
          amount,
          reason,
          userId: session.id,
          userName: session.name,
          authorizedById: authorizedBy?.id ?? null,
          authorizedByName: authorizedBy?.name ?? null,
          expenseId,
        },
      });
    });
  } catch (e) {
    if (e instanceof OpError) return { success: false, error: e.message };
    throw e;
  }
  revalidatePath("/", "layout");
  revalidatePath("/admin/gastos");
  return { success: true };
}

/** Anula un movimiento del turno abierto (siempre con autorización de un encargado). Si era un gasto, lo anula también. */
export async function voidCashMovement(id: number, rawReason: string, pin?: string): Promise<Result> {
  const ctx = await movementContext();
  if ("error" in ctx) return { success: false, error: ctx.error };
  const reason = clean(rawReason, 200);
  if (reason.length < 3) return { success: false, error: "Escribe el motivo de la anulación" };
  let by = ctx.session;
  if (ctx.session.role !== "ADMIN") {
    const m = await managerFromPin(pin);
    if ("error" in m) return { success: false, error: m.error };
    by = m.user;
  }
  try {
    await runOp(async (tx) => {
      const mv = await tx.cashMovement.findFirst({ where: { id, shiftId: ctx.shift.id, status: "ACTIVE" } });
      if (!mv) throw new OpError("Ese movimiento ya no está en el turno abierto");
      if (!(await lockOpenShift(tx, mv.shiftId))) throw new OpError("El turno se cerró mientras tanto");
      const why = `${reason} (anuló ${by.name})`;
      await tx.cashMovement.update({ where: { id }, data: { status: "VOID", voidReason: why } });
      if (mv.expenseId) await tx.expense.update({ where: { id: mv.expenseId }, data: { status: "VOID", voidReason: why } });
    });
  } catch (e) {
    if (e instanceof OpError) return { success: false, error: e.message };
    throw e;
  }
  revalidatePath("/", "layout");
  revalidatePath("/admin/gastos");
  return { success: true };
}

// ---------------------------------------------------------------------------
// PUNTO DE VENTA: cierre del turno (por total)
// ---------------------------------------------------------------------------

/**
 * Cierra el turno de la caja de este navegador con el efectivo contado (un solo total).
 * Guarda el esperado y la diferencia (negativa = faltante, positiva = sobrante).
 * Sin cierre ciego, si no cuadra pide una nota; con cierre ciego la nota es opcional.
 * Lo cierra un cajero o encargado (si quien tiene la sesión no lo es, con el PIN de uno).
 */
export async function closeShift(input: { countedCash: number; note?: string; pin?: string }): Promise<Result & { shiftId?: number }> {
  const restaurant = await getRestaurant();
  if (!restaurant?.shiftsEnabled) return { success: false, error: "Los turnos de caja están apagados" };
  const session = await posUser();
  if (!session) return { success: false, error: "Entra con tu PIN primero" };
  const register = await currentRegister();
  if (!register) return { success: false, error: "Elige primero en qué caja estás" };
  const counted = Math.round(Number(input.countedCash) * 100) / 100;
  if (!(counted >= 0 && counted <= 100_000_000)) return { success: false, error: "Escribe el efectivo contado (0 o más)" };
  const note = clean(input.note, 300);

  let who = session;
  if (input.pin) {
    const r = await userByPin(input.pin);
    if ("error" in r) return { success: false, error: r.error };
    who = r.user;
  }
  if (!canHandleCash(who)) {
    return { success: false, error: input.pin ? `${who.name} no es cajero ni encargado` : "Solo un cajero o encargado puede cerrar el turno: pide su PIN" };
  }

  try {
    const shiftId = await runOp(async (tx) => {
      const rid = await currentRestaurantId();
      // FOR UPDATE: espera a que terminen los cobros y movimientos en curso (toman el turno con FOR SHARE)
      const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "CashShift" WHERE "registerId" = ${register.id} AND "restaurantId" = ${rid} AND status = 'OPEN' FOR UPDATE`;
      const id = rows[0]?.id;
      if (!id) throw new OpError("Esta caja no tiene turno abierto");
      const summary = await shiftSummary(id, tx);
      const expected = summary!.expectedCash;
      const difference = Math.round((counted - expected) * 100) / 100;
      // Con cierre ciego no se pide la nota: pedirla delataría que no cuadra (se recontaría hasta cuadrar)
      if (difference !== 0 && !restaurant.blindClose && note.length < 3) {
        throw new OpError("NOTE_REQUIRED");
      }
      await tx.cashShift.update({
        where: { id },
        data: {
          status: "CLOSED",
          closedById: who.id,
          closedByName: who.name,
          closedAt: new Date(),
          expectedCash: expected,
          countedCash: counted,
          difference,
          closeNote: note,
        },
      });
      // Los gastos de la caja de este turno ya entraron en un cierre (el panel no deja cambiarles el monto)
      await tx.expense.updateMany({ where: { shiftId: id }, data: { registerClosed: true } });
      // Cuentas cobradas por completo en este turno: pasan a cerradas (como en el cierre de antes)
      await tx.order.updateMany({
        where: { status: "PAID", payments: { some: { shiftId: id }, every: { shiftId: id } } },
        data: { status: "CLOSED" },
      });
      return id;
    });
    revalidatePath("/", "layout");
    revalidatePath("/admin/gastos");
    return { success: true, shiftId };
  } catch (e) {
    if (e instanceof OpError) {
      if (e.message === "NOTE_REQUIRED") return { success: false, error: "El efectivo no cuadra: escribe una nota (qué pasó)" };
      return { success: false, error: e.message };
    }
    throw e;
  }
}
