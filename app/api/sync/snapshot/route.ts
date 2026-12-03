// Datos para trabajar sin conexión: catálogo (si cambió), cuentas abiertas, agotados y bloques de facturas.
// GET /api/sync/snapshot?version=<versión que ya tiene el aparato>
import { authenticateDevice } from "@/lib/sync/device";
import { buildSnapshot } from "@/lib/sync/snapshot";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateDevice(request);
  if ("response" in auth) return auth.response;
  const version = new URL(request.url).searchParams.get("version");
  return Response.json(await buildSnapshot(auth.device, version));
}
