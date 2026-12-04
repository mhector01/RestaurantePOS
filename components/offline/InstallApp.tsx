"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { CheckCircle2, Download, Share, SquarePlus } from "lucide-react";
import { canPromptInstall, isAppleMobile, isInstalled, onInstallChange, promptInstall } from "@/lib/offline/install";
import { Button } from "@/components/ui/button";

/** /aparato: instalar Ristemo como app en este aparato (o cómo hacerlo en iPhone/iPad). */
export function InstallApp() {
  const canPrompt = useSyncExternalStore(onInstallChange, canPromptInstall, () => false);
  const [env, setEnv] = useState<{ installed: boolean; apple: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const read = () => setEnv({ installed: isInstalled(), apple: isAppleMobile() });
    read();
    const mq = window.matchMedia("(display-mode: standalone)");
    mq.addEventListener("change", read);
    window.addEventListener("appinstalled", read);
    return () => {
      mq.removeEventListener("change", read);
      window.removeEventListener("appinstalled", read);
    };
  }, []);

  if (!env) return null;

  if (env.installed) {
    return (
      <p className="text-sm text-emerald-300 flex items-center gap-2">
        <CheckCircle2 className="size-4 shrink-0" /> Instalada como app en este aparato.
      </p>
    );
  }

  return (
    <div className="rounded-xl border p-4 space-y-2">
      <p className="font-medium flex items-center gap-2">
        <Download className="size-4 text-primary" /> Instalar como app
      </p>
      <p className="text-sm text-muted-foreground">
        Queda un ícono de Ristemo en la pantalla de inicio y se abre sin la barra del navegador. Así es más difícil cerrarla por
        error y el aparato cuida mejor lo guardado.
      </p>
      {canPrompt ? (
        <Button
          className="h-11 rounded-xl w-full"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            await promptInstall();
            setBusy(false);
          }}
        >
          <Download /> Instalar en este aparato
        </Button>
      ) : env.apple ? (
        <ol className="text-sm space-y-1.5 list-decimal pl-5">
          <li>
            Abre esta página en <span className="font-medium">Safari</span>.
          </li>
          <li className="flex-wrap">
            Toca <Share className="inline size-4 align-text-bottom" /> <span className="font-medium">Compartir</span>.
          </li>
          <li>
            Elige <SquarePlus className="inline size-4 align-text-bottom" /> <span className="font-medium">Agregar a inicio</span>{" "}
            y luego <span className="font-medium">Agregar</span>.
          </li>
        </ol>
      ) : (
        <p className="text-sm">
          En el menú del navegador (⋮), elige <span className="font-medium">Instalar app</span> o{" "}
          <span className="font-medium">Agregar a la pantalla de inicio</span>. Si no aparece, usa Chrome o Edge.
        </p>
      )}
    </div>
  );
}
