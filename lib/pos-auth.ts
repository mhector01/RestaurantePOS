// Quién tiene la sesión en el punto de venta y autorizaciones con PIN (caja y borrado de productos).
import { cookies, headers } from "next/headers";
import prisma from "@/lib/prisma";
import { pinWhere } from "@/lib/pin";
import { PIN_LIMIT, blockedMinutes, clearFailures, registerFailure } from "@/lib/rate-limit";
import { WAITER_COOKIE, verifiedWaiterId } from "@/lib/waiter-session";

/** Quién tiene la sesión de mesero abierta en este navegador. */
export async function posUser() {
  const id = verifiedWaiterId((await cookies()).get(WAITER_COOKIE)?.value);
  return id ? prisma.user.findUnique({ where: { id: Number(id) } }) : null;
}

/** Persona dueña de este PIN, con freno contra intentos (igual que el PIN de encargado). */
export async function userByPin(pin: string) {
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

/** Encargado dueño del PIN (para autorizar). */
export async function managerFromPin(pin: string | undefined) {
  if (!pin) return { error: "Hace falta el PIN de un encargado" };
  const r = await userByPin(pin);
  if ("error" in r) return { error: r.error };
  if (r.user.role !== "ADMIN") return { error: `${r.user.name} no es encargado` };
  return { user: r.user };
}
