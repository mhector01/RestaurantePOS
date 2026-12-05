"use client";

import { useState } from "react";
import { toast } from "sonner";
import { FileDown, Loader2, Send } from "lucide-react";
import { buildQuotePdf, quoteFileName, whatsappNumber, type QuoteData } from "@/lib/quote-pdf";
import { Button } from "@/components/ui/button";

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Descargar la cotización en PDF o mandarla al cliente (en el celular se comparte el PDF directo a WhatsApp). */
export function QuoteActions({ data }: { data: QuoteData }) {
  const [busy, setBusy] = useState<"pdf" | "send" | null>(null);
  const name = quoteFileName(data);

  const make = async () => {
    try {
      return await buildQuotePdf(data);
    } catch (e) {
      console.error(e);
      toast.error("No se pudo armar el PDF");
      return null;
    }
  };

  const onDownload = async () => {
    setBusy("pdf");
    const blob = await make();
    setBusy(null);
    if (blob) download(blob, name);
  };

  const onSend = async () => {
    setBusy("send");
    const blob = await make();
    setBusy(null);
    if (!blob) return;
    const file = new File([blob], name, { type: "application/pdf" });
    // Celular: el menú de compartir del teléfono (WhatsApp, correo…) con el PDF adjunto
    if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: `Cotización No. ${data.number}` });
      } catch (e) {
        if ((e as Error).name !== "AbortError") toast.error("No se pudo compartir");
      }
      return;
    }
    // Computadora: se descarga y se abre el chat del cliente en WhatsApp para adjuntarlo
    download(blob, name);
    const number = whatsappNumber(data.customerPhone);
    const text = `Hola ${data.customerName.split(" ")[0]}, le compartimos la cotización No. ${data.number} de ${data.business.name}.`;
    window.open(`https://wa.me/${number ?? ""}?text=${encodeURIComponent(text)}`, "_blank", "noopener");
    toast.info("Se descargó el PDF: adjúntalo en el chat de WhatsApp");
  };

  return (
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" onClick={onDownload} disabled={!!busy} className="h-11 rounded-xl">
        {busy === "pdf" ? <Loader2 className="animate-spin" /> : <FileDown />} PDF
      </Button>
      <Button variant="outline" onClick={onSend} disabled={!!busy} className="h-11 rounded-xl">
        {busy === "send" ? <Loader2 className="animate-spin" /> : <Send />} Enviar al cliente
      </Button>
    </div>
  );
}
