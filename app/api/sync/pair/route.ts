// Emparejar un aparato: canjea el código que se mostró en el panel por el token del aparato.
// POST { code: "ABCD-2345", uid: "<UUID del aparato>" } → { token, device }
import { pairDevice } from "@/lib/sync/device";
import { TenantError } from "@/lib/tenant";
import { PIN_LIMIT, blockedMinutes, clearFailures, registerFailure } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const key = `pair:${request.headers.get("host")}:${ip}`;
  const wait = blockedMinutes(key);
  if (wait) return Response.json({ error: `Demasiados intentos. Espera ${wait} min.` }, { status: 429 });

  let body: { code?: string; uid?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "JSON no válido" }, { status: 400 });
  }
  try {
    const res = await pairDevice(String(body.code ?? ""), String(body.uid ?? ""));
    if ("error" in res) {
      registerFailure(key, PIN_LIMIT);
      return Response.json({ error: res.error }, { status: 400 });
    }
    clearFailures(key);
    const d = res.device;
    return Response.json({
      token: res.token,
      device: { id: d.id, name: d.name, kind: d.kind, canInvoice: d.canInvoice },
    });
  } catch (e) {
    if (e instanceof TenantError) return Response.json({ error: e.message }, { status: 404 });
    throw e;
  }
}
