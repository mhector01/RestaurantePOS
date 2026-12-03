// COCINA: lo pendiente por preparar se lleva aparte de la cuenta (KitchenItem), así cobrar
// (que descuenta líneas de la cuenta) no borra lo que aún se está cocinando.
import type { Tx } from "@/lib/ops/db";

export type KitchenLine = { productId: number; parts?: { productId: number; quantity: number }[] };

/** Manda unidades de un producto a la cocina (si su categoría va a cocina). */
async function kitchenAdd(tx: Tx, orderId: number, productId: number, qty = 1) {
  const product = await tx.product.findUnique({ where: { id: productId }, include: { category: true } });
  if (!product?.category.kitchen) return;
  const pending = await tx.kitchenItem.findFirst({ where: { orderId, productId, status: "PENDING" } });
  if (pending) {
    await tx.kitchenItem.update({ where: { id: pending.id }, data: { quantity: { increment: qty } } });
  } else {
    await tx.kitchenItem.create({ data: { orderId, productId, quantity: qty } });
  }
}

/** Cancela unidades que la cocina aún no ha preparado. */
async function kitchenRemove(tx: Tx, orderId: number, productId: number, qty: number) {
  const pending = await tx.kitchenItem.findFirst({ where: { orderId, productId, status: "PENDING" } });
  if (!pending) return;
  if (pending.quantity > qty) {
    await tx.kitchenItem.update({ where: { id: pending.id }, data: { quantity: pending.quantity - qty } });
  } else {
    await tx.kitchenItem.delete({ where: { id: pending.id } });
  }
}

/** Manda a cocina una línea: si es combo, van sus partes (lo que hay que cocinar), no el combo. */
export async function kitchenAddLine(tx: Tx, orderId: number, item: KitchenLine, qty = 1) {
  if (item.parts && item.parts.length > 0) {
    for (const p of item.parts) await kitchenAdd(tx, orderId, p.productId, p.quantity * qty);
  } else {
    await kitchenAdd(tx, orderId, item.productId, qty);
  }
}

export async function kitchenRemoveLine(tx: Tx, orderId: number, item: KitchenLine, qty = 1) {
  if (item.parts && item.parts.length > 0) {
    for (const p of item.parts) await kitchenRemove(tx, orderId, p.productId, p.quantity * qty);
  } else {
    await kitchenRemove(tx, orderId, item.productId, qty);
  }
}

/** La cocina marca un plato como listo. */
export async function markItemReady(tx: Tx, id: number, at = new Date()) {
  await tx.kitchenItem.updateMany({ where: { id, status: "PENDING" }, data: { status: "READY", readyAt: at } });
}

/** La cocina marca todo lo pendiente de una comanda como listo. */
export async function markOrderReady(tx: Tx, orderId: number, at = new Date()) {
  await tx.kitchenItem.updateMany({ where: { orderId, status: "PENDING" }, data: { status: "READY", readyAt: at } });
}

/** Deshace un "listo" marcado por error. */
export async function undoItem(tx: Tx, id: number) {
  const item = await tx.kitchenItem.findUnique({ where: { id } });
  if (!item || item.status !== "READY") return;
  const pending = await tx.kitchenItem.findFirst({
    where: { orderId: item.orderId, productId: item.productId, status: "PENDING" },
  });
  if (pending) {
    // Si mientras tanto pidieron más del mismo producto, se juntan en una sola línea.
    await tx.kitchenItem.update({ where: { id: pending.id }, data: { quantity: { increment: item.quantity } } });
    await tx.kitchenItem.delete({ where: { id } });
  } else {
    await tx.kitchenItem.update({ where: { id }, data: { status: "PENDING", readyAt: null } });
  }
}

/** El mesero confirma que ya llevó a la mesa lo que estaba listo. */
export async function markTableServed(tx: Tx, tableId: number) {
  await tx.kitchenItem.updateMany({ where: { status: "READY", order: { tableId } }, data: { status: "SERVED" } });
}

/** Marca como entregado (servido) lo que estaba listo de un pedido concreto. */
export async function markOrderServed(tx: Tx, orderId: number) {
  await tx.kitchenItem.updateMany({ where: { orderId, status: "READY" }, data: { status: "SERVED" } });
}
