"use client";

import { useRouter } from "next/navigation";
import { WifiOff } from "lucide-react";
import { setOfflineMode } from "@/app/platform-actions";
import { Button } from "@/components/ui/button";
import { ConfirmAction } from "@/components/pos/ConfirmAction";
import { cn } from "@/lib/utils";

interface Props {
  restaurantId: number;
  name: string;
  on: boolean;
  devices: number;
  pendingReview: number;
}

/** Plataforma: encender o apagar el modo sin conexión de un restaurante. */
export function OfflineModeAdmin({ restaurantId, name, on, devices, pendingReview }: Props) {
  const router = useRouter();
  return (
    <section className={cn("rounded-2xl border p-5 space-y-3", on ? "bg-card border-primary/40" : "bg-card")}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h2 className="font-semibold flex items-center gap-2">
            <WifiOff className="size-4 text-primary" /> Modo sin conexión
            <span
              className={cn(
                "text-xs font-semibold rounded-full px-2.5 py-1",
                on ? "bg-emerald-500/15 text-emerald-300" : "bg-accent text-muted-foreground"
              )}
            >
              {on ? "Encendido" : "Apagado"}
            </span>
          </h2>
          <p className="text-sm text-muted-foreground mt-1">
            {on
              ? `Sus cajas y tablets emparejadas pueden trabajar sin internet y sincronizar después. ${devices} aparato${devices === 1 ? "" : "s"} activo${devices === 1 ? "" : "s"}${pendingReview ? ` · ${pendingReview} operación${pendingReview === 1 ? "" : "es"} por revisar` : ""}.`
              : "Al encenderlo, el restaurante verá Ajustes → Sin conexión para emparejar sus aparatos. Mientras esté apagado, nada cambia para ellos."}
          </p>
        </div>
        <ConfirmAction
          title={on ? `¿Apagar el modo sin conexión de ${name}?` : `¿Encender el modo sin conexión de ${name}?`}
          description={
            on
              ? "Sus aparatos dejarán de sincronizar. Lo que tengan pendiente se subirá cuando se encienda de nuevo; no se borra nada."
              : "Podrán emparejar aparatos y apartar bloques de facturas. Confirma antes con el contador cómo se manejarán los bloques de facturas."
          }
          confirmLabel={on ? "Apagar" : "Encender"}
          destructive={on}
          successMessage={on ? "Modo sin conexión apagado" : "Modo sin conexión encendido"}
          action={async () => {
            const res = await setOfflineMode(restaurantId, !on);
            router.refresh();
            return res;
          }}
        >
          <Button variant={on ? "outline" : "default"} className="h-11 rounded-xl">
            {on ? "Apagar" : "Encender"}
          </Button>
        </ConfirmAction>
      </div>
    </section>
  );
}
