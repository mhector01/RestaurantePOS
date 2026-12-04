// Estado local de las cuentas y cola de operaciones por subir (fase 2, despliegue 3).
// - `orders`: las cuentas abiertas como las ve el aparato (las del snapshot más lo hecho sin conexión).
// - `queue`: lo hecho sin conexión, en orden, para mandarlo a /api/sync/push al volver el internet.
// Cada cambio guarda las dos cosas en una sola transacción: nunca queda una sin la otra.
import { idbDelete, idbGetAll, idbTransaction } from "./idb";
import { errorText, pendingOperations, syncFetch, type StoredSnapshot } from "./device";
import { stateFromSnapshot, type LocalOrder, type LocalState, type QueuedOp } from "./local-ops";

interface QueueRow extends QueuedOp {
  seq?: number;
}

/** Máximo por envío (MAX_OPS_PER_PUSH en lib/sync/apply.ts). */
const BATCH = 200;

export async function loadLocalState(): Promise<LocalState> {
  return { orders: await idbGetAll<LocalOrder>("orders") };
}

/** Guarda el estado nuevo y encola sus operaciones. */
export async function commitLocal(state: LocalState, ops: QueuedOp[]) {
  await idbTransaction(["orders", "queue"], (s) => {
    s.orders.clear();
    for (const o of state.orders) s.orders.put(o);
    for (const op of ops) s.queue.add(op);
  });
}

/**
 * Con la cola vacía, el estado local pasa a ser el del servidor (snapshot recién bajado).
 * Con operaciones pendientes no se toca: lo hecho sin conexión manda hasta que se suba.
 */
export async function resetFromSnapshot(snapshot: StoredSnapshot): Promise<boolean> {
  if ((await pendingOperations()) > 0) return false;
  const state = stateFromSnapshot(snapshot, snapshot.catalog);
  await idbTransaction(["orders"], (s) => {
    s.orders.clear();
    for (const o of state.orders) s.orders.put(o);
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
