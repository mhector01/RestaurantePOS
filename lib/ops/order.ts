// COMANDA: agregar y quitar productos, nombre de la cuenta y pedidos para llevar.
// Cada función recibe la transacción (ver lib/ops/db.ts) y bloquea la mesa antes de escribir.
import { loadCombo, resolveCombo, type ComboSelection } from "@/lib/combos";
import { lockTable, type OpContext, type Tx } from "@/lib/ops/db";
import { kitchenAddLine, kitchenRemoveLine } from "@/lib/ops/kitchen";
import { logRemoval, type RemovalLog } from "@/lib/ops/removals";

export function cleanName(name: string) {
  return name.replace(/\s+/g, " ").trim().slice(0, 40);
}
export function cleanPhone(phone?: string | null) {
  const p = (phone ?? "").replace(/[^\d+\-\s]/g, "").trim().slice(0, 20);
  return p || null;
}

/**
 * Cierra una orden que se quedó sin productos.
 * Si ya tenía abonos no se puede borrar (hay dinero registrado), así que se marca como pagada.
 */
export async function settleEmptyOrder(tx: Tx, orderId: number, mesaId: number) {
  const payments = await tx.payment.count({ where: { orderId } });
  // Un pedido para llevar sin productos se conserva (tiene el nombre del cliente);
  // solo se elimina al cancelarlo de forma explícita.
  const table = await tx.table.findUnique({ where: { id: mesaId } });
  if (table?.number === 0 && payments === 0) return;
  if (payments > 0) {
    await tx.order.update({ where: { id: orderId }, data: { status: "PAID" } });
  } else {
    await tx.order.delete({ where: { id: orderId } });
  }
  await tx.table.update({ where: { id: mesaId }, data: { status: "FREE" } });
}

/**
 * Agrega una unidad de un producto a la comanda de la mesa.
 * Si el producto ya está en la comanda, suma la cantidad en lugar de crear otra línea.
 */
export async function addItem(
  tx: Tx,
  ctx: OpContext,
  input: {
    tableId: number;
    productId: number;
    orderId?: number;
    selection?: ComboSelection;
    /** Aparato sin conexión: el precio que tenía cuando se pidió (se respeta aunque haya cambiado). */
    price?: number;
  }
): Promise<{ error: string } | { success: true; orderId: number; price: number; listPrice: number }> {
  const { tableId, productId, orderId } = input;
  const product = await loadCombo(productId, tx);
  if (!product) return { error: "Producto no encontrado" };

  // Combos: se valida lo elegido; el precio suma los recargos de las opciones
  let parts: { productId: number; quantity: number; slotName: string }[] = [];
  let price = product.price;
  let variant = "";
  if (product.isCombo) {
    const resolved = resolveCombo(product, input.selection);
    if ("error" in resolved) return { error: resolved.error ?? "Combo no válido" };
    parts = resolved.parts;
    price = product.price + resolved.extra;
    variant = resolved.variant;
  }

  const listPrice = price;
  if (input.price !== undefined && Number.isFinite(input.price) && input.price >= 0) price = Math.round(input.price * 100) / 100;

  if (!(await lockTable(tx, tableId))) return { error: "La mesa no existe." };

  // Para llevar: cada pedido es independiente, así que se agrega a ese pedido en particular.
  let order = orderId
    ? await tx.order.findFirst({ where: { id: orderId, tableId, status: "OPEN" } })
    : await tx.order.findFirst({ where: { tableId, status: "OPEN" } });
  if (orderId && !order) return { error: "Este pedido ya fue cerrado." };
  if (!order) {
    order = await tx.order.create({ data: { tableId, userId: ctx.waiterId } });
  }

  const existing = await tx.orderItem.findFirst({ where: { orderId: order.id, productId, price, variant } });
  if (existing) {
    await tx.orderItem.update({ where: { id: existing.id }, data: { quantity: existing.quantity + 1 } });
  } else {
    await tx.orderItem.create({ data: { orderId: order.id, productId, price, variant, parts: { create: parts } } });
  }

  await kitchenAddLine(tx, order.id, { productId, parts });
  await tx.table.update({ where: { id: tableId }, data: { status: "OCCUPIED" } });
  return { success: true, orderId: order.id, price, listPrice };
}

/** Suma una unidad a una línea existente de la comanda. */
export async function incrementItem(tx: Tx, orderItemId: number, mesaId: number) {
  await lockTable(tx, mesaId);
  const found = await tx.orderItem.findUnique({ where: { id: orderItemId } });
  if (!found) return;
  const item = await tx.orderItem.update({
    where: { id: orderItemId },
    data: { quantity: { increment: 1 } },
    include: { parts: true },
  });
  await kitchenAddLine(tx, item.orderId, item);
}

/** Resta una unidad de un producto. Si llega a cero, quita la línea. */
export async function removeOne(tx: Tx, orderItemId: number, mesaId: number, log?: RemovalLog) {
  await lockTable(tx, mesaId);
  const item = await tx.orderItem.findUnique({ where: { id: orderItemId }, include: { parts: true } });
  if (!item) return;
  await logRemoval(tx, log, { kind: "ITEM", orderId: item.orderId, itemId: item.id, quantity: 1 });

  if (item.quantity > 1) {
    await tx.orderItem.update({ where: { id: orderItemId }, data: { quantity: item.quantity - 1 } });
  } else {
    await tx.orderItem.delete({ where: { id: orderItemId } });
  }
  await kitchenRemoveLine(tx, item.orderId, item, 1);

  const remaining = await tx.orderItem.count({ where: { orderId: item.orderId } });
  if (remaining === 0) await settleEmptyOrder(tx, item.orderId, mesaId);
}

/** Quita una línea completa de la comanda (todas sus unidades). */
export async function deleteLine(tx: Tx, orderItemId: number, mesaId: number, log?: RemovalLog) {
  await lockTable(tx, mesaId);
  const item = await tx.orderItem.findUnique({ where: { id: orderItemId }, include: { parts: true } });
  if (!item) return;
  await logRemoval(tx, log, { kind: "ITEM", orderId: item.orderId, itemId: item.id });
  await tx.orderItem.delete({ where: { id: orderItemId } });
  await kitchenRemoveLine(tx, item.orderId, item, item.quantity);

  const remaining = await tx.orderItem.count({ where: { orderId: item.orderId } });
  if (remaining === 0) await settleEmptyOrder(tx, item.orderId, mesaId);
}

/** Vacía la comanda completa y libera la mesa. */
export async function clearOrder(tx: Tx, orderId: number, mesaId: number, log?: RemovalLog) {
  await lockTable(tx, mesaId);
  if (!(await tx.order.findUnique({ where: { id: orderId } }))) return;
  await logRemoval(tx, log, { kind: "CLEAR", orderId });
  await tx.orderItem.deleteMany({ where: { orderId } });
  await tx.kitchenItem.deleteMany({ where: { orderId, status: "PENDING" } });
  await settleEmptyOrder(tx, orderId, mesaId);
}

/**
 * Pone o cambia el nombre de referencia de la cuenta de una mesa.
 * Si la mesa aún no tiene cuenta abierta, la crea (vacía) para guardar el nombre.
 */
export async function setName(
  tx: Tx,
  ctx: OpContext,
  input: { tableId: number; orderId: number | null; name: string; phone?: string | null }
): Promise<{ success: false; error: string } | { success: true; orderId: number | null }> {
  const { tableId, phone } = input;
  if (!(await lockTable(tx, tableId))) return { success: false, error: "La mesa no existe." };
  const table = await tx.table.findUnique({ where: { id: tableId } });
  if (!table) return { success: false, error: "La mesa no existe." };
  const clean = cleanName(input.name);
  if (table.number === 0 && clean.length < 2) {
    return { success: false, error: "Los pedidos para llevar necesitan el nombre del cliente." };
  }

  let id = input.orderId;
  if (id) {
    await tx.order.update({
      where: { id },
      data: { name: clean || null, ...(phone !== undefined ? { phone: cleanPhone(phone) } : {}) },
    });
  } else {
    const existing = await tx.order.findFirst({ where: { tableId, status: "OPEN" } });
    if (existing) {
      await tx.order.update({ where: { id: existing.id }, data: { name: clean || null } });
      id = existing.id;
    } else if (clean) {
      const created = await tx.order.create({ data: { tableId, name: clean, userId: ctx.waiterId } });
      id = created.id;
    }
  }
  return { success: true, orderId: id };
}

/** Mesa especial (número 0) donde se agrupan los pedidos para llevar. */
async function counterTable(tx: Tx) {
  return (await tx.table.findFirst({ where: { number: 0 } })) ?? (await tx.table.create({ data: { number: 0 } }));
}

/** Abre un pedido para llevar. El nombre del cliente es obligatorio para poder entregarlo. */
export async function createTakeout(
  tx: Tx,
  ctx: OpContext,
  input: { name: string; phone?: string | null }
): Promise<{ success: false; error: string } | { success: true; orderId: number; tableId: number }> {
  const clean = cleanName(input.name);
  if (clean.length < 2) return { success: false, error: "Escribe el nombre del cliente." };
  const counter = await counterTable(tx);
  const order = await tx.order.create({
    data: { tableId: counter.id, name: clean, phone: cleanPhone(input.phone), userId: ctx.waiterId },
  });
  return { success: true, orderId: order.id, tableId: counter.id };
}

/** Cancela un pedido para llevar que aún no se ha cobrado. */
export async function cancelTakeout(
  tx: Tx,
  orderId: number,
  log?: RemovalLog
): Promise<{ success: false; error: string } | { success: true; tableId: number | null }> {
  const order = await tx.order.findUnique({ where: { id: orderId } });
  if (!order) return { success: true, tableId: null };
  await lockTable(tx, order.tableId);
  if ((await tx.payment.count({ where: { orderId } })) > 0) {
    return { success: false, error: "El pedido ya tiene pagos registrados; no se puede cancelar." };
  }
  await logRemoval(tx, log, { kind: "CANCEL", orderId });
  await tx.orderItem.deleteMany({ where: { orderId } });
  await tx.order.delete({ where: { id: orderId } }); // también borra lo que estaba en cocina
  return { success: true, tableId: order.tableId };
}
