"use server";
// Panel → Ajustes → Sin conexión: aparatos y revisión de lo que llegó sin conexión.
// Emparejar y dar de baja aparatos es del dueño (dan acceso al sistema y a números de factura);
// revisar conflictos lo puede hacer cualquier cuenta del panel.
import { revalidatePath } from "next/cache";
import prisma from "@/lib/prisma";
import { AuthError, requireAdmin } from "@/lib/session";
import { revokeDevice, startPairing } from "@/lib/sync/device";

type Result = { success: true; code?: string; expiresAt?: string } | { success: false; error: string };

const PATH = "/admin/ajustes/sin-conexion";

async function owner(): Promise<{ error: string } | null> {
  try {
    await requireAdmin("OWNER");
    return null;
  } catch (e) {
    if (e instanceof AuthError) return { error: e.message };
    throw e;
  }
}

/** Registra un aparato y devuelve el código para emparejarlo (se muestra una sola vez). */
export async function createDevice(input: { name: string; kind: string; canInvoice: boolean }): Promise<Result> {
  const denied = await owner();
  if (denied) return { success: false, error: denied.error };
  const res = await startPairing(input);
  if ("error" in res) return { success: false, error: res.error };
  revalidatePath(PATH);
  return { success: true, code: res.code, expiresAt: res.expiresAt.toISOString() };
}

/** Código nuevo para un aparato (se reinstaló la app o se venció el código). Su token anterior deja de valer. */
export async function newPairingCode(id: number): Promise<Result> {
  const denied = await owner();
  if (denied) return { success: false, error: denied.error };
  const device = await prisma.device.findUnique({ where: { id } });
  if (!device) return { success: false, error: "El aparato no existe." };
  const res = await startPairing({ deviceId: id, name: device.name, kind: device.kind, canInvoice: device.canInvoice });
  if ("error" in res) return { success: false, error: res.error };
  revalidatePath(PATH);
  return { success: true, code: res.code, expiresAt: res.expiresAt.toISOString() };
}

/** Da de baja un aparato: ya no puede sincronizar y sus bloques de facturas se cierran. */
export async function revokeDeviceAction(id: number): Promise<Result> {
  const denied = await owner();
  if (denied) return { success: false, error: denied.error };
  if (!(await prisma.device.findUnique({ where: { id } }))) return { success: false, error: "El aparato no existe." };
  await revokeDevice(id);
  revalidatePath(PATH);
  return { success: true };
}

/** El encargado revisó una operación en conflicto o rechazada (lo que haya que corregir se hace en el panel). */
export async function markSyncReviewed(id: number): Promise<Result> {
  const me = await requireAdmin();
  const op = await prisma.syncOperation.findUnique({ where: { id } });
  if (!op) return { success: false, error: "La operación no existe." };
  await prisma.syncOperation.update({ where: { id }, data: { reviewedBy: me.name, reviewedAt: new Date() } });
  revalidatePath(PATH);
  return { success: true };
}
