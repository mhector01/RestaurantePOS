"use server";

// Turnos de caja: ajustes del restaurante y cajas (docs/plan-turnos-caja.md).
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import prisma from "@/lib/prisma";
import { rootPrisma } from "@/lib/prisma-base";
import { requireAdmin } from "@/lib/session";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";
import { DEFAULT_REGISTER_NAME, canHandleCash } from "@/lib/cash";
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
