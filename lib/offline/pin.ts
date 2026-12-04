// Validar un PIN sin conexión: mismo cálculo que hashPin de lib/pin.ts (sha256 de "pinKey:pin" en hex),
// con la Web Crypto del navegador. Necesita https o localhost.
export async function hashPinHex(pinKey: string, pin: string) {
  const data = new TextEncoder().encode(`${pinKey}:${pin}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
