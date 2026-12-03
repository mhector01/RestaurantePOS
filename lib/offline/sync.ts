// Mantiene al día la copia local del aparato mientras hay internet (fase 2, despliegue 1):
// snapshot, bloques de facturas y el armazón de la pantalla sin conexión en el service worker.
import { idbPut } from "./idb";
import {
  DeviceGoneError,
  SW_URL,
  errorText,
  getStoredSnapshot,
  pendingOperations,
  syncFetch,
  type InvoiceBlockView,
  type SnapshotResponse,
  type StoredSnapshot,
} from "./device";

/** Con menos de estos números apartados, se pide otro bloque. */
export const LOW_INVOICE_NUMBERS = 15;
export const BLOCK_SIZE = 50;
const MAX_ACTIVE_BLOCKS = 2;

export { DeviceGoneError };

/** Descarga lo nuevo del servidor y lo guarda. */
export async function refreshSnapshot(): Promise<StoredSnapshot> {
  const previous = await getStoredSnapshot();
  const version = previous?.catalog ? previous.version : "";
  const res = await syncFetch(`/api/sync/snapshot?version=${encodeURIComponent(version)}`);
  if (!res.ok) throw new Error(await errorText(res));
  const body = (await res.json()) as SnapshotResponse;
  const catalog = body.catalog ?? previous?.catalog;
  if (!catalog) throw new Error("El servidor no mandó el menú.");
  const stored: StoredSnapshot = { ...body, catalog, fetchedAt: new Date().toISOString() };
  await idbPut("snapshot", stored, "current");
  return stored;
}

/** Números de factura que le quedan al aparato en sus bloques activos y vigentes. */
export function invoiceNumbersLeft(blocks: InvoiceBlockView[], now = new Date()) {
  return blocks
    .filter((b) => b.status === "ACTIVE" && new Date(b.deadline) >= startOfDay(now))
    .reduce((s, b) => s + (b.toNumber - (b.lastUsed ?? b.fromNumber - 1)), 0);
}

function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

export function needsInvoices(s: StoredSnapshot) {
  return s.device.canInvoice && s.catalog.fiscal.enabled;
}

/**
 * Si el aparato factura y le quedan pocos números, aparta otro bloque.
 * Devuelve el error del servidor si no se pudo (sin rango CAI vigente, etc.).
 */
export async function ensureInvoiceBlocks(s: StoredSnapshot): Promise<{ snapshot: StoredSnapshot; error?: string }> {
  if (!needsInvoices(s)) return { snapshot: s };
  const active = s.invoiceBlocks.filter((b) => b.status === "ACTIVE");
  if (invoiceNumbersLeft(active) >= LOW_INVOICE_NUMBERS || active.length >= MAX_ACTIVE_BLOCKS) return { snapshot: s };
  const res = await syncFetch("/api/sync/invoice-block", { method: "POST", body: JSON.stringify({ size: BLOCK_SIZE }) });
  if (!res.ok) return { snapshot: s, error: await errorText(res) };
  const { block } = (await res.json()) as { block: InvoiceBlockView };
  const snapshot = { ...s, invoiceBlocks: [...s.invoiceBlocks, block] };
  await idbPut("snapshot", snapshot, "current");
  return { snapshot };
}

/** Registra el service worker y le pide que guarde la pantalla sin conexión de la versión actual. */
export async function prepareServiceWorker() {
  if (!("serviceWorker" in navigator)) return false;
  await navigator.serviceWorker.register(SW_URL, { scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  reg.active?.postMessage({ type: "precache" });
  return true;
}

export interface ReadyState {
  snapshot: StoredSnapshot;
  pending: number;
  blockError?: string;
}

/** Un ciclo completo con internet: snapshot y bloques. */
export async function syncCycle(): Promise<ReadyState> {
  const fresh = await refreshSnapshot();
  const { snapshot, error } = await ensureInvoiceBlocks(fresh);
  return { snapshot, pending: await pendingOperations(), blockError: error };
}
