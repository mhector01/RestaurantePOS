import Link from "next/link";
import { CalendarDays } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Lo que se ve en Eventos mientras el módulo está apagado. */
export function EventsOff() {
  return (
    <div className="rounded-2xl border border-dashed p-8 text-center max-w-xl mx-auto">
      <CalendarDays className="size-10 mx-auto text-muted-foreground" />
      <h1 className="text-xl font-semibold mt-3">Eventos y encargos</h1>
      <p className="text-sm text-muted-foreground mt-2">
        Cotizaciones para graduaciones, bautizos, cenas navideñas y pedidos por encargo, con anticipos y saldo pendiente. Está apagado
        para este restaurante.
      </p>
      <Button asChild className="mt-5 h-11 rounded-xl">
        <Link href="/admin/ajustes/eventos">Encender en Ajustes</Link>
      </Button>
    </div>
  );
}
