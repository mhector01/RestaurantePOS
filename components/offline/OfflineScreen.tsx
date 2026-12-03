"use client";

import { useCallback, useEffect, useState } from "react";
import { CloudOff, Loader2, RefreshCw, ShieldCheck, Wifi } from "lucide-react";
import { getStoredSnapshot, isPairedHint, pendingOperations, type StoredSnapshot } from "@/lib/offline/device";
import { invoiceNumbersLeft, needsInvoices } from "@/lib/offline/sync";
import { Button } from "@/components/ui/button";

const CHECK_EVERY_MS = 10_000;

/** Vuelve a la pantalla de donde se vino (solo rutas de este sitio). */
function backTarget() {
  const from = new URLSearchParams(window.location.search).get("desde") ?? "/";
  return from.startsWith("/") && !from.startsWith("//") && !from.startsWith("/sin-conexion") ? from : "/";
}

/** ¿Responde el servidor? (una petición pequeña que el service worker nunca guarda). */
async function serverReachable() {
  try {
    const res = await fetch(`/api/sync/snapshot?ping=${Date.now()}`, { method: "HEAD", cache: "no-store" });
    return res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Fase 2, despliegue 1: avisa que no hay conexión, muestra qué tiene guardado el aparato y vuelve
 * solo al sistema cuando regresa el internet. La pantalla para seguir atendiendo llega en el despliegue 3.
 */
export function OfflineScreen() {
  const [snapshot, setSnapshot] = useState<StoredSnapshot | null | undefined>(undefined);
  const [pending, setPending] = useState(0);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    const stored = isPairedHint() ? getStoredSnapshot() : Promise.resolve(undefined);
    void stored.then((s) => setSnapshot(s ?? null)).catch(() => setSnapshot(null));
    void pendingOperations().then(setPending).catch(() => {});
  }, []);

  const check = useCallback(async () => {
    setChecking(true);
    if (await serverReachable()) window.location.replace(backTarget());
    else setChecking(false);
  }, []);

  useEffect(() => {
    const timer = setInterval(check, CHECK_EVERY_MS);
    window.addEventListener("online", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", check);
    };
  }, [check]);

  const left = snapshot ? invoiceNumbersLeft(snapshot.invoiceBlocks) : 0;

  return (
    <div className="min-h-dvh bg-ink-950 grid place-items-center p-4">
      <div className="bg-card border w-full max-w-md rounded-3xl p-8 shadow-2xl shadow-black/40 space-y-5">
        <div className="flex items-center gap-3">
          <span className="size-12 rounded-full bg-amber-500/15 text-amber-300 grid place-items-center shrink-0">
            <CloudOff className="size-6" />
          </span>
          <div>
            <h1 className="text-xl font-semibold">Sin conexión</h1>
            <p className="text-sm text-muted-foreground">No hay internet o el servidor no responde.</p>
          </div>
        </div>

        {snapshot === undefined ? (
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        ) : snapshot ? (
          <div className="rounded-xl border p-4 space-y-1.5 text-sm">
            <p className="flex items-center gap-2 font-medium text-emerald-300">
              <ShieldCheck className="size-4" /> {snapshot.catalog.business.name}: datos guardados
            </p>
            <p className="text-muted-foreground">
              Copia del {new Date(snapshot.fetchedAt).toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" })} ·{" "}
              {snapshot.openOrders.length} cuentas abiertas
              {needsInvoices(snapshot) ? ` · ${left} facturas apartadas` : ""}
            </p>
            {pending > 0 && <p className="text-amber-300">{pending} cambios por subir</p>}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Este navegador no tiene datos guardados para trabajar sin conexión.</p>
        )}

        <p className="text-sm text-muted-foreground">
          Mientras tanto, anota los pedidos y cobros en papel. Esta pantalla vuelve sola al sistema en cuanto regrese el internet.
        </p>

        <Button className="h-12 w-full rounded-xl" onClick={check} disabled={checking}>
          {checking ? <Loader2 className="animate-spin" /> : <RefreshCw />} Reintentar
        </Button>
        <p className="text-xs text-muted-foreground flex items-center gap-1.5 justify-center">
          <Wifi className="size-3.5" /> Revisa el router o el cable de internet.
        </p>
      </div>
    </div>
  );
}
