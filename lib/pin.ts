// PIN de meseros y encargados guardado como hash, para poder copiarlo a los aparatos sin conexión
// sin entregarles los PIN tal cual. Es el mismo cálculo que hace la migración offline_base en SQL:
//   encode(sha256(convert_to(pinKey || ':' || pin, 'UTF8')), 'hex')
// La llave es de cada restaurante (Restaurant.pinKey), así un aparato solo puede validar los PIN del suyo.
import { createHash } from "node:crypto";
import { getRestaurant } from "@/lib/tenant";

export function hashPin(pinKey: string, pin: string) {
  return createHash("sha256").update(`${pinKey}:${pin}`, "utf8").digest("hex");
}

/** Hash del PIN con la llave del restaurante actual (null si la dirección no corresponde a ninguno). */
export async function currentPinHash(pin: string) {
  const r = await getRestaurant();
  return r ? hashPin(r.pinKey, pin) : null;
}

/**
 * Filtro para buscar a quien tiene este PIN. Busca por el hash y, mientras exista la columna `pin`,
 * también por el PIN directo (cubre filas guardadas por una versión anterior durante un despliegue).
 */
export async function pinWhere(pin: string) {
  const pinHash = await currentPinHash(pin);
  return pinHash ? { OR: [{ pinHash }, { pin }] } : { pin };
}
