"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { CloudOff, Loader2, ShieldCheck, TriangleAlert } from "lucide-react";
import { forgetThisBrowser, isPairedHint } from "@/lib/offline/device";
import { DeviceGoneError, invoiceNumbersLeft, needsInvoices, prepareServiceWorker, syncCycle, type ReadyState } from "@/lib/offline/sync";
import { cn } from "@/lib/utils";
// Escucha desde el inicio el aviso de instalación del navegador (lo usa el botón de /aparato).
import "@/lib/offline/install";

const EVERY_MS = 60_000;

type AgentState =
  | { kind: "loading" }
  | { kind: "ready"; ready: ReadyState }
  | { kind: "offline"; since: string }
  | { kind: "error"; message: string };

/**
 * Montado en todas las pantallas del restaurante. En un navegador que no es aparato no hace nada
 * (solo lee una marca de localStorage). En un aparato emparejado mantiene al día la copia local
 * y muestra un indicador pequeño en las pantallas de servicio.
 *
 * `enabled` = el restaurante tiene el modo sin conexión encendido. Si se apagó, el aparato
 * quita su service worker (y su copia, si no le queda nada por subir).
 */
export function OfflineAgent({ enabled }: { enabled: boolean }) {
  const [state, setState] = useState<AgentState | null>(null);
  const pathname = usePathname();

  useEffect(() => {
    if (!isPairedHint()) return;
    // En la pantalla sin conexión la subida y la copia las lleva OfflineApp.
    if (window.location.pathname === "/sin-conexion") return;
    if (!enabled) {
      void forgetThisBrowser();
      return;
    }
    let alive = true;
    let swReady = false;

    const link = document.createElement("link");
    link.rel = "manifest";
    link.href = "/manifest.webmanifest";
    document.head.appendChild(link);

    const run = async () => {
      try {
        const ready = await syncCycle();
        if (!alive) return;
        setState({ kind: "ready", ready });
        if (!swReady) swReady = await prepareServiceWorker().catch(() => false);
      } catch (e) {
        if (!alive) return;
        if (e instanceof DeviceGoneError) {
          // Dado de baja o modo apagado: este navegador deja de ser aparato.
          await forgetThisBrowser();
          setState(null);
          return;
        }
        if (e instanceof TypeError) {
          // fetch sin respuesta: no hay conexión con el servidor
          setState((prev) => (prev?.kind === "offline" ? prev : { kind: "offline", since: new Date().toISOString() }));
        } else {
          setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
      }
    };

    void run();
    const timer = setInterval(run, EVERY_MS);
    window.addEventListener("online", run);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("online", run);
      link.remove();
    };
  }, [enabled]);

  // Solo en las pantallas de servicio (en el panel ya está Ajustes → Sin conexión).
  if (!state || pathname.startsWith("/admin") || pathname === "/aparato" || pathname === "/sin-conexion") return null;
  return <StatusPill state={state} />;
}

function StatusPill({ state }: { state: AgentState }) {
  let icon = <Loader2 className="size-3.5 animate-spin" />;
  let text = "Preparando sin conexión…";
  let title = "";
  let tone = "text-ink-300";
  if (state.kind === "ready") {
    const s = state.ready.snapshot;
    const left = invoiceNumbersLeft(s.invoiceBlocks);
    if (needsInvoices(s) && left === 0) {
      icon = <TriangleAlert className="size-3.5" />;
      text = "Sin facturas apartadas";
      title = state.ready.blockError ?? "No hay números de factura para trabajar sin conexión.";
      tone = "text-amber-300";
    } else {
      icon = <ShieldCheck className="size-3.5" />;
      text = "Listo sin conexión";
      title = `Copia del ${new Date(s.fetchedAt).toLocaleTimeString("es-HN", { timeStyle: "short" })}`;
      if (needsInvoices(s)) title += ` · ${left} facturas apartadas`;
      tone = "text-emerald-300";
    }
  } else if (state.kind === "offline") {
    icon = <CloudOff className="size-3.5" />;
    text = "Sin conexión";
    tone = "text-amber-300";
  } else if (state.kind === "error") {
    icon = <TriangleAlert className="size-3.5" />;
    text = "Sin conexión: error";
    title = state.message;
    tone = "text-red-300";
  }
  return (
    <Link
      href="/aparato"
      title={title || text}
      className={cn(
        "fixed left-2 bottom-2 z-40 print:hidden inline-flex items-center gap-1.5 rounded-full border border-white/10",
        "bg-background/90 backdrop-blur px-2.5 py-1 text-[11px] font-medium shadow-sm hover:bg-muted transition-colors",
        tone,
      )}
    >
      {icon}
      {text}
    </Link>
  );
}
