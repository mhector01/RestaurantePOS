// Operaciones que el aparato hizo sin conexión, en orden.
// POST { ops: [{ opId, type, clientAt, payload }] } → { results: [{ opId, status, result?, error? }], retryFrom? }
// Si viene retryFrom, el servidor se detuvo por un error pasajero: reintentar desde esa operación.
import { applyOperations, MAX_OPS_PER_PUSH, type IncomingOp } from "@/lib/sync/apply";
import { authenticateDevice } from "@/lib/sync/device";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if ("response" in auth) return auth.response;

  let body: { ops?: IncomingOp[] };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "JSON no válido" }, { status: 400 });
  }
  if (!Array.isArray(body.ops)) return Response.json({ error: "Falta la lista de operaciones (ops)." }, { status: 400 });
  if (body.ops.length > MAX_OPS_PER_PUSH) {
    return Response.json({ error: `Máximo ${MAX_OPS_PER_PUSH} operaciones por envío.` }, { status: 413 });
  }
  return Response.json(await applyOperations(auth.device, body.ops));
}
