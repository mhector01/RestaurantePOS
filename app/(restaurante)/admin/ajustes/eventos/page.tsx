import { requireAdmin } from "@/lib/session";
import { getRestaurant } from "@/lib/tenant";
import { DEFAULT_EVENT_TYPES } from "@/lib/events";
import { OwnerOnly } from "@/components/settings/OwnerOnly";
import { EventSettings } from "@/components/settings/EventSettings";

export const dynamic = "force-dynamic";

export default async function EventosAjustesPage() {
  const me = await requireAdmin();
  if (me.role !== "OWNER") return <OwnerOnly what="cambiar los ajustes de eventos" />;
  const restaurant = await getRestaurant();
  return <EventSettings enabled={restaurant?.eventsEnabled ?? false} types={restaurant?.eventTypes ?? DEFAULT_EVENT_TYPES} quoteTerms={restaurant?.quoteTerms ?? ""} />;
}
