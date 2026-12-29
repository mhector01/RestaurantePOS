// Formas de pago de un cobro: efectivo, tarjeta, transferencia o mixto (parte en efectivo y parte
// con tarjeta o transferencia), y cómo se reparte cada cobro entre ellas.

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface PaymentLike {
  amount: number; // consumo cobrado (lo facturado)
  tip: number; // propina voluntaria (aparte)
  method: string; // CASH, CARD, TRANSFER o MIXED
  cardAmount: number; // MIXED: lo que no fue en efectivo (consumo + propina)
  mixedWith?: string | null; // MIXED: CARD o TRANSFER
  prepaid?: number | null; // Cobro de un evento: parte del consumo ya pagada con anticipos
}

export interface Split {
  cash: number;
  card: number;
  transfer: number;
  tipCash: number;
  tipCard: number;
  tipTransfer: number;
  /** Parte de la venta pagada antes con anticipos de evento (no entra ahora a la caja). */
  prepaid: number;
}

const ZERO: Split = { cash: 0, card: 0, transfer: 0, tipCash: 0, tipCard: 0, tipTransfer: 0, prepaid: 0 };

/**
 * Reparte venta y propina entre efectivo, tarjeta y transferencia. En un pago mixto la propina se
 * reparte en la misma proporción que el total pagado. En el cobro de un evento, lo ya pagado con
 * anticipos va aparte (prepaid): ese dinero se contó en la caja cuando se recibió.
 */
export function paymentSplit(p: PaymentLike): Split {
  const prepaid = round2(Math.min(Math.max(p.prepaid ?? 0, 0), p.amount));
  const due = round2(p.amount - prepaid);
  const paid = due + p.tip;
  if (p.method === "CARD") return { ...ZERO, prepaid, card: due, tipCard: p.tip };
  if (p.method === "TRANSFER") return { ...ZERO, prepaid, transfer: due, tipTransfer: p.tip };
  if (p.method !== "MIXED" || paid <= 0) return { ...ZERO, prepaid, cash: due, tipCash: p.tip };
  const otherPaid = Math.min(Math.max(p.cardAmount, 0), paid);
  const tipOther = round2((p.tip * otherPaid) / paid);
  const other = round2(otherPaid - tipOther);
  const base = { ...ZERO, prepaid, cash: round2(due - other), tipCash: round2(p.tip - tipOther) };
  return p.mixedWith === "TRANSFER" ? { ...base, transfer: other, tipTransfer: tipOther } : { ...base, card: other, tipCard: tipOther };
}

/** "Efectivo L 300.00 · Tarjeta L 500.00" para tickets y listados. */
export function mixedDetail(
  p: { amount: number; tip?: number; cardAmount?: number; mixedWith?: string | null },
  money: (n: number) => string
) {
  const paid = p.amount + (p.tip ?? 0);
  const other = Math.min(p.cardAmount ?? 0, paid);
  return `Efectivo ${money(round2(paid - other))} · ${p.mixedWith === "TRANSFER" ? "Transferencia" : "Tarjeta"} ${money(other)}`;
}

/** Texto de la forma de pago para comprobantes y listados. */
export function paymentText(
  p: { method: string; amount: number; tip?: number; cardAmount?: number; mixedWith?: string | null; reference?: string | null },
  money: (n: number) => string,
  label: Record<string, string>
) {
  const base = p.method === "MIXED" ? mixedDetail(p, money) : (label[p.method] ?? p.method);
  return p.reference ? `${base} · Ref. ${p.reference}` : base;
}
