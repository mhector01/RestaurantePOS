import { getBusiness, getRestaurant } from "@/lib/tenant";
import { DevicePairing } from "@/components/offline/DevicePairing";

export const dynamic = "force-dynamic";

// Emparejar ESTE navegador como aparato sin conexión, con el código de Ajustes → Sin conexión.
export default async function AparatoPage() {
  const [restaurant, business] = await Promise.all([getRestaurant(), getBusiness()]);
  return <DevicePairing business={business.name} enabled={restaurant?.offlineMode ?? false} />;
}
