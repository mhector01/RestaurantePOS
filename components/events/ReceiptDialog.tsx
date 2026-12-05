"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { FileDown, Loader2, Printer, Send } from "lucide-react";
import { formatMoney } from "@/lib/config";
import { formatRtn } from "@/lib/fiscal";
import { printWhenReady } from "@/lib/print";
import { buildReceiptPdf, receiptFileName, type ReceiptData } from "@/lib/quote-pdf";
import { downloadBlob, shareWithCustomer } from "@/lib/share-file";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

/** Comprobante de pago de un anticipo: imprimir el ticket, bajar el PDF o mandarlo al cliente. */
export function ReceiptDialog({ data, onClose }: { data: ReceiptData | null; onClose: () => void }) {
  const [busy, setBusy] = useState<"pdf" | "send" | null>(null);
  const [printing, setPrinting] = useState(false);

  const make = async (d: ReceiptData) => {
    try {
      return await buildReceiptPdf(d);
    } catch (e) {
      console.error(e);
      toast.error("No se pudo armar el PDF");
      return null;
    }
  };

  const onPrint = async () => {
    setPrinting(true);
    await printWhenReady();
    setPrinting(false);
  };

  const onDownload = async () => {
    if (!data) return;
    setBusy("pdf");
    const blob = await make(data);
    setBusy(null);
    if (blob) downloadBlob(blob, receiptFileName(data));
  };

  const onSend = async () => {
    if (!data) return;
    setBusy("send");
    const blob = await make(data);
    setBusy(null);
    if (!blob) return;
    const res = await shareWithCustomer(blob, receiptFileName(data), {
      title: `Comprobante de pago${data.number ? ` No. ${data.number}` : ""}`,
      phone: data.customerPhone,
      text: `Hola ${data.customerName.split(" ")[0]}, le compartimos el comprobante de su anticipo de ${formatMoney(data.amount)} para la cotización No. ${data.eventNumber}. Saldo pendiente: ${formatMoney(data.balance)}.`,
    });
    if (res === "downloaded") toast.info("Se descargó el PDF: adjúntalo en el chat de WhatsApp");
    if (res === "error") toast.error("No se pudo compartir");
  };

  return (
    <>
      <Dialog open={!!data} onOpenChange={(v) => !v && onClose()}>
        <DialogContent className="sm:max-w-md rounded-3xl">
          {data && (
            <>
              <DialogHeader>
                <DialogTitle>Comprobante de pago{data.number ? ` #${data.number}` : ""}</DialogTitle>
                <DialogDescription>
                  {formatMoney(data.amount)} · {data.method} · {data.customerName}
                  {data.voided ? " · anulado" : ""}
                </DialogDescription>
              </DialogHeader>
              <div className="grid grid-cols-3 gap-2 text-center text-sm tabular rounded-xl bg-muted/40 p-3">
                <div>
                  <p className="text-xs text-muted-foreground">Total</p>
                  <p className="font-semibold">{formatMoney(data.total)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Pagado</p>
                  <p className="font-semibold">{formatMoney(data.paidToDate)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Saldo</p>
                  <p className="font-semibold">{formatMoney(data.balance)}</p>
                </div>
              </div>
              <div className="grid grid-cols-3 gap-2">
                <Button variant="outline" onClick={onPrint} disabled={printing} className="h-12 rounded-xl flex-col gap-0.5 text-xs">
                  {printing ? <Loader2 className="animate-spin" /> : <Printer />} Imprimir
                </Button>
                <Button variant="outline" onClick={onDownload} disabled={!!busy} className="h-12 rounded-xl flex-col gap-0.5 text-xs">
                  {busy === "pdf" ? <Loader2 className="animate-spin" /> : <FileDown />} PDF
                </Button>
                <Button onClick={onSend} disabled={!!busy} className="h-12 rounded-xl flex-col gap-0.5 text-xs">
                  {busy === "send" ? <Loader2 className="animate-spin" /> : <Send />} Enviar
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">No es factura: la factura se emite por el total al cobrar el evento.</p>
            </>
          )}
        </DialogContent>
      </Dialog>
      {data && <ReceiptTicket d={data} />}
    </>
  );
}

const Row = ({ label, value, bold }: { label: string; value: string; bold?: boolean }) => (
  <div className={bold ? "flex justify-between font-bold text-sm" : "flex justify-between"}>
    <span>{label}</span>
    <span>{value}</span>
  </div>
);

/** Ticket de 80 mm (solo aparece al imprimir). */
function ReceiptTicket({ d }: { d: ReceiptData }) {
  if (typeof document === "undefined") return null;
  const b = d.business;
  return createPortal(
    <div className="print-area hidden print:block bg-white text-black font-mono text-[11px] leading-snug">
      <div className="text-center pb-2 mb-2 border-b border-dashed border-black">
        {b.logo && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={b.logo} alt="" className="ticket-logo mx-auto mb-1.5 max-h-20 max-w-[70%] object-contain" />
        )}
        <p className="text-sm font-bold uppercase">{b.name}</p>
        {b.taxId && <p>RTN: {/^\d{14}$/.test(b.taxId) ? formatRtn(b.taxId) : b.taxId}</p>}
        {b.phone && <p>Tel. {b.phone}</p>}
      </div>
      <div className="text-center mb-2">
        <p className="text-sm font-bold">COMPROBANTE DE PAGO</p>
        {d.number && <p>No. {d.number}</p>}
        <p>{d.received}</p>
        {d.voided && <p className="font-bold">*** ANULADO ***</p>}
      </div>
      <div className="mb-2 space-y-0.5">
        <p>Cliente: {d.customerName}</p>
        {d.customerPhone && <p>Tel.: {d.customerPhone}</p>}
        <p>
          Cotización #{d.eventNumber}: {d.eventLabel}
        </p>
        <p>Fecha: {d.eventWhen}</p>
      </div>
      <div className="py-1.5 mb-2 border-y border-dashed border-black space-y-0.5">
        <Row label="ANTICIPO" value={formatMoney(d.amount)} bold />
        <p>
          {d.method}
          {d.reference ? ` · Ref. ${d.reference}` : ""}
        </p>
      </div>
      <div className="space-y-0.5 mb-2">
        <Row label="Total del evento" value={formatMoney(d.total)} />
        <Row label="Pagado a la fecha" value={formatMoney(d.paidToDate)} />
        <Row label="SALDO PENDIENTE" value={formatMoney(d.balance)} bold />
      </div>
      <p>Recibió: {d.receivedBy}</p>
      <p className="mt-6 text-center">______________________</p>
      <p className="text-center">Firma</p>
      <div className="text-center mt-3 pt-2 border-t border-dashed border-black">
        <p className="text-[9px]">Este documento no es una factura</p>
        <p className="text-[9px]">Ristemo · Sistema para restaurantes</p>
      </div>
    </div>,
    document.body
  );
}
