// Cotización de un evento en PDF, armada en el navegador (jsPDF) para descargarla o compartirla por
// WhatsApp. Tamaño carta. Solo navegador: usa canvas para pasar el logo (WebP) a PNG.
import { formatMoney } from "@/lib/config";
import { lineTotal } from "@/lib/events";

export interface QuoteData {
  business: { name: string; address: string; taxId: string; phone: string; logo: string | null };
  number: number;
  issued: string; // "5 dic 2026"
  type: string;
  title: string;
  customerName: string;
  customerPhone: string;
  when: string; // "mié 24 dic 2026, 6:00 p. m."
  guests: number | null;
  place: string;
  notes: string;
  terms: string;
  items: { name: string; quantity: number; unitPrice: number }[];
  total: number;
  paid: number;
}

const M = 48; // margen
const INK: [number, number, number] = [30, 34, 45];
const MUTED: [number, number, number] = [110, 116, 130];
const LINE: [number, number, number] = [215, 219, 226];
const FILL: [number, number, number] = [242, 244, 247];

const qty = (n: number) => (Number.isInteger(n) ? String(n) : n.toLocaleString("es-HN", { maximumFractionDigits: 2 }));

/** Logo como PNG (jsPDF no lee WebP), escalado a lo que ocupa en la hoja. */
async function logoPng(url: string): Promise<{ data: string; w: number; h: number } | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const bmp = await createImageBitmap(await res.blob());
    const scale = Math.min(1, 300 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return { data: canvas.toDataURL("image/png"), w: bmp.width, h: bmp.height };
  } catch {
    return null;
  }
}

/** "Cotizacion-12-Genesis-Cerrato.pdf" (sin tildes ni espacios, para WhatsApp y el celular). */
export function quoteFileName(d: Pick<QuoteData, "number" | "customerName">) {
  const who = d.customerName
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return `Cotizacion-${d.number}${who ? `-${who}` : ""}.pdf`;
}

export async function buildQuotePdf(d: QuoteData): Promise<Blob> {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "letter" });
  const W = doc.internal.pageSize.getWidth();
  const H = doc.internal.pageSize.getHeight();
  const right = W - M;
  let y = M;

  const text = (s: string, x: number, yy: number, o: { size?: number; bold?: boolean; color?: [number, number, number]; align?: "left" | "right" | "center" } = {}) => {
    doc.setFont("helvetica", o.bold ? "bold" : "normal");
    doc.setFontSize(o.size ?? 10);
    doc.setTextColor(...(o.color ?? INK));
    doc.text(s, x, yy, { align: o.align ?? "left" });
  };
  const wrap = (s: string, width: number, size = 10) => {
    doc.setFontSize(size);
    return doc.splitTextToSize(s, width) as string[];
  };
  const rule = (yy: number) => {
    doc.setDrawColor(...LINE);
    doc.setLineWidth(0.8);
    doc.line(M, yy, right, yy);
  };
  /** Pasa a otra hoja si lo que sigue no cabe. */
  const room = (needed: number) => {
    if (y + needed <= H - M - 20) return false;
    doc.addPage();
    y = M;
    return true;
  };

  // --- Encabezado: logo y datos del negocio a la izquierda, número de cotización a la derecha
  let textX = M;
  const logo = d.business.logo ? await logoPng(d.business.logo) : null;
  if (logo) {
    const box = 64;
    const s = Math.min(box / logo.w, box / logo.h);
    doc.addImage(logo.data, "PNG", M, y, logo.w * s, logo.h * s);
    textX = M + logo.w * s + 14;
  }
  text(d.business.name, textX, y + 14, { size: 15, bold: true });
  const info = [d.business.address, [d.business.taxId && `RTN ${d.business.taxId}`, d.business.phone && `Tel. ${d.business.phone}`].filter(Boolean).join("   ")].filter(Boolean);
  let iy = y + 30;
  for (const line of info) for (const l of wrap(line, right - 170 - textX, 9)) {
    text(l, textX, iy, { size: 9, color: MUTED });
    iy += 12;
  }
  text("COTIZACIÓN", right, y + 14, { size: 16, bold: true, align: "right" });
  text(`No. ${d.number}`, right, y + 30, { size: 10, color: MUTED, align: "right" });
  text(`Fecha: ${d.issued}`, right, y + 43, { size: 10, color: MUTED, align: "right" });
  y = Math.max(y + (logo ? 64 : 44), iy) + 14;
  rule(y);
  y += 22;

  // --- Cliente y evento, en dos columnas
  const col2 = M + (right - M) / 2 + 10;
  const field = (label: string, value: string, x: number, yy: number, width: number) => {
    text(label.toUpperCase(), x, yy, { size: 7.5, bold: true, color: MUTED });
    const lines = wrap(value || "—", width, 10.5);
    lines.forEach((l, i) => text(l, x, yy + 13 + i * 13, { size: 10.5 }));
    return 13 + lines.length * 13;
  };
  const half = (right - M) / 2 - 10;
  const pairs: [string, string, string, string][] = [
    ["Cliente", d.customerName, "Teléfono", d.customerPhone],
    ["Evento", d.title ? `${d.type} · ${d.title}` : d.type, "Fecha del evento", d.when],
  ];
  if (d.guests || d.place) pairs.push(["Personas", d.guests ? String(d.guests) : "", "Lugar", d.place]);
  for (const [l1, v1, l2, v2] of pairs) {
    const h = Math.max(field(l1, v1, M, y, half), field(l2, v2, col2, y, half));
    y += h + 10;
  }
  y += 6;

  // --- Detalle
  const cQty = right - 210;
  const cPrice = right - 95;
  const descW = cQty - 40 - (M + 8);
  const header = () => {
    doc.setFillColor(...FILL);
    doc.rect(M, y, right - M, 22, "F");
    text("Descripción", M + 8, y + 14.5, { size: 9, bold: true, color: MUTED });
    text("Cantidad", cQty, y + 14.5, { size: 9, bold: true, color: MUTED, align: "right" });
    text("Precio unitario", cPrice, y + 14.5, { size: 9, bold: true, color: MUTED, align: "right" });
    text("Total", right - 8, y + 14.5, { size: 9, bold: true, color: MUTED, align: "right" });
    y += 22;
  };
  header();
  for (const it of d.items) {
    const lines = wrap(it.name, descW, 10.5);
    const h = 10 + lines.length * 13;
    if (room(h)) header();
    lines.forEach((l, i) => text(l, M + 8, y + 16 + i * 13, { size: 10.5 }));
    text(qty(it.quantity), cQty, y + 16, { size: 10.5, align: "right" });
    text(formatMoney(it.unitPrice), cPrice, y + 16, { size: 10.5, align: "right" });
    text(formatMoney(lineTotal(it)), right - 8, y + 16, { size: 10.5, align: "right" });
    y += h;
    rule(y);
  }

  // --- Totales
  y += 8;
  const totals: [string, string, boolean][] = [["Total", formatMoney(d.total), true]];
  if (d.guests && d.guests > 0) totals.push([`Por persona (${d.guests})`, formatMoney(d.total / d.guests), false]);
  if (d.paid > 0) {
    totals.push(["Anticipos recibidos", formatMoney(d.paid), false]);
    totals.push(["Saldo pendiente", formatMoney(Math.max(0, d.total - d.paid)), true]);
  }
  room(totals.length * 20 + 10);
  for (const [label, value, strong] of totals) {
    y += strong ? 20 : 17;
    text(label, cPrice, y, { size: strong ? 12 : 10, bold: strong, color: strong ? INK : MUTED, align: "right" });
    text(value, right - 8, y, { size: strong ? 12 : 10, bold: strong, align: "right" });
  }
  y += 24;

  // --- Notas y condiciones
  const block = (title: string, body: string) => {
    if (!body.trim()) return;
    const lines = body
      .trim()
      .split(/\r?\n/)
      .flatMap((p) => (p.trim() ? wrap(p, right - M, 9.5) : [""]));
    room(30);
    text(title.toUpperCase(), M, y, { size: 7.5, bold: true, color: MUTED });
    y += 14;
    for (const l of lines) {
      if (room(13)) y += 0;
      text(l, M, y, { size: 9.5 });
      y += 13;
    }
    y += 12;
  };
  block("Notas", d.notes);
  block("Condiciones", d.terms);

  // --- Pie con número de página
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    doc.setPage(p);
    text(`${d.business.name} · Cotización No. ${d.number}`, M, H - 28, { size: 8, color: MUTED });
    text(`Página ${p} de ${pages}`, right, H - 28, { size: 8, color: MUTED, align: "right" });
  }

  return doc.output("blob");
}

/** Número para wa.me: 8 dígitos de Honduras → con 504 delante. Null si no parece un número. */
export function whatsappNumber(phone: string) {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 8) return `504${digits}`;
  if (digits.length >= 10 && digits.length <= 15) return digits;
  return null;
}

// ---------------------------------------------------------------------------
// Comprobante de pago de un anticipo (no es factura)
// ---------------------------------------------------------------------------

export interface ReceiptData {
  business: QuoteData["business"];
  number: number | null; // comprobante
  received: string; // "5 de diciembre de 2026, 1:25 p. m."
  eventNumber: number;
  eventLabel: string; // "Encargo · Pedido navideño"
  eventWhen: string;
  customerName: string;
  customerPhone: string;
  amount: number;
  method: string; // "Transferencia"
  reference: string;
  receivedBy: string;
  total: number;
  paidToDate: number; // con este anticipo
  balance: number;
  voided: string | null; // motivo si se anuló
}

export function receiptFileName(d: Pick<ReceiptData, "number" | "customerName">) {
  return quoteFileName({ number: d.number ?? 0, customerName: d.customerName }).replace(/^Cotizacion-/, "Comprobante-");
}

export async function buildReceiptPdf(d: ReceiptData): Promise<Blob> {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "letter" });
  const W = doc.internal.pageSize.getWidth();
  const right = W - M;
  let y = M;
  const text = (s: string, x: number, yy: number, o: { size?: number; bold?: boolean; color?: [number, number, number]; align?: "left" | "right" | "center" } = {}) => {
    doc.setFont("helvetica", o.bold ? "bold" : "normal");
    doc.setFontSize(o.size ?? 10);
    doc.setTextColor(...(o.color ?? INK));
    doc.text(s, x, yy, { align: o.align ?? "left" });
  };

  let textX = M;
  const logo = d.business.logo ? await logoPng(d.business.logo) : null;
  if (logo) {
    const s = Math.min(64 / logo.w, 64 / logo.h);
    doc.addImage(logo.data, "PNG", M, y, logo.w * s, logo.h * s);
    textX = M + logo.w * s + 14;
  }
  text(d.business.name, textX, y + 14, { size: 15, bold: true });
  const info = [d.business.address, [d.business.taxId && `RTN ${d.business.taxId}`, d.business.phone && `Tel. ${d.business.phone}`].filter(Boolean).join("   ")].filter(Boolean);
  let iy = y + 30;
  for (const line of info) {
    doc.setFontSize(9);
    for (const l of doc.splitTextToSize(line, right - 190 - textX) as string[]) {
      text(l, textX, iy, { size: 9, color: MUTED });
      iy += 12;
    }
  }
  text("COMPROBANTE DE PAGO", right, y + 14, { size: 14, bold: true, align: "right" });
  if (d.number) text(`No. ${d.number}`, right, y + 30, { size: 10, color: MUTED, align: "right" });
  text(d.received, right, y + 43, { size: 10, color: MUTED, align: "right" });
  y = Math.max(y + (logo ? 64 : 44), iy) + 14;
  doc.setDrawColor(...LINE);
  doc.setLineWidth(0.8);
  doc.line(M, y, right, y);
  y += 26;

  if (d.voided) {
    text(`ANULADO: ${d.voided}`, M, y, { size: 12, bold: true, color: [190, 40, 40] });
    y += 24;
  }

  text("Recibimos de", M, y, { size: 9, color: MUTED });
  text(d.customerName + (d.customerPhone ? `   ·   Tel. ${d.customerPhone}` : ""), M, y + 15, { size: 12, bold: true });
  y += 38;
  text("La cantidad de", M, y, { size: 9, color: MUTED });
  text(formatMoney(d.amount), M, y + 22, { size: 22, bold: true });
  text(`${d.method}${d.reference ? ` · Ref. ${d.reference}` : ""}`, M, y + 40, { size: 10, color: MUTED });
  y += 64;
  text("En concepto de", M, y, { size: 9, color: MUTED });
  doc.setFontSize(11);
  const concept = doc.splitTextToSize(`Anticipo de la cotización No. ${d.eventNumber}: ${d.eventLabel}, ${d.eventWhen}`.replace(/\.?$/, "."), right - M) as string[];
  concept.forEach((l, i) => text(l, M, y + 15 + i * 14, { size: 11 }));
  y += 15 + concept.length * 14 + 18;

  // Estado de cuenta del evento
  doc.setFillColor(...FILL);
  doc.rect(M, y, right - M, 70, "F");
  const cols = [
    ["Total del evento", formatMoney(d.total)],
    ["Pagado a la fecha", formatMoney(d.paidToDate)],
    ["Saldo pendiente", formatMoney(d.balance)],
  ];
  const cw = (right - M) / 3;
  cols.forEach(([label, value], i) => {
    text(label, M + 14 + i * cw, y + 26, { size: 9, color: MUTED });
    text(value, M + 14 + i * cw, y + 48, { size: 14, bold: true });
  });
  y += 100;

  text(`Recibió: ${d.receivedBy}`, M, y, { size: 10 });
  doc.setDrawColor(...MUTED);
  doc.line(right - 200, y + 40, right, y + 40);
  text("Firma", right - 100, y + 54, { size: 9, color: MUTED, align: "center" });
  y += 90;
  text("Este documento no es una factura. La factura se emite por el total del evento al cobrarlo.", M, y, { size: 9, color: MUTED });

  return doc.output("blob");
}
