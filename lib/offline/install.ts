// Instalar Ristemo como app en un aparato emparejado (pantalla de inicio, sin barra del navegador).
// Chrome y Edge avisan con "beforeinstallprompt" apenas ven el manifiesto y el service worker,
// a veces antes de que se monte la pantalla que muestra el botón: por eso se escucha aquí, al cargar.

interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferred: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault(); // se instala desde el botón de /aparato, no con el aviso del navegador
    deferred = e as InstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    notify();
  });
}

export function canPromptInstall() {
  return deferred !== null;
}

export function onInstallChange(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Abre el aviso de instalación del navegador. true si la persona aceptó. */
export async function promptInstall() {
  const e = deferred;
  if (!e) return false;
  deferred = null;
  await e.prompt();
  const { outcome } = await e.userChoice;
  notify();
  return outcome === "accepted";
}

/** ¿Ya se está usando como app instalada? */
export function isInstalled() {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** iPhone o iPad (el iPad nuevo se presenta como Mac con pantalla táctil). */
export function isAppleMobile() {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

/**
 * Pide al navegador que no borre lo guardado aunque falte espacio (copia, cola y cobros sin subir).
 * Chrome lo concede casi siempre a una app instalada; si no, no pasa nada.
 */
export async function askPersistentStorage() {
  try {
    if (navigator.storage?.persisted && (await navigator.storage.persisted())) return true;
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
