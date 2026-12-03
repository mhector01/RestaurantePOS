import { OfflineScreen } from "@/components/offline/OfflineScreen";

// Pantalla que el service worker del aparato muestra cuando no hay internet.
// Se guarda en el aparato y se abre sin servidor: todo lo que muestra sale de IndexedDB.
// No debe llamar acciones del servidor ni usar next/image (no funcionan sin conexión).
export default function SinConexionPage() {
  return <OfflineScreen />;
}
