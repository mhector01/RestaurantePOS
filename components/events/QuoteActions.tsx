"use client";

import { useState } from "react";
import { toast } from "sonner";
import { FileDown, Loader2, Send } from "lucide-react";
import { buildQuotePdf, quoteFileName, type QuoteData } from "@/lib/quote-pdf";
import { downloadBlob, shareWithCustomer } from "@/lib/share-file";
import { Button } from "@/components/ui/button";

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
    if (blob) downloadBlob(blob, name);
  };

  const onSend = async () => {
    setBusy("send");
    const blob = await make();
    setBusy(null);
    if (!blob) return;
    const res = await shareWithCustomer(blob, name, {
      title: `Cotización No. ${data.number}`,
      phone: data.customerPhone,
      text: `Hola ${data.customerName.split(" ")[0]}, le compartimos la cotización No. ${data.number} de ${data.business.name}.`,
    });
    if (res === "downloaded") toast.info("Se descargó el PDF: adjúntalo en el chat de WhatsApp");
    if (res === "error") toast.error("No se pudo compartir");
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
