// COBRO DE UN EVENTO: la venta por el total de la cotización con UNA sola factura.
// Los anticipos ya entraron a la caja cuando se recibieron (comprobantes de pago): aquí se descuentan
// del total y solo se cobra el saldo. El pago guarda lo ya pagado en `prepaid`, así la venta cuenta
// completa en los reportes, pero el efectivo del turno solo suma el saldo.
// Corre dentro de la transacción de la acción (runOp): o queda todo, o nada.
import { normalizeRtn, type InvoiceView } from "@/lib/fiscal";
import { buildInvoiceLines, issueInvoice, type SoldItem } from "@/lib/invoicing";
import { OpError, type Tx } from "@/lib/ops/db";
import { recordSales } from "@/lib/sales";
import { consumeForSale } from "@/lib/stock";
import { lineTotal, round2 } from "@/lib/events";

export const EVENT_CHARGE_METHODS = ["CASH", "CARD", "TRANSFER"] as const;

export interface EventChargeInput {
  method: string;
  reference?: string;
  customer?: { name?: string; rtn?: string };
}

export interface EventChargeResult {
  paymentId: number;
  orderId: number;
  total: number;
  prepaid: number;
  balance: number;
  method: string;
  reference: string;
  createdAt: Date;
  lines: { name: string; quantity: number; price: number }[];
  invoice: InvoiceView | null;
  invoiceWarning?: string;
}

const isWhole = (q: number) => Math.abs(q - Math.round(q)) < 1e-9;
const fmtQty = (q: number) => String(round2(q));

/**
 * Arma y registra la venta del evento (ya bloqueado por quien llama).
 * `shiftId`: turno de caja donde entra el saldo (null con los turnos apagados).
 */
export async function chargeEventSale(
  tx: Tx,
  event: { id: number; number: number; customerName: string; customerPhone: string; total: number; paid: number },
  input: EventChargeInput,
  shiftId: number | null
): Promise<EventChargeResult> {
  const items = await tx.eventItem.findMany({ where: { eventId: event.id }, orderBy: { position: "asc" } });
  if (items.length === 0) throw new OpError("La cotización no tiene líneas para cobrar");
  const total = round2(items.reduce((s, i) => s + lineTotal(i), 0));
  if (Math.abs(total - event.total) > 0.01) throw new OpError("El total de la cotización cambió: recarga la página");
  const prepaid = round2(Math.min(event.paid, total));
  const balance = round2(total - prepaid);

  let method = input.method;
  if (balance > 0) {
    if (!(EVENT_CHARGE_METHODS as readonly string[]).includes(method)) throw new OpError("Elige cómo paga el saldo");
  } else method = "PREPAID"; // ya estaba pagado completo con anticipos
  const reference = method === "TRANSFER" || method === "CARD" ? String(input.reference ?? "").replace(/\s+/g, " ").trim().slice(0, 60) : "";

  const rtnRaw = String(input.customer?.rtn ?? "").trim();
  const rtn = rtnRaw ? normalizeRtn(rtnRaw) : null;
  if (rtnRaw && !rtn) throw new OpError("El RTN debe tener 14 dígitos");
  const customerName = String(input.customer?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 100) || event.customerName;

  // Cantidades con decimales (2.5 libras…): en la cuenta y la factura va 1 línea por el total, con el detalle
  const sold = items.map((i) => {
    const whole = isWhole(i.quantity);
    return {
      productId: i.productId,
      name: i.name,
      quantity: whole ? Math.round(i.quantity) : 1,
      price: whole ? i.unitPrice : lineTotal(i),
      detail: whole ? null : `${fmtQty(i.quantity)} × ${i.unitPrice.toFixed(2)}`,
      realQuantity: i.quantity,
    };
  });

  const counter = (await tx.table.findFirst({ where: { number: 0 } })) ?? (await tx.table.create({ data: { number: 0 } }));
  const order = await tx.order.create({
    data: {
      tableId: counter.id,
      status: "PAID",
      name: `Cotización #${event.number} · ${event.customerName}`.slice(0, 120),
      phone: event.customerPhone || null,
      // Solo las líneas que salieron de un plato del menú (las libres quedan en la factura y las ventas)
      items: {
        create: sold
          .filter((s) => s.productId)
          .map((s) => ({ productId: s.productId!, quantity: s.quantity, price: s.price })),
      },
    },
  });

  const soldItems: SoldItem[] = sold.map((s) => ({
    productId: s.productId ?? 0,
    name: s.name,
    quantity: s.quantity,
    price: s.price,
    detail: s.detail,
  }));
  // Líneas libres: sin plato del menú, llevan ISV 15 %
  const lines = await buildInvoiceLines(soldItems, tx);

  const createdAt = new Date();
  const payment = await tx.payment.create({
    data: { orderId: order.id, amount: total, method, reference, prepaid, shiftId, createdAt },
  });

  const consumed = sold.filter((s) => s.productId).map((s) => ({ productId: s.productId!, quantity: s.realQuantity }));
  await consumeForSale(order.id, consumed, `Evento · Cotización #${event.number} · ${event.customerName}`.slice(0, 200), tx, createdAt);
  await recordSales({ paymentId: payment.id, orderId: order.id, items: soldItems, lines, channel: "EVENTO", at: createdAt }, tx);
  const { invoice, warning } = await issueInvoice(
    // Con facturación activa, sin CAI se deshace toda la liquidación (los anticipos previos quedan intactos).
    { paymentId: payment.id, orderId: order.id, method, lines, customer: { name: customerName, rtn }, requireRange: true },
    tx
  );

  return {
    paymentId: payment.id,
    orderId: order.id,
    total,
    prepaid,
    balance,
    method,
    reference,
    createdAt,
    lines: sold.map((s) => ({ name: s.detail ? `${s.name} (${s.detail})` : s.name, quantity: s.quantity, price: s.price })),
    invoice,
    invoiceWarning: warning,
  };
}
