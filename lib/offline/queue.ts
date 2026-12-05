// Estado local de las cuentas y cola de operaciones por subir (fase 2, despliegue 3).
// - `orders`: las cuentas abiertas como las ve el aparato (las del snapshot más lo hecho sin conexión).
// - `queue`: lo hecho sin conexión, en orden, para mandarlo a /api/sync/push al volver el internet.
// Cada cambio guarda las dos cosas en una sola transacción: nunca queda una sin la otra.
import { idbDelete, idbGet, idbGetAll, idbTransaction } from "./idb";
import { errorText, pendingOperations, syncFetch, type StoredSnapshot } from "./device";
import type { LocalPayment } from "./local-charge";
import { stateFromSnapshot, type LocalOrder, type LocalState, type QueuedOp } from "./local-ops";
import type { LocalCash } from "./local-cash";

/** El turno de caja del aparato se guarda junto al snapshot, con la clave "cash". */
const CASH_KEY = "cash";

interface QueueRow extends QueuedOp {
  seq?: number;
}

/** Máximo por envío (MAX_OPS_PER_PUSH en lib/sync/apply.ts). */
const BATCH = 200;

export async function loadLocalState(): Promise<LocalState> {
  const [orders, cash] = await Promise.all([idbGetAll<LocalOrder>("orders"), idbGet<LocalCash | null>("snapshot", CASH_KEY)]);
  return { orders, cash: cash ?? null };
}

/** Guarda el estado nuevo, encola sus operaciones y, si hubo cobro, el pago para reimprimirlo. */
export async function commitLocal(state: LocalState, ops: QueuedOp[], payment?: LocalPayment) {
  await idbTransaction(["orders", "queue", "invoices", "snapshot"], (s) => {
    s.orders.clear();
    for (const o of state.orders) s.orders.put(o);
    s.snapshot.put(state.cash ?? null, CASH_KEY);
    for (const op of ops) s.queue.add(op);
    if (payment) s.invoices.put(payment);
  });
}

/** Cobros hechos sin conexión en este aparato (los últimos días), del más nuevo al más viejo. */
export async function loadPayments(keepDays = 3): Promise<LocalPayment[]> {
  const all = await idbGetAll<LocalPayment>("invoices");
  const limit = Date.now() - keepDays * 86_400_000;
  // Con algo por subir no se borra nada: esos cobros cuidan que no se repita un número de factura.
  const old = (await pendingOperations()) > 0 ? [] : all.filter((p) => new Date(p.createdAt).getTime() < limit);
  for (const p of old) await idbDelete("invoices", p.uid);
  return all.filter((p) => !old.includes(p)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Último número de factura usado sin conexión, por bloque. */
export function usedByBlock(payments: LocalPayment[]) {
  const used: Record<number, number> = {};
  for (const p of payments) {
    if (p.usedInvoice) used[p.usedInvoice.blockId] = Math.max(used[p.usedInvoice.blockId] ?? 0, p.usedInvoice.sequence);
  }
  return used;
}

/**
 * Con la cola vacía, el estado local pasa a ser el del servidor (snapshot recién bajado).
 * Con operaciones pendientes no se toca: lo hecho sin conexión manda hasta que se suba.
 */
export async function resetFromSnapshot(snapshot: StoredSnapshot): Promise<boolean> {
  if ((await pendingOperations()) > 0) return false;
  const state = stateFromSnapshot(snapshot, snapshot.catalog);
  await idbTransaction(["orders", "snapshot"], (s) => {
    s.orders.clear();
    for (const o of state.orders) s.orders.put(o);
    s.snapshot.put(state.cash ?? null, CASH_KEY);
  });
  return true;
}

export interface PushResult {
  sent: number;
  left: number;
  /** Operaciones que el servidor no aplicó tal cual (las revisa el encargado en el panel). */
  problems: { type: string; status: string; message: string }[];
}

let running: Promise<PushResult> | null = null;

/** Sube la cola en orden. Si no hay conexión, lanza el TypeError de fetch (la cola queda igual). */
export function pushQueue(): Promise<PushResult> {
  running ??= pushAll().finally(() => {
    running = null;
  });
  return running;
}

async function pushAll(): Promise<PushResult> {
  const out: PushResult = { sent: 0, left: 0, problems: [] };
  for (;;) {
    const rows = (await idbGetAll<QueueRow>("queue")).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).slice(0, BATCH);
    if (rows.length === 0) break;
    const res = await syncFetch("/api/sync/push", {
      method: "POST",
      body: JSON.stringify({ ops: rows.map(({ opId, type, clientAt, payload }) => ({ opId, type, clientAt, payload })) }),
    });
    if (!res.ok) throw new Error(await errorText(res));
    const body = (await res.json()) as {
      results: { opId: string; status: string; error?: string; result?: { reason?: string } }[];
      retryFrom?: number;
    };
    const done = new Map(body.results.map((r) => [r.opId, r]));
    let removed = 0;
    for (const row of rows) {
      const r = done.get(row.opId);
      if (!r) continue;
      await idbDelete("queue", row.seq!);
      removed++;
      if (r.status !== "APPLIED") {
        out.problems.push({ type: row.type, status: r.status, message: r.error ?? r.result?.reason ?? "" });
      }
    }
    out.sent += removed;
    // retryFrom: el servidor se detuvo por un error pasajero; se reintenta en el siguiente ciclo.
    if (body.retryFrom !== undefined || removed === 0) break;
  }
  out.left = await pendingOperations();
  return out;
}
