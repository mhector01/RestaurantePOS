// Aplica las operaciones que un aparato hizo sin conexión (POST /api/sync/push).
//
// - Cada operación trae un opId (UUID) que pone el aparato. Se aplica en su propia transacción
//   junto con su registro en SyncOperation, así que si llega dos veces la segunda solo devuelve
//   el resultado guardado.
// - Se aplican en el orden en que llegan. Si una falla por algo pasajero (la base no responde),
//   se detiene ahí y el aparato reintenta desde esa operación.
// - Estados: APPLIED (aplicada), CONFLICT (aplicada o registrada, pero el encargado debe revisarla)
//   y REJECTED (no se pudo aplicar; queda guardada con su contenido para revisión).
// Las reglas de conflicto están en docs/plan-offline-fase1.md (sección 5).
import { Prisma, type Device, type Order } from "@prisma/client";
import prisma from "@/lib/prisma";
import type { ComboSelection } from "@/lib/combos";
import type { DiscountInput } from "@/lib/discounts";
import type { TipInput } from "@/lib/tips";
import { lockTable, OpError, runOp, type OpContext, type Tx } from "@/lib/ops/db";
import * as kitchen from "@/lib/ops/kitchen";
import * as orders from "@/lib/ops/order";
import { charge, type DeviceLine, type InvoiceCustomer, type PayExtra } from "@/lib/ops/charge";

export const OP_TYPES = [
  "order.open",
  "order.addItem",
  "order.removeItem",
  "order.setName",
  "order.clear",
  "order.cancelTakeout",
  "kitchen.orderReady",
  "kitchen.orderServed",
  "payment.charge",
] as const;
export type OpType = (typeof OP_TYPES)[number];

export const MAX_OPS_PER_PUSH = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Margen para relojes adelantados: una hora "del futuro" mayor a esto se toma como la hora de llegada. */
const CLOCK_SKEW_MS = 5 * 60_000;

export interface IncomingOp {
  opId: string;
  type: string;
  clientAt: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
}

export type OpStatus = "APPLIED" | "CONFLICT" | "REJECTED";
export interface OpOutcome {
  opId: string;
  status: OpStatus;
  result?: unknown;
  error?: string;
}

type Applied = { status: Exclude<OpStatus, "REJECTED">; result: Record<string, unknown> };

const applied = (result: Record<string, unknown> = {}): Applied => ({ status: "APPLIED", result });
const conflict = (reason: string, result: Record<string, unknown> = {}): Applied => ({
  status: "CONFLICT",
  result: { ...result, reason },
});

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : NaN);
const int = (v: unknown) => (Number.isInteger(v) ? (v as number) : NaN);

/**
 * Cuenta a la que se refiere el aparato. Si al abrirla la mesa ya tenía una cuenta abierta en el
 * servidor, se juntaron: el uid del aparato apunta a esa cuenta (guardado en su order.open).
 */
async function resolveOrder(tx: Tx, uid: unknown): Promise<Order | null> {
  if (typeof uid !== "string" || !UUID_RE.test(uid)) throw new OpError("Cuenta no válida.");
  const own = await tx.order.findFirst({ where: { uid } });
  if (own) return own;
  const open = await tx.syncOperation.findFirst({
    where: { type: "order.open", payload: { path: ["orderUid"], equals: uid } },
    orderBy: { id: "asc" },
  });
  const mergedInto = (open?.result as { orderId?: number } | null)?.orderId;
  return mergedInto ? tx.order.findUnique({ where: { id: mergedInto } }) : null;
}

async function requireOrder(tx: Tx, uid: unknown) {
  const order = await resolveOrder(tx, uid);
  if (!order) throw new OpError("La cuenta no existe en el servidor.");
  return order;
}

/** Mesero que tenía la sesión en el aparato (debe ser de este restaurante). */
async function waiterContext(tx: Tx, waiterId: unknown): Promise<OpContext> {
  const id = int(waiterId);
  if (Number.isNaN(id)) return { waiterId: null, waiterName: null };
  const user = await tx.user.findUnique({ where: { id }, select: { id: true, name: true } });
  return user ? { waiterId: user.id, waiterName: user.name } : { waiterId: null, waiterName: null };
}

async function applyOne(tx: Tx, device: Device, type: OpType, p: IncomingOp["payload"], at: Date): Promise<Applied> {
  const ctx = await waiterContext(tx, p?.waiterId);
  switch (type) {
    case "order.open": {
      if (await resolveOrder(tx, p.orderUid)) return applied({ duplicate: true });
      const base = { uid: p.orderUid as string, deviceId: device.id, createdAt: at, syncedAt: new Date(), userId: ctx.waiterId };
      if (p.takeout) {
        const counter =
          (await tx.table.findFirst({ where: { number: 0 } })) ?? (await tx.table.create({ data: { number: 0 } }));
        const created = await tx.order.create({
          data: { ...base, tableId: counter.id, name: orders.cleanName(String(p.name ?? "")) || "Para llevar", phone: orders.cleanPhone(p.phone) },
        });
        return applied({ orderId: created.id });
      }
      const tableId = int(p.tableId);
      if (Number.isNaN(tableId) || !(await lockTable(tx, tableId))) throw new OpError("La mesa no existe.");
      const name = orders.cleanName(String(p.name ?? "")) || null;
      const existing = await tx.order.findFirst({ where: { tableId, status: "OPEN" } });
      if (existing) {
        // La mesa ya tenía cuenta en el servidor (alguien la abrió en línea): se juntan en esa
        if (name && !existing.name) await tx.order.update({ where: { id: existing.id }, data: { name } });
        return applied({ orderId: existing.id, merged: true });
      }
      const created = await tx.order.create({ data: { ...base, tableId, name } });
      await tx.table.update({ where: { id: tableId }, data: { status: "OCCUPIED" } });
      return applied({ orderId: created.id });
    }

    case "order.addItem": {
      const order = await requireOrder(tx, p.orderUid);
      if (order.status !== "OPEN") return conflict("Se agregaron productos a una cuenta que ya estaba cobrada.", { orderId: order.id });
      const quantity = Math.max(1, Math.min(99, int(p.quantity) || 1));
      const price = num(p.price);
      let last: Awaited<ReturnType<typeof orders.addItem>> | null = null;
      for (let i = 0; i < quantity; i++) {
        last = await orders.addItem(tx, ctx, {
          tableId: order.tableId,
          productId: int(p.productId),
          orderId: order.id,
          selection: (p.selection ?? undefined) as ComboSelection | undefined,
          price: Number.isNaN(price) ? undefined : price,
        });
        if ("error" in last) throw new OpError(last.error);
      }
      const r = last as { price: number; listPrice: number };
      return Math.abs(r.price - r.listPrice) >= 0.005
        ? conflict("El precio del aparato es distinto al del menú; se respetó el del aparato.", { orderId: order.id, price: r.price, listPrice: r.listPrice })
        : applied({ orderId: order.id });
    }

    case "order.removeItem": {
      const order = await requireOrder(tx, p.orderUid);
      if (order.status !== "OPEN") return conflict("Se quitaron productos de una cuenta que ya estaba cobrada.", { orderId: order.id });
      let left = Math.max(1, int(p.quantity) || 1);
      const items = await tx.orderItem.findMany({
        where: { orderId: order.id, productId: int(p.productId), variant: String(p.variant ?? "") },
        orderBy: { id: "asc" },
      });
      const price = num(p.price);
      for (const item of items) {
        if (!Number.isNaN(price) && Math.abs(item.price - price) >= 0.005) continue;
        while (left > 0 && (await tx.orderItem.findUnique({ where: { id: item.id } }))) {
          await orders.removeOne(tx, item.id, order.tableId);
          left--;
        }
      }
      return left > 0
        ? conflict(`No quedaban suficientes en la cuenta: faltaron ${left} por quitar.`, { orderId: order.id })
        : applied({ orderId: order.id });
    }

    case "order.setName": {
      const order = await requireOrder(tx, p.orderUid);
      const r = await orders.setName(tx, ctx, { tableId: order.tableId, orderId: order.id, name: String(p.name ?? ""), phone: p.phone });
      if (!r.success) throw new OpError(r.error);
      return applied({ orderId: order.id });
    }

    case "order.clear": {
      const order = await requireOrder(tx, p.orderUid);
      if (order.status !== "OPEN") return conflict("Se vació una cuenta que ya estaba cobrada.", { orderId: order.id });
      await orders.clearOrder(tx, order.id, order.tableId);
      return applied({ orderId: order.id });
    }

    case "order.cancelTakeout": {
      const order = await resolveOrder(tx, p.orderUid);
      if (!order) return applied({ duplicate: true });
      const r = await orders.cancelTakeout(tx, order.id);
      return r.success ? applied({ orderId: order.id }) : conflict(r.error, { orderId: order.id });
    }

    case "kitchen.orderReady": {
      const order = await requireOrder(tx, p.orderUid);
      await kitchen.markOrderReady(tx, order.id, at);
      return applied({ orderId: order.id });
    }

    case "kitchen.orderServed": {
      const order = await requireOrder(tx, p.orderUid);
      await kitchen.markOrderServed(tx, order.id);
      return applied({ orderId: order.id });
    }

    case "payment.charge": {
      if (typeof p.paymentUid !== "string" || !UUID_RE.test(p.paymentUid)) throw new OpError("Pago no válido.");
      const done = await tx.payment.findFirst({ where: { uid: p.paymentUid } });
      if (done) return applied({ paymentId: done.id, duplicate: true });
      const order = await requireOrder(tx, p.orderUid);
      const lines: DeviceLine[] = Array.isArray(p.lines)
        ? p.lines.map((l: DeviceLine) => ({
            productId: int(l?.productId),
            variant: String(l?.variant ?? ""),
            price: num(l?.price),
            quantity: int(l?.quantity),
            parts: Array.isArray(l?.parts)
              ? l.parts.map((x) => ({ productId: int(x?.productId), quantity: int(x?.quantity), slotName: String(x?.slotName ?? "") }))
              : [],
          }))
        : [];
      const invoice =
        p.invoice && Number.isInteger(p.invoice.blockId) && Number.isInteger(p.invoice.sequence)
          ? { blockId: p.invoice.blockId as number, sequence: p.invoice.sequence as number }
          : null;
      if (invoice && !device.canInvoice) throw new OpError("Este aparato no está autorizado para facturar.");
      const res = await charge(tx, ctx, {
        orderId: order.id,
        mesaId: order.tableId,
        method: String(p.method ?? "CASH"),
        extra: (p.extra ?? null) as PayExtra | null,
        customer: (p.customer ?? undefined) as InvoiceCustomer,
        discount: (p.discount ?? null) as DiscountInput | null,
        tip: (p.tip ?? null) as TipInput | null,
        device: {
          deviceId: device.id,
          at,
          paymentUid: p.paymentUid,
          shiftId: Number.isSafeInteger(p.shiftId) ? p.shiftId : null,
          lines,
          invoice,
          authorizedBy: typeof p.authorizedBy === "string" ? p.authorizedBy : null,
          expectedAmount: Number.isFinite(p.expectedAmount) ? p.expectedAmount : null,
        },
      });
      const result = { paymentId: res.id, amount: res.amount, invoiceNumber: res.invoice?.number ?? null, orderId: order.id };
      return res.conflicts.length ? conflict(res.conflicts.join(" "), result) : applied(result);
    }
  }
}

/** Mensaje para guardar con una operación rechazada. */
function rejectionMessage(e: unknown) {
  if (e instanceof OpError) return e.message;
  if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
    return "Dato repetido en el servidor (por ejemplo, un número de factura que ya estaba registrado).";
  }
  if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2003" || e.code === "P2025")) {
    return "La operación se refiere a algo que ya no existe en el servidor.";
  }
  if (e instanceof Error && e.message.includes("tenant_guard")) return "La operación se refiere a datos de otro restaurante.";
  return null; // pasajero o desconocido: no se marca como rechazada, el aparato reintenta
}

/**
 * Aplica un lote de operaciones de un aparato, en orden.
 * Devuelve el resultado de cada una y, si se detuvo por un error pasajero, desde dónde reintentar.
 */
export async function applyOperations(device: Device, ops: IncomingOp[]): Promise<{ results: OpOutcome[]; retryFrom?: number }> {
  const results: OpOutcome[] = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const opId = String(op?.opId ?? "");
    if (!UUID_RE.test(opId)) {
      results.push({ opId, status: "REJECTED", error: "opId no válido (debe ser un UUID)." });
      continue;
    }

    const stored = await prisma.syncOperation.findFirst({ where: { opId } });
    if (stored) {
      results.push({ opId, status: stored.status as OpStatus, result: stored.result ?? undefined });
      continue;
    }

    const clientAtRaw = new Date(op.clientAt);
    const type = OP_TYPES.includes(op.type as OpType) ? (op.type as OpType) : null;
    const payload = op.payload && typeof op.payload === "object" ? op.payload : {};
    const record = (status: OpStatus, result: unknown) => ({
      opId,
      deviceId: device.id,
      type: String(op.type ?? "").slice(0, 60),
      payload: payload as Prisma.InputJsonValue,
      clientAt: Number.isNaN(clientAtRaw.getTime()) ? new Date() : clientAtRaw,
      status,
      result: (result ?? Prisma.JsonNull) as Prisma.InputJsonValue,
    });

    try {
      if (!type) throw new OpError(`Tipo de operación desconocido: ${String(op.type)}`);
      if (Number.isNaN(clientAtRaw.getTime())) throw new OpError("Fecha de la operación no válida.");
      const at = clientAtRaw.getTime() > Date.now() + CLOCK_SKEW_MS ? new Date() : clientAtRaw;
      const out = await runOp(async (tx) => {
        const r = await applyOne(tx, device, type, payload, at);
        await tx.syncOperation.create({ data: record(r.status, r.result) });
        return r;
      });
      results.push({ opId, status: out.status, result: out.result });
    } catch (e) {
      // ¿La aplicó otra petición al mismo tiempo (el aparato reintentó)? Entonces vale ese resultado.
      const raced = await prisma.syncOperation.findFirst({ where: { opId } });
      if (raced) {
        results.push({ opId, status: raced.status as OpStatus, result: raced.result ?? undefined });
        continue;
      }
      const message = rejectionMessage(e);
      if (message === null) {
        console.error("[sync] error pasajero aplicando operación", opId, op.type, e);
        return { results, retryFrom: i };
      }
      await prisma.syncOperation.create({ data: record("REJECTED", { error: message }) }).catch(() => {});
      results.push({ opId, status: "REJECTED", error: message });
    }
  }
  return { results };
}
