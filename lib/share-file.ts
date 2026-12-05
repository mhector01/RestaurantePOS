// Descargar o compartir un archivo hecho en el navegador (PDF de cotización o comprobante).
import { whatsappNumber } from "@/lib/quote-pdf";

export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * En el celular abre el menú de compartir con el archivo (WhatsApp, correo…). En la computadora lo
 * descarga y abre el chat de WhatsApp del cliente con un saludo. Devuelve qué pasó.
 */
export async function shareWithCustomer(blob: Blob, name: string, opts: { title: string; phone: string; text: string }) {
  const file = new File([blob], name, { type: blob.type || "application/pdf" });
  if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: opts.title });
      return "shared" as const;
    } catch (e) {
      return (e as Error).name === "AbortError" ? ("cancelled" as const) : ("error" as const);
    }
  }
  downloadBlob(blob, name);
  const number = whatsappNumber(opts.phone);
  window.open(`https://wa.me/${number ?? ""}?text=${encodeURIComponent(opts.text)}`, "_blank", "noopener");
  return "downloaded" as const;
}
