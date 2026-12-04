"use server";

// Turnos de caja: ajustes del restaurante y cajas (docs/plan-turnos-caja.md).
import { revalidatePath } from "next/cache";
import prisma from "@/lib/prisma";
import { rootPrisma } from "@/lib/prisma-base";
import { requireAdmin } from "@/lib/session";
import { currentRestaurantId } from "@/lib/tenant";
import { DEFAULT_REGISTER_NAME } from "@/lib/cash";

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
