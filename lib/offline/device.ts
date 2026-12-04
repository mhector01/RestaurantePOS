// Este navegador como aparato sin conexión: emparejar, llamar a /api/sync con su token y olvidarlo.
// Solo para el navegador (usa localStorage, IndexedDB y service worker).
import type { buildSnapshot } from "@/lib/sync/snapshot";
import type { BlockView } from "@/lib/sync/blocks";
import { deleteDb, idbCount, idbGet, idbPut } from "./idb";

/** Marca en localStorage: si no está, este navegador no es un aparato y no se toca nada más. */
const PAIRED_FLAG = "ristemo-aparato";
export const SW_URL = "/sw.js";
const CACHE_PREFIX = "ristemo-";

type Jsonify<T> = T extends Date
  ? string
  : T extends (infer U)[]
    ? Jsonify<U>[]
    : T extends object
      ? { [K in keyof T]: Jsonify<T[K]> }
      : T;

export type SnapshotResponse = Jsonify<Awaited<ReturnType<typeof buildSnapshot>>>;
export type Catalog = NonNullable<SnapshotResponse["catalog"]>;
export type DeviceInfo = SnapshotResponse["device"];
export type InvoiceBlockView = Jsonify<BlockView>;

export interface StoredDevice {
  token: string;
  uid: string;
  device: DeviceInfo;
  pairedAt: string;
}

/** Snapshot guardado: el catálogo se conserva cuando el servidor responde que no cambió. */
export interface StoredSnapshot extends Omit<SnapshotResponse, "catalog"> {
  catalog: Catalog;
  fetchedAt: string;
}

/** El servidor dio de baja el aparato o apagó el modo sin conexión. */
export class DeviceGoneError extends Error {}

export function isPairedHint() {
  try {
    return localStorage.getItem(PAIRED_FLAG) === "1";
  } catch {
    return false;
  }
}

export function getStoredDevice() {
  return idbGet<StoredDevice>("device", "current");
}

export function getStoredSnapshot() {
  return idbGet<StoredSnapshot>("snapshot", "current");
}

export function pendingOperations() {
  return idbCount("queue");
}

/** Llama a /api/sync con el token del aparato. Lanza DeviceGoneError si el servidor ya no lo acepta. */
export async function syncFetch(path: string, init: RequestInit = {}) {
  const stored = await getStoredDevice();
  if (!stored) throw new DeviceGoneError("Este navegador no está emparejado.");
  const res = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: { ...init.headers, Authorization: `Bearer ${stored.token}`, "Content-Type": "application/json" },
  });
  if (res.status === 401 || res.status === 403) throw new DeviceGoneError(await errorText(res));
  return res;
}

export async function errorText(res: Response) {
  try {
    const body = await res.json();
    if (body && typeof body.error === "string") return body.error;
  } catch {
    /* sin cuerpo JSON */
  }
  return `Error ${res.status}`;
}

/** Canjea el código del panel por el token de este navegador. */
export async function pairThisBrowser(code: string): Promise<{ error: string } | { device: DeviceInfo }> {
  const uid = crypto.randomUUID();
  let res: Response;
  try {
    res = await fetch("/api/sync/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, uid }),
    });
  } catch {
    return { error: "No hay conexión con el servidor. Para emparejar hace falta internet." };
  }
  if (!res.ok) return { error: await errorText(res) };
  const body = (await res.json()) as { token: string; device: DeviceInfo };
  const stored: StoredDevice = { token: body.token, uid, device: body.device, pairedAt: new Date().toISOString() };
  await idbPut("device", stored, "current");
  localStorage.setItem(PAIRED_FLAG, "1");
  return { device: body.device };
}

/** Quita el service worker y lo que guardó (no toca la base del aparato). */
export async function removeServiceWorker() {
  if ("serviceWorker" in navigator) {
    const regs = await navigator.serviceWorker.getRegistrations();
    const script = (r: ServiceWorkerRegistration) => (r.active ?? r.waiting ?? r.installing)?.scriptURL ?? "";
    await Promise.all(regs.filter((r) => script(r).endsWith(SW_URL)).map((r) => r.unregister()));
  }
  if ("caches" in window) {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX)).map((k) => caches.delete(k)));
  }
}

/**
 * Deja este navegador como si nunca se hubiera emparejado.
 * Si quedan operaciones sin subir y no se fuerza, conserva la base para no perderlas.
 */
export async function forgetThisBrowser({ force = false } = {}): Promise<{ keptPending: number }> {
  await removeServiceWorker();
  const pending = await pendingOperations().catch(() => 0);
  if (pending > 0 && !force) return { keptPending: pending };
  await deleteDb();
  try {
    localStorage.removeItem(PAIRED_FLAG);
  } catch {
    /* sin localStorage */
  }
  return { keptPending: 0 };
}
