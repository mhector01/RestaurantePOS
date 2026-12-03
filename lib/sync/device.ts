// Aparatos que trabajan sin conexión: emparejamiento, token y autenticación de las peticiones de
// sincronización (/api/sync/*). Ver docs/plan-offline-fase1.md.
//
// - En el panel se crea el aparato y se muestra un código de un solo uso (válido 10 minutos).
// - El aparato manda ese código a /api/sync/pair y recibe su token. El token solo lo guarda el
//   aparato; aquí se guarda su hash.
// - Cada petición lleva `Authorization: Bearer <token>`. El restaurante sale del subdominio, como
//   en el resto del sistema, y tiene que tener el modo sin conexión encendido.
import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Device } from "@prisma/client";
import prisma from "@/lib/prisma";
import { getRestaurant, TenantError } from "@/lib/tenant";

export const DEVICE_KINDS = ["CAJA", "MESERO", "COCINA", "SERVIDOR_LOCAL"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

const PAIRING_MINUTES = 10;
// Sin 0/O, 1/I/L para que no se confundan al escribirlo
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** "abcd-2345" → "ABCD2345" */
export function normalizePairingCode(code: string) {
  return String(code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** ¿El restaurante actual tiene encendido el modo sin conexión? */
export async function offlineEnabled() {
  return (await getRestaurant())?.offlineMode === true;
}

/**
 * Registra un aparato y devuelve el código para emparejarlo (se muestra una sola vez).
 * También sirve para volver a emparejar uno existente (ej. se reinstaló la app): su token anterior deja de valer.
 */
export async function startPairing(input: {
  name: string;
  kind?: string;
  canInvoice?: boolean;
  deviceId?: number;
}): Promise<{ error: string } | { deviceId: number; code: string; expiresAt: Date }> {
  if (!(await offlineEnabled())) return { error: "El modo sin conexión no está activado para este restaurante." };
  const name = String(input.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (name.length < 2) return { error: "Ponle un nombre al aparato (ej. Caja 1)." };
  const kind = DEVICE_KINDS.includes(input.kind as DeviceKind) ? (input.kind as DeviceKind) : "CAJA";

  const raw = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
  const expiresAt = new Date(Date.now() + PAIRING_MINUTES * 60_000);
  const data = {
    name,
    kind,
    canInvoice: !!input.canInvoice,
    pairingCodeHash: sha256(raw),
    pairingExpiresAt: expiresAt,
  };
  const device = input.deviceId
    ? await prisma.device.update({ where: { id: input.deviceId }, data: { ...data, tokenHash: null, revokedAt: null } })
    : await prisma.device.create({ data });
  return { deviceId: device.id, code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
}

/** El aparato canjea el código por su token. `uid` lo genera el aparato (UUID) y lo identifica de ahí en adelante. */
export async function pairDevice(
  code: string,
  uid: string
): Promise<{ error: string } | { token: string; device: Device }> {
  if (!(await offlineEnabled())) return { error: "El modo sin conexión no está activado para este restaurante." };
  if (!UUID_RE.test(uid ?? "")) return { error: "Identificador del aparato no válido." };
  const normalized = normalizePairingCode(code);
  if (normalized.length !== 8) return { error: "Código no válido o vencido." };

  const device = await prisma.device.findFirst({
    where: { pairingCodeHash: sha256(normalized), pairingExpiresAt: { gt: new Date() }, revokedAt: null },
  });
  if (!device) return { error: "Código no válido o vencido." };

  const token = `rdv_${randomBytes(32).toString("base64url")}`;
  // Si el mismo uid estaba en otro registro (aparato emparejado de nuevo), se libera ahí
  await prisma.device.updateMany({ where: { uid, id: { not: device.id } }, data: { uid: null } });
  const paired = await prisma.device.update({
    where: { id: device.id },
    data: {
      uid,
      tokenHash: sha256(token),
      pairingCodeHash: null,
      pairingExpiresAt: null,
      lastSeenAt: new Date(),
    },
  });
  return { token, device: paired };
}

/**
 * Aparato que hace la petición, o la respuesta de error para devolver tal cual.
 * 404 si la dirección no es de ningún restaurante, 403 si el modo está apagado, 401 si el token no vale.
 */
export async function authenticateDevice(request: Request): Promise<{ device: Device } | { response: Response }> {
  try {
    if (!(await offlineEnabled())) {
      return { response: Response.json({ error: "El modo sin conexión no está activado." }, { status: 403 }) };
    }
  } catch (e) {
    if (e instanceof TenantError) return { response: Response.json({ error: e.message }, { status: 404 }) };
    throw e;
  }
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token.startsWith("rdv_")) return { response: Response.json({ error: "Falta el token del aparato." }, { status: 401 }) };

  const device = await prisma.device.findFirst({ where: { tokenHash: sha256(token) } });
  if (!device) return { response: Response.json({ error: "Aparato no reconocido." }, { status: 401 }) };
  if (device.revokedAt) return { response: Response.json({ error: "Este aparato fue dado de baja." }, { status: 401 }) };

  // Última conexión (como mucho una escritura por minuto)
  if (!device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > 60_000) {
    await prisma.device.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } });
  }
  return { device };
}

/**
 * Da de baja un aparato (perdido, dañado, reemplazado): su token deja de valer y sus bloques de
 * facturas se cierran. Los números que no usó quedan registrados como no utilizados (no se reasignan).
 */
export async function revokeDevice(id: number) {
  const now = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.device.update({
      where: { id },
      data: { revokedAt: now, tokenHash: null, pairingCodeHash: null, pairingExpiresAt: null },
    });
    await tx.invoiceBlock.updateMany({
      where: { deviceId: id, status: "ACTIVE" },
      data: { status: "CLOSED", closedAt: now },
    });
  });
}
