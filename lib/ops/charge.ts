// COBRO: cuenta completa o una parte, con descuento, propina, inventario, ventas y factura.
// Todo corre en UNA transacción (ver lib/ops/db.ts): o queda el cobro completo, o no queda nada.
// Antes de escribir se bloquean la mesa y la cuenta, así dos cajas no cobran lo mismo a la vez.
import { expandSoldLines, partsLabel } from "@/lib/combos";
import { resolveDiscount, tipRules, type ResolvedDiscount } from "@/lib/discount-server";
import type { DiscountInput } from "@/lib/discounts";
import { applyDiscountToLines, normalizeRtn } from "@/lib/fiscal";
import { buildInvoiceLines, issueInvoice, type SoldItem } from "@/lib/invoicing";
import { lockOrder, lockTable, OpError, type OpContext, type Tx } from "@/lib/ops/db";
import { shiftForCharge } from "@/lib/cash-server";
import { recordSales } from "@/lib/sales";
import { consumeForSale } from "@/lib/stock";
import { computeTip, type TipInput } from "@/lib/tips";

/** Datos del cliente para la factura (RTN opcional; sin él va a "Consumidor final"). */
export type InvoiceCustomer = { name?: string; rtn?: string } | undefined;

export interface PayExtra {
  /** Pago mixto: lo que no va en efectivo (consumo + propina). */
  cardAmount?: number | null;
  /** Pago mixto: la otra forma de pago (CARD o TRANSFER). */
  mixedWith?: string | null;
  /** Transferencia: número o referencia del comprobante. */
  reference?: string | null;
}

export interface ChargeInput {
  orderId: number;
  mesaId: number;
  method: string;
  /** Pago mixto (lo que no va en efectivo y con qué) o referencia de la transferencia. */
  extra?: PayExtra | null;
  customer?: InvoiceCustomer;
  discount?: DiscountInput | null;
  /** Propina voluntaria que aceptó el cliente (null = no quiso). */
  tip?: TipInput | null;
  /** Cuenta dividida: qué líneas y cuántas unidades. Sin esto se cobra la cuenta completa. */
  items?: { id: number; quantity: number }[] | null;
  /** Cobro que un aparato ya hizo sin conexión (lo aplica lib/sync/apply.ts). */
  device?: DeviceCharge;
}

/** Línea que cobró el aparato, tal como la tenía en su cuenta (precio del momento en que se pidió). */
export interface DeviceLine {
  productId: number;
  variant: string;
  price: number;
  quantity: number;
  parts?: { productId: number; quantity: number; slotName: string }[];
}

export interface DeviceCharge {
  deviceId: number;
  shiftId?: number | null;
  /** Cuándo cobró el aparato: es la fecha del pago, la venta y la factura. */
  at: Date;
  /** Id que el aparato le dio al pago (evita registrarlo dos veces). */
  paymentUid: string;
  lines: DeviceLine[];
  /** Número de su bloque con el que ya emitió (e imprimió) la factura. */
  invoice?: { blockId: number; sequence: number } | null;
  /** Encargado que autorizó el descuento en el aparato (validó su PIN sin conexión). */
  authorizedBy?: string | null;
  /** Lo que el aparato cobró (consumo con descuento, sin propina): si no cuadra, queda para revisión. */
  expectedAmount?: number | null;
}

const samePrice = (a: number, b: number) => Math.abs(a - b) < 0.005;

/**
 * Busca en la cuenta las líneas que cobró el aparato. Devuelve qué hay que descontar de cada línea,
 * si con eso la cuenta queda cobrada completa, o por qué no cuadra (otra caja la cobró, se quitaron productos…).
 */
async function matchDeviceLines(tx: Tx, orderId: number, lines: DeviceLine[]) {
  const items = await tx.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } });
  const left = new Map(items.map((i) => [i.id, i.quantity]));
  for (const line of lines) {
    let need = line.quantity;
    for (const item of items) {
      if (need <= 0) break;
      if (item.productId !== line.productId || item.variant !== (line.variant ?? "") || !samePrice(item.price, line.price)) continue;
      const take = Math.min(need, left.get(item.id) ?? 0);
      left.set(item.id, (left.get(item.id) ?? 0) - take);
      need -= take;
    }
    if (need > 0) return { conflict: "La cuenta ya no tiene todo lo que cobró el aparato (se cobró o cambió en otra caja)." };
  }
  const plan = items.map((i) => ({ itemId: i.id, before: i.quantity, after: left.get(i.id) ?? 0 }));
  return { plan, full: plan.every((p) => p.after === 0) };
}

/** Líneas del aparato con los nombres de los productos (para la factura, el ticket y los reportes). */
async function deviceChargedLines(tx: Tx, lines: DeviceLine[]): Promise<Charged[]> {
  if (lines.length === 0) throw new OpError("El cobro del aparato no trae productos.");
  const ids = new Set<number>();
  for (const l of lines) {
    if (!(l.quantity > 0) || !(l.price >= 0)) throw new OpError("Línea de cobro no válida.");
    ids.add(l.productId);
    l.parts?.forEach((p) => ids.add(p.productId));
  }
  const products = await tx.product.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } });
  const name = new Map(products.map((p) => [p.id, p.name]));
  if (name.size !== ids.size) throw new OpError("El cobro del aparato trae productos que ya no existen.");
  return lines.map((l, i) => ({
    itemId: i, // en un cobro del aparato, la "línea" es su posición (así llega también el descuento por producto)
    productId: l.productId,
    name: name.get(l.productId)!,
    quantity: l.quantity,
    price: l.price,
    parts: (l.parts ?? []).map((p) => ({ productId: p.productId, quantity: p.quantity, product: { name: name.get(p.productId)! } })),
    remaining: 0,
  }));
}

function cleanCustomer(customer: InvoiceCustomer) {
  if (!customer) return undefined;
  const rtnRaw = (customer.rtn ?? "").trim();
  const rtn = rtnRaw ? normalizeRtn(rtnRaw) : null;
  if (rtnRaw && !rtn) throw new OpError("RTN inválido");
  const name = (customer.name ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  return { rtn, name: name || undefined };
}

/** Texto que acompaña la salida de inventario por venta: "Mesa 4" o "Para llevar · Juan". */
function saleNote(order: { id: number; name: string | null; table: { number: number } }) {
  if (order.table.number === 0) return `Para llevar · ${order.name ?? `#${order.id}`}`;
  return `Mesa ${order.table.number}${order.name ? ` · ${order.name}` : ""}`;
}

/** Línea de la cuenta que se cobra en este pago. */
interface Charged {
  itemId: number;
  productId: number;
  name: string;
  quantity: number;
  price: number;
  parts: { productId: number; quantity: number; product: { name: string } }[];
  /** Cuenta dividida: unidades que quedan en la línea después de cobrar. */
  remaining: number;
}

/** Lo que se cobra, leído con la cuenta ya bloqueada (nadie más la puede cambiar mientras tanto). */
async function chargedLines(tx: Tx, orderId: number, items: ChargeInput["items"]): Promise<Charged[]> {
  const include = { product: true, parts: { include: { product: true } } } as const;
  if (!items) {
    const all = await tx.orderItem.findMany({ where: { orderId }, include, orderBy: { id: "asc" } });
    return all.map((i) => ({
      itemId: i.id,
      productId: i.productId,
      name: i.product.name,
      quantity: i.quantity,
      price: i.price,
      parts: i.parts,
      remaining: 0,
    }));
  }
  const charged: Charged[] = [];
  for (const req of items) {
    if (req.quantity <= 0) continue;
    const item = await tx.orderItem.findUnique({ where: { id: req.id }, include });
    if (!item || item.orderId !== orderId) continue;
    const qty = Math.min(req.quantity, item.quantity);
    charged.push({
      itemId: item.id,
      productId: item.productId,
      name: item.product.name,
      quantity: qty,
      price: item.price,
      parts: item.parts,
      remaining: item.quantity - qty,
    });
  }
  return charged;
}

/**
 * Cobra un pago (cuenta completa o una parte), con descuento opcional.
 * Primero se calcula y se valida todo (incluido el PIN del encargado); solo si todo está bien
 * se toca la cuenta, se registra el pago, se descuenta el inventario y se emite la factura.
 */
export async function charge(tx: Tx, ctx: OpContext, input: ChargeInput) {
  const device = input.device;
  let full = !input.items;
  const invoiceCustomer = cleanCustomer(input.customer);

  // Mismo orden de bloqueo en todas las operaciones (mesa → cuenta → rango CAI) para no trabarse entre sí
  await lockTable(tx, input.mesaId);
  if (!(await lockOrder(tx, input.orderId))) throw new OpError("La cuenta no existe.");
  const order = await tx.order.findUnique({ where: { id: input.orderId }, include: { table: true } });
  if (!order) throw new OpError("La cuenta no existe.");
  // Lo que no cuadra en un cobro del aparato: se registra igual (ya cobró e imprimió) y queda para revisión
  const conflicts: string[] = [];
  let plan: { itemId: number; before: number; after: number }[] | null = null;
  let charged: Charged[];
  if (device) {
    charged = await deviceChargedLines(tx, device.lines);
    if (order.status !== "OPEN") {
      conflicts.push("La cuenta ya estaba cobrada en el servidor cuando llegó este cobro.");
    } else {
      const m = await matchDeviceLines(tx, input.orderId, device.lines);
      if ("conflict" in m) conflicts.push(m.conflict!);
      else {
        plan = m.plan;
        full = m.full;
      }
    }
  } else {
    // Otra caja (o un doble toque) ya la cobró mientras tanto: no se cobra dos veces
    if (order.status !== "OPEN") throw new OpError("Esta cuenta ya fue cobrada.");
    charged = await chargedLines(tx, input.orderId, input.items);
  }
  if (charged.length === 0) {
    throw new OpError(full ? "La cuenta no tiene productos por cobrar" : "Selecciona lo que se va a cobrar");
  }

  const soldItems: SoldItem[] = charged.map((c) => ({
    productId: c.productId,
    name: c.name,
    quantity: c.quantity,
    price: c.price,
    detail: partsLabel(c.parts) || null,
    parts: c.parts,
  }));
  const lines = await buildInvoiceLines(soldItems, tx);

  let resolved: ResolvedDiscount | null = null;
  if (input.discount) {
    const r = await resolveDiscount(
      input.discount,
      lines.map((l, i) => ({ key: charged[i].itemId, name: charged[i].name, total: l.total })),
      device ? { preAuthorizedBy: device.authorizedBy ?? null } : undefined
    );
    if ("error" in r) throw new OpError(r.error);
    resolved = r;
  }
  const applied = resolved
    ? applyDiscountToLines(lines, resolved.perLine, resolved.record.label)
    : { discounted: lines, invoiceLines: lines, net: 0, gross: 0 };
  const gross = lines.reduce((s, l) => s + l.total, 0);
  const amount = Math.round((gross - applied.gross) * 100) / 100;
  // La propina va aparte: no es venta, no lleva ISV y no entra a los importes de la factura
  const tip = (await tipRules()).enabled ? computeTip(amount, input.tip) : 0;

  const method = ["CARD", "TRANSFER", "MIXED"].includes(input.method) ? input.method : "CASH";
  let cardAmount = 0;
  const mixedWith = method === "MIXED" && input.extra?.mixedWith === "TRANSFER" ? "TRANSFER" : "CARD";
  if (method === "MIXED") {
    const paid = Math.round((amount + tip) * 100) / 100;
    cardAmount = Math.round(Number(input.extra?.cardAmount ?? 0) * 100) / 100;
    if (!(cardAmount > 0) || cardAmount >= paid) {
      const what = mixedWith === "TRANSFER" ? "transferencia" : "tarjeta";
      throw new OpError(`En pago mixto, lo de ${what} debe ser más de 0 y menos de ${paid.toFixed(2)}`);
    }
  }
  // Referencia del comprobante de la transferencia (opcional)
  const usesTransfer = method === "TRANSFER" || (method === "MIXED" && mixedWith === "TRANSFER");
  const reference = usesTransfer ? String(input.extra?.reference ?? "").replace(/\s+/g, " ").trim().slice(0, 60) : "";

  if (device?.expectedAmount != null && !samePrice(device.expectedAmount, amount)) {
    conflicts.push(`El aparato cobró ${device.expectedAmount.toFixed(2)} y el servidor calcula ${amount.toFixed(2)}.`);
  }

  const { shiftId, needsReview } = await shiftForCharge(tx, { registerId: ctx.registerId, device });
  if (needsReview) conflicts.push("El cobro se registró sin turno de caja. Revisa el turno original del aparato.");

  // --- A partir de aquí se escribe. Cualquier error deshace todo lo anterior.
  // Cuenta dividida: se quita de la cuenta lo cobrado. Cuenta completa: las líneas se conservan en el pedido pagado.
  // Cobro del aparato que no cuadra: no se toca la cuenta (lo decide el encargado al revisar).
  if (!full && device && plan) {
    for (const p of plan) {
      if (p.after === p.before) continue;
      if (p.after <= 0) await tx.orderItem.delete({ where: { id: p.itemId } });
      else await tx.orderItem.update({ where: { id: p.itemId }, data: { quantity: p.after } });
    }
  } else if (!full && !device) {
    for (const c of charged) {
      if (c.remaining <= 0) await tx.orderItem.delete({ where: { id: c.itemId } });
      else await tx.orderItem.update({ where: { id: c.itemId }, data: { quantity: c.remaining } });
    }
  }
  const at = device?.at ?? new Date();
  const payment = await tx.payment.create({
    data: {
      orderId: input.orderId,
      amount,
      discount: applied.gross,
      tip,
      method,
      cardAmount,
      mixedWith,
      reference,
      shiftId,
      ...(device ? { uid: device.paymentUid, deviceId: device.deviceId, createdAt: at, syncedAt: new Date() } : {}),
    },
    include: { order: { include: { table: true } } },
  });
  if (resolved) {
    await tx.paymentDiscount.create({
      data: { paymentId: payment.id, ...resolved.record, appliedBy: ctx.waiterName ?? null, createdAt: at },
    });
  }

  await consumeForSale(
    input.orderId,
    expandSoldLines(charged.map((c) => ({ productId: c.productId, quantity: c.quantity, parts: c.parts }))),
    saleNote(order),
    tx,
    at
  );
  await recordSales(
    {
      paymentId: payment.id,
      orderId: input.orderId,
      items: soldItems,
      lines: applied.discounted,
      discounts: resolved?.perLine,
      at,
    },
    tx
  );
  // Tercera edad sin RTN: la factura sale a nombre del beneficiario
  const customer =
    invoiceCustomer ?? (resolved?.record.beneficiaryName ? { name: resolved.record.beneficiaryName } : undefined);
  const { invoice, warning: invoiceWarning } = await issueInvoice(
    {
      paymentId: payment.id,
      orderId: input.orderId,
      method,
      lines: applied.invoiceLines,
      customer,
      discountNet: applied.net,
      tip,
      offline: device?.invoice ? { ...device.invoice, deviceId: device.deviceId, at } : undefined,
    },
    tx
  );
  if (device?.invoice && !invoice) conflicts.push("El aparato emitió factura, pero el servidor no la pudo registrar (facturación apagada).");

  // Un cobro del aparato que no cuadra no cierra la cuenta ni libera la mesa
  const settles = !device || !!plan;
  const remainingItems = full ? 0 : await tx.orderItem.count({ where: { orderId: input.orderId } });
  if (remainingItems === 0 && settles) {
    await tx.order.update({ where: { id: input.orderId }, data: { status: "PAID" } });
    await tx.table.update({ where: { id: input.mesaId }, data: { status: "FREE" } });
  }

  return {
    ...payment,
    order: {
      ...payment.order,
      items: charged.map((c, i) => ({
        id: c.itemId,
        quantity: c.quantity,
        price: c.price,
        product: { name: c.name },
        detail: soldItems[i].detail,
      })),
    },
    discountInfo: resolved ? { label: resolved.record.label, amount: applied.gross, subtotal: gross } : null,
    remainingItems,
    invoice,
    invoiceWarning,
    conflicts,
  };
}
