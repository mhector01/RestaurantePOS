// Registro de lo que se quita de una cuenta, para los restaurantes que piden autorización
// (Restaurant.removalPin). Se guarda en la misma transacción que el borrado.
import type { Tx } from "@/lib/ops/db";

export type RemovalKind = "ITEM" | "CLEAR" | "CANCEL";

/** Quién lo quitó y quién lo autorizó. Sin esto (ajuste apagado) no se registra nada. */
export interface RemovalLog {
  userName: string;
  /** null = se hizo sin autorización (solo puede pasar en un aparato sin conexión). */
  authorizedByName: string | null;
  /** Hora del aparato, si se hizo sin conexión. */
  at?: Date;
  offline?: boolean;
}

/** Anota líneas de la cuenta que se van a quitar. Se llama ANTES de borrar (lee la cuenta y sus líneas). */
export async function logRemoval(
  tx: Tx,
  log: RemovalLog | undefined,
  input: { kind: RemovalKind; orderId: number; itemId?: number; quantity?: number }
) {
  if (!log) return;
  const order = await tx.order.findUnique({
    where: { id: input.orderId },
    include: {
      table: { select: { number: true } },
      items: {
        where: input.itemId ? { id: input.itemId } : {},
        orderBy: { id: "asc" },
        include: { product: { select: { name: true } }, parts: { include: { product: { select: { name: true } } } } },
      },
    },
  });
  if (!order) return;
  const base = {
    kind: input.kind,
    orderId: order.id,
    place: [order.table.number === 0 ? "Para llevar" : `Mesa ${order.table.number}`, order.name].filter(Boolean).join(" · "),
    userName: log.userName,
    authorizedByName: log.authorizedByName,
    offline: log.offline ?? false,
    ...(log.at ? { createdAt: log.at } : {}),
  };
  const rows = order.items.map((i) => {
    const quantity = input.quantity ?? i.quantity;
    return {
      ...base,
      product: i.product.name,
      detail: i.parts.map((p) => (p.quantity > 1 ? `${p.quantity}× ${p.product.name}` : p.product.name)).join(" · "),
      quantity,
      amount: Math.round(i.price * quantity * 100) / 100,
    };
  });
  // Cancelar un pedido para llevar vacío también queda anotado
  if (rows.length === 0 && input.kind === "CANCEL") rows.push({ ...base, product: "Pedido sin productos", detail: "", quantity: 0, amount: 0 });
  if (rows.length > 0) await tx.orderRemoval.createMany({ data: rows });
}
