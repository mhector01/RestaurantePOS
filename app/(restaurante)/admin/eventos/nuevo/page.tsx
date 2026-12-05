import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { getRestaurant } from "@/lib/tenant";
import { isoDay } from "@/lib/period";
import { menuProducts } from "@/lib/events-server";
import { PageHeader } from "@/components/admin/AdminNav";
import { EventEditor } from "@/components/events/EventEditor";
import { EventsOff } from "@/components/events/EventsOff";

export const dynamic = "force-dynamic";

export default async function NuevoEventoPage() {
  const restaurant = await getRestaurant();
  if (!restaurant?.eventsEnabled) return <EventsOff />;
  const products = await menuProducts();
  return (
    <>
      <Link href="/admin/eventos" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-3">
        <ArrowLeft className="size-4" /> Eventos
      </Link>
      <PageHeader title="Nueva cotización" description="Datos del cliente, fecha y lo que se va a servir." />
      <div className="max-w-3xl">
        <EventEditor types={restaurant.eventTypes} products={products} defaultDay={isoDay(new Date())} />
      </div>
    </>
  );
}
