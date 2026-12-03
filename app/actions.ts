"use server";
import { paymentSplit } from "@/lib/payments";

import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { normalizeShape } from "@/lib/floor";
import { requireAdmin } from "@/lib/session";
import { planLimitProblem } from "@/lib/subscription";
import { deleteImage } from "@/lib/uploads";
import { currentRestaurantId } from "@/lib/tenant";
import { WAITER_COOKIE, signWaiterId, verifiedWaiterId } from "@/lib/waiter-session";
import { PIN_LIMIT, blockedMinutes, clearFailures, registerFailure } from "@/lib/rate-limit";
import { consumeForSale } from "@/lib/stock";
import { currentPinHash, pinWhere } from "@/lib/pin";
import { expandSoldLines, loadCombo, partsLabel, resolveCombo, type ComboSelection } from "@/lib/combos";
import { buildInvoiceLines, issueInvoice, type SoldItem } from "@/lib/invoicing";
import { normalizeRtn, normalizeTaxRate } from "@/lib/fiscal";
import { recordSales } from "@/lib/sales";
import { applyDiscountToLines } from "@/lib/fiscal";
import { resolveDiscount, tipRules, type ResolvedDiscount } from "@/lib/discount-server";
import { computeTip, type TipInput } from "@/lib/tips";
import type { DiscountInput } from "@/lib/discounts";

/** Las acciones del panel se pueden invocar directo por HTTP, así que validamos la sesión aquí también. */
/** Cookie "Secure" solo si la petición llegó por HTTPS (detrás del proxy de Coolify se ve en x-forwarded-proto). */
async function isHttps() {
  const h = await headers();
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim();
  return proto === "https";
}


function refreshTable(mesaId: number) {
  revalidatePath(`/mesa/${mesaId}`);
  revalidatePath("/");
  revalidatePath("/cocina");
  revalidatePath("/llevar", "layout");
}

// ---------------------------------------------------------------------------
// COCINA: lo pendiente por preparar se lleva aparte de la cuenta
// ---------------------------------------------------------------------------

/** Manda unidades de un producto a la cocina (si su categoría va a cocina). */
async function kitchenAdd(orderId: number, productId: number, qty = 1) {
  const product = await prisma.product.findUnique({ where: { id: productId }, include: { category: true } });
  if (!product?.category.kitchen) return;
  const pending = await prisma.kitchenItem.findFirst({ where: { orderId, productId, status: "PENDING" } });
  if (pending) {
    await prisma.kitchenItem.update({ where: { id: pending.id }, data: { quantity: { increment: qty } } });
  } else {
    await prisma.kitchenItem.create({ data: { orderId, productId, quantity: qty } });
  }
}

/** Cancela unidades que la cocina aún no ha preparado. */
async function kitchenRemove(orderId: number, productId: number, qty: number) {
  const pending = await prisma.kitchenItem.findFirst({ where: { orderId, productId, status: "PENDING" } });
  if (!pending) return;
  if (pending.quantity > qty) {
    await prisma.kitchenItem.update({ where: { id: pending.id }, data: { quantity: pending.quantity - qty } });
  } else {
    await prisma.kitchenItem.delete({ where: { id: pending.id } });
  }
}

type KitchenLine = { productId: number; parts?: { productId: number; quantity: number }[] };

/** Manda a cocina una línea: si es combo, van sus partes (lo que hay que cocinar), no el combo. */
async function kitchenAddLine(orderId: number, item: KitchenLine, qty = 1) {
  if (item.parts && item.parts.length > 0) {
    for (const p of item.parts) await kitchenAdd(orderId, p.productId, p.quantity * qty);
  } else {
    await kitchenAdd(orderId, item.productId, qty);
  }
}

async function kitchenRemoveLine(orderId: number, item: KitchenLine, qty = 1) {
  if (item.parts && item.parts.length > 0) {
    for (const p of item.parts) await kitchenRemove(orderId, p.productId, p.quantity * qty);
  } else {
    await kitchenRemove(orderId, item.productId, qty);
  }
}

function refreshKitchen() {
  revalidatePath("/cocina");
  revalidatePath("/");
  revalidatePath("/mesa/[id]", "page");
}

/** La cocina marca un plato como listo. */
export async function markKitchenItemReady(id: number) {
  await prisma.kitchenItem.updateMany({ where: { id, status: "PENDING" }, data: { status: "READY", readyAt: new Date() } });
  refreshKitchen();
}

/** La cocina marca todo lo pendiente de una comanda como listo. */
export async function markKitchenOrderReady(orderId: number) {
  await prisma.kitchenItem.updateMany({
    where: { orderId, status: "PENDING" },
    data: { status: "READY", readyAt: new Date() },
  });
  refreshKitchen();
}

/** Deshace un "listo" marcado por error. */
export async function undoKitchenItem(id: number) {
  const item = await prisma.kitchenItem.findUnique({ where: { id } });
  if (!item || item.status !== "READY") return;
  const pending = await prisma.kitchenItem.findFirst({
    where: { orderId: item.orderId, productId: item.productId, status: "PENDING" },
  });
  if (pending) {
    // Si mientras tanto pidieron más del mismo producto, se juntan en una sola línea.
    await prisma.kitchenItem.update({ where: { id: pending.id }, data: { quantity: { increment: item.quantity } } });
    await prisma.kitchenItem.delete({ where: { id } });
  } else {
    await prisma.kitchenItem.update({ where: { id }, data: { status: "PENDING", readyAt: null } });
  }
  refreshKitchen();
}

/** El mesero confirma que ya llevó a la mesa lo que estaba listo. */
export async function markTableServed(tableId: number) {
  await prisma.kitchenItem.updateMany({
    where: { status: "READY", order: { tableId } },
    data: { status: "SERVED" },
  });
  refreshKitchen();
}

/**
 * Cierra una orden que se quedó sin productos.
 * Si ya tenía abonos no se puede borrar (hay dinero registrado), así que se marca como pagada.
 */
async function settleEmptyOrder(orderId: number, mesaId: number) {
  const payments = await prisma.payment.count({ where: { orderId } });
  // Un pedido para llevar sin productos se conserva (tiene el nombre del cliente);
  // solo se elimina al cancelarlo de forma explícita.
  const table = await prisma.table.findUnique({ where: { id: mesaId } });
  if (table?.number === 0 && payments === 0) return;
  if (payments > 0) {
    await prisma.order.update({ where: { id: orderId }, data: { status: "PAID" } });
  } else {
    await prisma.order.delete({ where: { id: orderId } });
  }
  await prisma.table.update({ where: { id: mesaId }, data: { status: "FREE" } });
}

// ---------------------------------------------------------------------------
// COMANDA
// ---------------------------------------------------------------------------

/**
 * Agrega una unidad de un producto a la comanda de la mesa.
 * Si el producto ya está en la comanda, suma la cantidad en lugar de crear otra línea.
 */
export async function addProductToOrder(
  tableId: number,
  productId: number,
  orderId?: number,
  selection?: ComboSelection
) {
  const cookieStore = await cookies();
  const waiterId = verifiedWaiterId(cookieStore.get(WAITER_COOKIE)?.value);

  const product = await loadCombo(productId);
  if (!product) return { error: "Producto no encontrado" };

  // Combos: se valida lo elegido; el precio suma los recargos de las opciones
  let parts: { productId: number; quantity: number; slotName: string }[] = [];
  let price = product.price;
  let variant = "";
  if (product.isCombo) {
    const resolved = resolveCombo(product, selection);
    if ("error" in resolved) return { error: resolved.error };
    parts = resolved.parts;
    price = product.price + resolved.extra;
    variant = resolved.variant;
  }

  // Para llevar: cada pedido es independiente, así que se agrega a ese pedido en particular.
  let order = orderId
    ? await prisma.order.findFirst({ where: { id: orderId, tableId, status: "OPEN" } })
    : await prisma.order.findFirst({ where: { tableId, status: "OPEN" } });
  if (orderId && !order) return { error: "Este pedido ya fue cerrado." };
  if (!order) {
    order = await prisma.order.create({
      data: { tableId, userId: waiterId ? parseInt(waiterId) : null },
    });
  }

  const existing = await prisma.orderItem.findFirst({
    where: { orderId: order.id, productId, price, variant },
  });

  if (existing) {
    await prisma.orderItem.update({
      where: { id: existing.id },
      data: { quantity: existing.quantity + 1 },
    });
  } else {
    await prisma.orderItem.create({
      data: { orderId: order.id, productId, price, variant, parts: { create: parts } },
    });
  }

  await kitchenAddLine(order.id, { productId, parts });
  await prisma.table.update({ where: { id: tableId }, data: { status: "OCCUPIED" } });
  refreshTable(tableId);
  return { success: true };
}

/** Suma una unidad a una línea existente de la comanda. */
export async function incrementOrderItem(orderItemId: number, mesaId: number) {
  const item = await prisma.orderItem.update({
    where: { id: orderItemId },
    data: { quantity: { increment: 1 } },
    include: { parts: true },
  });
  await kitchenAddLine(item.orderId, item);
  refreshTable(mesaId);
}

/** Resta una unidad de un producto. Si llega a cero, quita la línea. */
export async function removeProductFromOrder(orderItemId: number, mesaId: number) {
  const item = await prisma.orderItem.findUnique({ where: { id: orderItemId }, include: { parts: true } });
  if (!item) return;

  if (item.quantity > 1) {
    await prisma.orderItem.update({
      where: { id: orderItemId },
      data: { quantity: item.quantity - 1 },
    });
  } else {
    await prisma.orderItem.delete({ where: { id: orderItemId } });
  }
  await kitchenRemoveLine(item.orderId, item, 1);

  const remaining = await prisma.orderItem.count({ where: { orderId: item.orderId } });
  if (remaining === 0) await settleEmptyOrder(item.orderId, mesaId);

  refreshTable(mesaId);
}

/** Quita una línea completa de la comanda (todas sus unidades). */
export async function deleteOrderItem(orderItemId: number, mesaId: number) {
  const item = await prisma.orderItem.findUnique({ where: { id: orderItemId }, include: { parts: true } });
  if (!item) return;
  await prisma.orderItem.delete({ where: { id: orderItemId } });
  await kitchenRemoveLine(item.orderId, item, item.quantity);

  const remaining = await prisma.orderItem.count({ where: { orderId: item.orderId } });
  if (remaining === 0) await settleEmptyOrder(item.orderId, mesaId);

  refreshTable(mesaId);
}

/** Vacía la comanda completa y libera la mesa. */
export async function clearOrder(orderId: number, mesaId: number) {
  await prisma.orderItem.deleteMany({ where: { orderId } });
  await prisma.kitchenItem.deleteMany({ where: { orderId, status: "PENDING" } });
  await settleEmptyOrder(orderId, mesaId);
  refreshTable(mesaId);
}

// ---------------------------------------------------------------------------
// NOMBRE DE REFERENCIA Y PEDIDOS PARA LLEVAR
// ---------------------------------------------------------------------------

function cleanName(name: string) {
  return name.replace(/\s+/g, " ").trim().slice(0, 40);
}
function cleanPhone(phone?: string | null) {
  const p = (phone ?? "").replace(/[^\d+\-\s]/g, "").trim().slice(0, 20);
  return p || null;
}

/**
 * Pone o cambia el nombre de referencia de la cuenta de una mesa.
 * Si la mesa aún no tiene cuenta abierta, la crea (vacía) para guardar el nombre.
 */
export async function setOrderName(tableId: number, orderId: number | null, name: string, phone?: string | null) {
  const table = await prisma.table.findUnique({ where: { id: tableId } });
  if (!table) return { success: false, error: "La mesa no existe." };
  const clean = cleanName(name);
  if (table.number === 0 && clean.length < 2) {
    return { success: false, error: "Los pedidos para llevar necesitan el nombre del cliente." };
  }

  let id = orderId;
  if (id) {
    await prisma.order.update({
      where: { id },
      data: { name: clean || null, ...(phone !== undefined ? { phone: cleanPhone(phone) } : {}) },
    });
  } else {
    const existing = await prisma.order.findFirst({ where: { tableId, status: "OPEN" } });
    if (existing) {
      await prisma.order.update({ where: { id: existing.id }, data: { name: clean || null } });
      id = existing.id;
    } else if (clean) {
      const cookieStore = await cookies();
      const waiterId = verifiedWaiterId(cookieStore.get(WAITER_COOKIE)?.value);
      const created = await prisma.order.create({
        data: { tableId, name: clean, userId: waiterId ? parseInt(waiterId) : null },
      });
      id = created.id;
    }
  }
  refreshTable(tableId);
  return { success: true, orderId: id };
}

async function counterTable() {
  return (
    (await prisma.table.findFirst({ where: { number: 0 } })) ??
    (await prisma.table.create({ data: { number: 0 } }))
  );
}

/** Abre un pedido para llevar. El nombre del cliente es obligatorio para poder entregarlo. */
export async function createTakeoutOrder(name: string, phone?: string | null) {
  const clean = cleanName(name);
  if (clean.length < 2) return { success: false, error: "Escribe el nombre del cliente." };
  const cookieStore = await cookies();
  const waiterId = verifiedWaiterId(cookieStore.get(WAITER_COOKIE)?.value);
  const counter = await counterTable();
  const order = await prisma.order.create({
    data: { tableId: counter.id, name: clean, phone: cleanPhone(phone), userId: waiterId ? parseInt(waiterId) : null },
  });
  refreshTable(counter.id);
  return { success: true, orderId: order.id };
}

/** Cancela un pedido para llevar que aún no se ha cobrado. */
export async function cancelTakeoutOrder(orderId: number) {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: { payments: true, table: true } });
  if (!order) return { success: true };
  if (order.payments.length > 0) {
    return { success: false, error: "El pedido ya tiene pagos registrados; no se puede cancelar." };
  }
  await prisma.orderItem.deleteMany({ where: { orderId } });
  await prisma.order.delete({ where: { id: orderId } }); // también borra lo que estaba en cocina
  refreshTable(order.tableId);
  return { success: true };
}

/** Marca como entregado (servido) lo que estaba listo de un pedido concreto. */
export async function markOrderServed(orderId: number) {
  await prisma.kitchenItem.updateMany({ where: { orderId, status: "READY" }, data: { status: "SERVED" } });
  refreshKitchen();
  revalidatePath("/llevar", "layout");
}

// ---------------------------------------------------------------------------
// COBROS
// ---------------------------------------------------------------------------

/** Texto que acompaña la salida de inventario por venta: "Mesa 4" o "Para llevar · Juan". */
function saleNote(order: { id: number; name: string | null; table: { number: number } }) {
  if (order.table.number === 0) return `Para llevar · ${order.name ?? `#${order.id}`}`;
  return `Mesa ${order.table.number}${order.name ? ` · ${order.name}` : ""}`;
}

/** Datos del cliente para la factura (RTN opcional; sin él va a "Consumidor final"). */
export type InvoiceCustomer = { name?: string; rtn?: string } | undefined;

function cleanCustomer(customer: InvoiceCustomer) {
  if (!customer) return undefined;
  const rtnRaw = (customer.rtn ?? "").trim();
  const rtn = rtnRaw ? normalizeRtn(rtnRaw) : null;
  if (rtnRaw && !rtn) throw new Error("RTN inválido");
  const name = (customer.name ?? "").replace(/\s+/g, " ").trim().slice(0, 100);
  return { rtn, name: name || undefined };
}

/** Línea de la cuenta que se cobra en este pago. */
interface Charged {
  itemId: number;
  productId: number;
  name: string;
  quantity: number;
  price: number;
  parts: { productId: number; quantity: number; product: { name: string } }[];
}

/** Nombre del mesero de esta sesión (para saber quién aplicó un descuento). */
async function currentWaiterName() {
  const id = verifiedWaiterId((await cookies()).get(WAITER_COOKIE)?.value);
  if (!id) return null;
  return (await prisma.user.findUnique({ where: { id: Number(id) }, select: { name: true } }))?.name ?? null;
}

/**
 * Cobra un pago (cuenta completa o una parte), con descuento opcional.
 * Primero se calcula y se valida todo (incluido el PIN del encargado); solo si todo está bien
 * se toca la cuenta, se registra el pago, se descuenta el inventario y se emite la factura.
 */
export interface PayExtra {
  /** Pago mixto: lo que no va en efectivo (consumo + propina). */
  cardAmount?: number | null;
  /** Pago mixto: la otra forma de pago (CARD o TRANSFER). */
  mixedWith?: string | null;
  /** Transferencia: número o referencia del comprobante. */
  reference?: string | null;
}

async function chargePayment(input: {
  orderId: number;
  mesaId: number;
  method: string;
  /** Pago mixto (lo que no va en efectivo y con qué) o referencia de la transferencia. */
  extra?: PayExtra | null;
  customer?: InvoiceCustomer;
  discount?: DiscountInput | null;
  /** Propina voluntaria que aceptó el cliente (null = no quiso). */
  tip?: TipInput | null;
  charged: Charged[];
  /** Aplica el cambio en la cuenta (borrar o reducir líneas). */
  consume: () => Promise<void>;
  /** Cuenta completa: las líneas se conservan en el pedido pagado y la mesa queda libre. */
  full?: boolean;
}) {
  const invoiceCustomer = cleanCustomer(input.customer);
  const soldItems: SoldItem[] = input.charged.map((c) => ({
    productId: c.productId,
    name: c.name,
    quantity: c.quantity,
    price: c.price,
    detail: partsLabel(c.parts) || null,
    parts: c.parts,
  }));
  const lines = await buildInvoiceLines(soldItems);

  let resolved: ResolvedDiscount | null = null;
  if (input.discount) {
    const r = await resolveDiscount(
      input.discount,
      lines.map((l, i) => ({ key: input.charged[i].itemId, name: input.charged[i].name, total: l.total }))
    );
    if ("error" in r) return { error: r.error };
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
      return { error: `En pago mixto, lo de ${what} debe ser más de 0 y menos de ${paid.toFixed(2)}` };
    }
  }
  // Referencia del comprobante de la transferencia (opcional)
  const usesTransfer = method === "TRANSFER" || (method === "MIXED" && mixedWith === "TRANSFER");
  const reference = usesTransfer ? String(input.extra?.reference ?? "").replace(/\s+/g, " ").trim().slice(0, 60) : "";

  await input.consume();
  const payment = await prisma.payment.create({
    data: { orderId: input.orderId, amount, discount: applied.gross, tip, method, cardAmount, mixedWith, reference },
    include: { order: { include: { table: true } } },
  });
  if (resolved) {
    await prisma.paymentDiscount.create({
      data: { paymentId: payment.id, ...resolved.record, appliedBy: await currentWaiterName() },
    });
  }

  await consumeForSale(
    input.orderId,
    expandSoldLines(input.charged.map((c) => ({ productId: c.productId, quantity: c.quantity, parts: c.parts }))),
    saleNote(payment.order)
  );
  await recordSales({
    paymentId: payment.id,
    orderId: input.orderId,
    items: soldItems,
    lines: applied.discounted,
    discounts: resolved?.perLine,
  });
  // Tercera edad sin RTN: la factura sale a nombre del beneficiario
  const customer =
    invoiceCustomer ?? (resolved?.record.beneficiaryName ? { name: resolved.record.beneficiaryName } : undefined);
  const { invoice, warning: invoiceWarning } = await issueInvoice({
    paymentId: payment.id,
    orderId: input.orderId,
    method,
    lines: applied.invoiceLines,
    customer,
    discountNet: applied.net,
    tip,
  });

  const remainingItems = input.full ? 0 : await prisma.orderItem.count({ where: { orderId: input.orderId } });
  if (remainingItems === 0) {
    await prisma.order.update({ where: { id: input.orderId }, data: { status: "PAID" } });
    await prisma.table.update({ where: { id: input.mesaId }, data: { status: "FREE" } });
  }
  refreshTable(input.mesaId);
  revalidatePath("/admin", "layout");

  return {
    ...payment,
    order: {
      ...payment.order,
      items: input.charged.map((c, i) => ({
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
  };
}

/**
 * Cobra solo las unidades seleccionadas (cuenta dividida).
 */
export async function processProductPayment(
  orderId: number,
  mesaId: number,
  itemsToPay: { id: number; quantity: number }[],
  method: string,
  customer?: InvoiceCustomer,
  discount?: DiscountInput | null,
  tip?: TipInput | null,
  extra?: PayExtra | null
) {
  const charged: (Charged & { remaining: number })[] = [];
  for (const req of itemsToPay) {
    if (req.quantity <= 0) continue;
    const item = await prisma.orderItem.findUnique({
      where: { id: req.id },
      include: { product: true, parts: { include: { product: true } } },
    });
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
  if (charged.length === 0) return { error: "Selecciona lo que se va a cobrar" };

  return chargePayment({
    orderId,
    mesaId,
    method,
    extra,
    customer,
    discount,
    tip,
    charged,
    consume: async () => {
      for (const c of charged) {
        if (c.remaining <= 0) await prisma.orderItem.delete({ where: { id: c.itemId } });
        else await prisma.orderItem.update({ where: { id: c.itemId }, data: { quantity: c.remaining } });
      }
    },
  });
}

/**
 * Cobra todo lo pendiente de la cuenta y libera la mesa.
 */
export async function processFullPayment(
  orderId: number,
  mesaId: number,
  method: string,
  customer?: InvoiceCustomer,
  discount?: DiscountInput | null,
  tip?: TipInput | null,
  extra?: PayExtra | null
) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { include: { product: true, parts: { include: { product: true } } } } },
  });
  if (!order || order.items.length === 0) return { error: "La cuenta no tiene productos por cobrar" };

  return chargePayment({
    orderId,
    mesaId,
    method,
    extra,
    customer,
    discount,
    tip,
    charged: order.items.map((i) => ({
      itemId: i.id,
      productId: i.productId,
      name: i.product.name,
      quantity: i.quantity,
      price: i.price,
      parts: i.parts,
    })),
    // Al cobrar la cuenta completa las líneas se conservan (quedan en el pedido pagado)
    consume: async () => {},
    full: true,
  });
}

export async function getPaymentTicket(paymentId: number) {
  return await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      order: { include: { items: { include: { product: true } }, table: true } },
    },
  });
}

export async function getDailySales() {
  await requireAdmin();
  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);

  const pagos = await prisma.payment.findMany({ where: { createdAt: { gte: hoy } } });

  const efectivo = pagos.reduce((s, p) => s + paymentSplit(p).cash, 0);
  const tarjeta = pagos.reduce((s, p) => s + paymentSplit(p).card, 0);
  const transferencia = pagos.reduce((s, p) => s + paymentSplit(p).transfer, 0);

  return {
    total: efectivo + tarjeta + transferencia,
    efectivo,
    tarjeta,
    transferencia,
    transacciones: pagos.length,
  };
}

// ---------------------------------------------------------------------------
// MENÚ (PRODUCTOS Y CATEGORÍAS)
// ---------------------------------------------------------------------------

export async function deleteProduct(id: number) {
  await requireAdmin();
  const inCombos = await prisma.comboOption.findMany({
    where: { productId: id },
    select: { slot: { select: { combo: { select: { name: true } } } } },
  });
  if (inCombos.length > 0) {
    const names = [...new Set(inCombos.map((o) => o.slot.combo.name))].join(", ");
    return { success: false, error: `Es parte de: ${names}. Quítalo de esos combos primero.` };
  }
  try {
    const deleted = await prisma.product.delete({ where: { id } });
    await deleteImage(await currentRestaurantId(), deleted.image);
    revalidatePath("/admin/productos");
    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Error al borrar producto:", error);
    return {
      success: false,
      error: "No se puede eliminar porque ya aparece en ventas registradas.",
    };
  }
}

export async function createCategory(name: string) {
  await requireAdmin();
  const clean = name.trim();
  const existing = await prisma.category.findFirst({ where: { name: clean } });
  if (existing) return existing;
  const created = await prisma.category.create({ data: { name: clean } });
  revalidatePath("/admin/productos");
  return created;
}

export async function setCategoryKitchen(id: number, kitchen: boolean) {
  await requireAdmin();
  await prisma.category.update({ where: { id }, data: { kitchen } });
  revalidatePath("/admin/productos");
}

export async function deleteCategory(id: number) {
  await requireAdmin();
  const count = await prisma.product.count({ where: { categoryId: id } });
  if (count > 0) {
    return { success: false, error: "La categoría tiene productos. Muévelos o elimínalos primero." };
  }
  await prisma.category.delete({ where: { id } });
  revalidatePath("/admin/productos");
  return { success: true };
}

export async function saveProduct(
  id: number | null,
  name: string,
  price: number,
  categoryId: number,
  taxRate?: string
) {
  await requireAdmin();
  const data = {
    name: name.trim(),
    price,
    category: { connect: { id: categoryId } },
    ...(taxRate ? { taxRate: normalizeTaxRate(taxRate) } : {}),
  };
  const saved = id ? await prisma.product.update({ where: { id }, data }) : await prisma.product.create({ data });
  revalidatePath("/admin/productos");
  revalidatePath("/");
  return { id: saved.id };
}

// ---------------------------------------------------------------------------
// MESAS
// ---------------------------------------------------------------------------

/** Agrega N mesas nuevas, numeradas a continuación de la última. */
export async function addTables(count: number) {
  await requireAdmin();
  const n = Math.max(1, Math.min(50, Math.floor(count)));
  const last = await prisma.table.findFirst({ orderBy: { number: "desc" } });
  const start = Math.max(1, (last?.number ?? 0) + 1);
  const area = await prisma.area.findFirst({ orderBy: { position: "asc" } });
  for (let i = 0; i < n; i++) {
    await prisma.table.create({ data: { number: start + i, areaId: area?.id ?? null } });
  }
  revalidatePath("/admin/mesas");
  revalidatePath("/");
}

export async function deleteTable(id: number) {
  await requireAdmin();
  const table = await prisma.table.findUnique({ where: { id } });
  if (!table) return { success: false, error: "La mesa no existe." };
  if (table.status !== "FREE") {
    return { success: false, error: "La mesa tiene una cuenta abierta." };
  }
  const orders = await prisma.order.count({ where: { tableId: id } });
  if (orders > 0) {
    return { success: false, error: "La mesa ya tiene ventas registradas y no se puede eliminar." };
  }
  await prisma.table.delete({ where: { id } });
  revalidatePath("/admin/mesas");
  revalidatePath("/");
  return { success: true };
}

// ---------------------------------------------------------------------------
// PLANO DEL LOCAL (SALAS Y POSICIÓN DE MESAS)
// ---------------------------------------------------------------------------

function refreshFloor() {
  revalidatePath("/admin/mesas");
  revalidatePath("/");
}

export async function createArea(name: string) {
  await requireAdmin();
  const clean = name.trim().slice(0, 40);
  if (!clean) return { success: false, error: "Escribe un nombre para la sala." };
  const last = await prisma.area.findFirst({ orderBy: { position: "desc" } });
  const area = await prisma.area.create({ data: { name: clean, position: (last?.position ?? 0) + 1 } });
  refreshFloor();
  return { success: true, id: area.id };
}

export async function renameArea(id: number, name: string) {
  await requireAdmin();
  const clean = name.trim().slice(0, 40);
  if (!clean) return { success: false, error: "Escribe un nombre para la sala." };
  await prisma.area.update({ where: { id }, data: { name: clean } });
  refreshFloor();
  return { success: true };
}

export async function deleteArea(id: number) {
  await requireAdmin();
  const count = await prisma.table.count({ where: { areaId: id } });
  if (count > 0) return { success: false, error: "La sala tiene mesas. Elimínalas o muévelas primero." };
  await prisma.area.delete({ where: { id } });
  refreshFloor();
  return { success: true };
}

/** Crea una mesa en una sala con la forma elegida, numerada a continuación de la última. */
export async function addTableToArea(areaId: number, shape: string, seats: number, x: number, y: number) {
  await requireAdmin();
  const last = await prisma.table.findFirst({ orderBy: { number: "desc" } });
  const table = await prisma.table.create({
    data: {
      number: Math.max(1, (last?.number ?? 0) + 1),
      areaId,
      shape: normalizeShape(shape),
      seats: Math.max(1, Math.min(20, Math.round(seats))),
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
    },
  });
  refreshFloor();
  return { success: true, id: table.id, number: table.number };
}

/** Guarda de una vez las posiciones de varias mesas (p. ej. las acomodadas automáticamente). */
export async function saveLayout(items: { id: number; x: number; y: number }[]) {
  await requireAdmin();
  await prisma.$transaction(
    items.map((i) =>
      prisma.table.update({
        where: { id: i.id },
        data: { x: Math.max(0, Math.round(i.x)), y: Math.max(0, Math.round(i.y)) },
      })
    )
  );
  refreshFloor();
}

export async function moveTable(id: number, x: number, y: number) {
  await requireAdmin();
  await prisma.table.update({ where: { id }, data: { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) } });
  refreshFloor();
}

export async function updateTable(
  id: number,
  data: { number?: number; shape?: string; seats?: number; areaId?: number }
) {
  await requireAdmin();
  if (data.number !== undefined) {
    const n = Math.round(data.number);
    if (!(n >= 1)) return { success: false, error: "El número de mesa debe ser 1 o más." };
    const clash = await prisma.table.findFirst({ where: { number: n } });
    if (clash && clash.id !== id) return { success: false, error: `Ya existe la mesa ${n}.` };
  }
  await prisma.table.update({
    where: { id },
    data: {
      number: data.number !== undefined ? Math.round(data.number) : undefined,
      shape: data.shape !== undefined ? normalizeShape(data.shape) : undefined,
      seats: data.seats !== undefined ? Math.max(1, Math.min(20, Math.round(data.seats))) : undefined,
      areaId: data.areaId,
    },
  });
  refreshFloor();
  return { success: true };
}

/** Habilita la venta de mostrador / para llevar (mesa virtual número 0). */
export async function enableCounter() {
  const exists = await prisma.table.findFirst({ where: { number: 0 } });
  if (!exists) await prisma.table.create({ data: { number: 0 } });
  revalidatePath("/");
  revalidatePath("/admin/mesas");
}

// ---------------------------------------------------------------------------
// ACCESO ADMINISTRADOR
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PERSONAL (MESEROS)
// ---------------------------------------------------------------------------

/** Mesero o encargado. El encargado (rol ADMIN) autoriza descuentos y cortesías con su PIN. */
export async function saveUser(id: number | null, name: string, pin: string, manager = false) {
  await requireAdmin();
  if (!/^\d{4}$/.test(pin)) return { success: false, error: "El PIN debe tener 4 números" };
  const role = manager ? "ADMIN" : "WAITER";
  const clash = await prisma.user.findFirst({ where: await pinWhere(pin) });
  if (clash && clash.id !== id) {
    return { success: false, error: "Ese PIN ya lo usa otra persona." };
  }
  const pinHash = await currentPinHash(pin);
  if (id) {
    await prisma.user.update({ where: { id }, data: { name: name.trim(), pin, pinHash, role } });
  } else {
    const limit = await planLimitProblem("waiters");
    if (limit) return { success: false, error: limit };
    await prisma.user.create({ data: { name: name.trim(), pin, pinHash, role } });
  }
  revalidatePath("/admin/usuarios");
  return { success: true };
}

export async function deleteUser(id: number) {
  await requireAdmin();
  try {
    await prisma.user.delete({ where: { id } });
    revalidatePath("/admin/usuarios");
    return { success: true };
  } catch (error) {
    console.error("Error al borrar usuario:", error);
    return {
      success: false,
      error: "No se puede eliminar porque ya tiene ventas registradas.",
    };
  }
}

// --- LOGIN DE MESEROS (PIN PAD) ---
export async function loginWaiter(pin: string) {
  const h = await headers();
  const key = `pin:${h.get("host")}:${h.get("x-forwarded-for")?.split(",")[0]?.trim() || "local"}`;
  const wait = blockedMinutes(key);
  if (wait) return { error: `Demasiados intentos. Espera ${wait} min.` };
  const user = /^\d{4}$/.test(pin) ? await prisma.user.findFirst({ where: await pinWhere(pin) }) : null;
  if (!user) {
    registerFailure(key, PIN_LIMIT);
    return { error: "PIN incorrecto" };
  }
  clearFailures(key);

  const cookieStore = await cookies();
  cookieStore.set(WAITER_COOKIE, signWaiterId(user.id), {
    httpOnly: true,
    secure: await isHttps(),
    maxAge: 60 * 60 * 12,
  });

  revalidatePath("/");
  return { success: true, name: user.name };
}

export async function logoutWaiter() {
  const cookieStore = await cookies();
  cookieStore.delete(WAITER_COOKIE);
  revalidatePath("/");
}

// --- CIERRE DE CAJA ---
export async function closeRegister() {
  await requireAdmin();
  await prisma.$transaction([
    prisma.order.updateMany({ where: { status: "PAID" }, data: { status: "CLOSED" } }),
    // Los gastos pagados con efectivo de la caja quedan incluidos en este cierre
    prisma.expense.updateMany({ where: { method: "REGISTER", paid: true, registerClosed: false }, data: { registerClosed: true } }),
  ]);
  revalidatePath("/admin/reportes", "layout");
  revalidatePath("/admin/gastos");
  revalidatePath("/admin");
}
