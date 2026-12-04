"use client";

import { useCallback, useEffect, useState } from "react";
import { CloudOff, Loader2, RefreshCw, ShieldCheck, Wifi } from "lucide-react";
import { getStoredDevice, getStoredSnapshot, isPairedHint, pendingOperations, type StoredSnapshot } from "@/lib/offline/device";
import type { LocalState } from "@/lib/offline/local-ops";
import type { LocalPayment } from "@/lib/offline/local-charge";
import { loadLocalState, loadPayments, resetFromSnapshot } from "@/lib/offline/queue";
import { invoiceNumbersLeft, needsInvoices } from "@/lib/offline/sync";
import { OfflineApp } from "./OfflineApp";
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

type Loaded =
  | { kind: "loading" }
  | { kind: "app"; snapshot: StoredSnapshot; state: LocalState; pending: number; payments: LocalPayment[] }
  | { kind: "notice"; snapshot: StoredSnapshot | null; pending: number; notCashier: boolean };

/** Lo guardado en el aparato. Solo una caja emparejada con copia puede seguir atendiendo. */
async function loadDevice(): Promise<Loaded> {
  if (!isPairedHint()) return { kind: "notice", snapshot: null, pending: 0, notCashier: false };
  const [device, snapshot, pending] = await Promise.all([getStoredDevice(), getStoredSnapshot(), pendingOperations()]);
  if (!device || !snapshot) return { kind: "notice", snapshot: snapshot ?? null, pending, notCashier: false };
  if (device.device.kind !== "CAJA") return { kind: "notice", snapshot, pending, notCashier: true };
  if (pending === 0) await resetFromSnapshot(snapshot);
  return { kind: "app", snapshot, state: await loadLocalState(), pending, payments: await loadPayments() };
}

/**
 * Sin internet. En una caja emparejada abre la pantalla para seguir atendiendo (OfflineApp); en
 * cualquier otro navegador avisa, muestra qué tiene guardado y vuelve solo al sistema cuando regresa el internet.
 */
export function OfflineScreen() {
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });

  useEffect(() => {
    void loadDevice()
      .then(setLoaded)
      .catch(() => setLoaded({ kind: "notice", snapshot: null, pending: 0, notCashier: false }));
  }, []);

  if (loaded.kind === "app") {
    return (
      <OfflineApp snapshot={loaded.snapshot} initialState={loaded.state} initialPending={loaded.pending} initialPayments={loaded.payments} />
    );
  }
  return <OfflineNotice loaded={loaded} />;
}

function OfflineNotice({ loaded }: { loaded: Exclude<Loaded, { kind: "app" }> }) {
  const snapshot = loaded.kind === "loading" ? undefined : loaded.snapshot;
  const pending = loaded.kind === "loading" ? 0 : loaded.pending;
  const notCashier = loaded.kind === "notice" && loaded.notCashier;
  const [checking, setChecking] = useState(false);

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
          {notCashier
            ? "Sin conexión, los pedidos se toman en la caja. Esta pantalla vuelve sola al sistema en cuanto regrese el internet."
            : "Mientras tanto, anota los pedidos y cobros en papel. Esta pantalla vuelve sola al sistema en cuanto regrese el internet."}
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
