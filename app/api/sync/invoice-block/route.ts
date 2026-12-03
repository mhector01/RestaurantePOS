// Aparta un bloque de números de factura para el aparato (solo aparatos autorizados para facturar).
// POST { size?: 50 } → { block }
import { reserveBlock } from "@/lib/sync/blocks";
import { authenticateDevice } from "@/lib/sync/device";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const auth = await authenticateDevice(request);
  if ("response" in auth) return auth.response;
  let size: number | undefined;
  try {
    size = Number((await request.json())?.size) || undefined;
  } catch {
    size = undefined;
  }
  const res = await reserveBlock(auth.device, size);
  if ("error" in res) return Response.json({ error: res.error }, { status: 409 });
  return Response.json(res);
}
