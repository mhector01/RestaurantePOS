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
import type { RemovalLog } from "@/lib/ops/removals";
import { charge, type DeviceLine, type InvoiceCustomer, type PayExtra } from "@/lib/ops/charge";
import { addMovementTx, closeShiftTx, lockShiftForClose, openShiftTx } from "@/lib/ops/cash";
import { canHandleCash, movementSign } from "@/lib/cash";
import { registerForDevice } from "@/lib/cash-server";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";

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
  "shift.open",
  "shift.movement",
  "shift.close",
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

/**
 * Turno al que se refiere el aparato: el id del servidor, o el uid de un turno que abrió sin conexión
 * (su shift.open guardó el id; si la caja ya tenía turno, es el de ese turno).
 */
async function resolveShift(tx: Tx, p: IncomingOp["payload"]): Promise<number | null> {
  if (Number.isSafeInteger(p.shiftId) && p.shiftId > 0 && p.shiftId <= 2147483647) return p.shiftId as number;
  if (typeof p.shiftUid !== "string" || !UUID_RE.test(p.shiftUid)) return null;
  const open = await tx.syncOperation.findFirst({
    where: { type: "shift.open", status: { in: ["APPLIED", "CONFLICT"] }, payload: { path: ["shiftUid"], equals: p.shiftUid } },
    orderBy: { id: "asc" },
  });
  const id = (open?.result as { shiftId?: number } | null)?.shiftId;
  return Number.isSafeInteger(id) ? (id as number) : null;
}

/** Quién hizo algo de caja en el aparato. Si ya no existe, queda su nombre (sin permisos). */
async function cashPerson(tx: Tx, id: unknown, name: unknown) {
  const uid = int(id);
  const user = Number.isNaN(uid) ? null : await tx.user.findUnique({ where: { id: uid }, select: { id: true, name: true, role: true, canHandleCash: true } });
  if (user) return { id: user.id, name: user.name, cashier: canHandleCash(user), manager: user.role === "ADMIN" };
  return { id: null, name: String(name ?? "").trim().slice(0, 60) || "Aparato", cashier: false, manager: false };
}

/**
 * Quitar productos con el ajuste de autorización encendido: lo hecho en el aparato se respeta y se registra,
 * pero si no lo hizo ni lo autorizó un encargado queda para revisión. Ajuste apagado: nada de esto.
 */
async function removalLog(tx: Tx, p: IncomingOp["payload"], at: Date): Promise<{ log?: RemovalLog; problem?: string }> {
  if (!(await getRestaurant())?.removalPin) return {};
  const by = await cashPerson(tx, p.waiterId, null);
  const auth = p.authorizedById != null ? await cashPerson(tx, p.authorizedById, p.authorizedByName) : null;
  const manager = auth?.manager ? auth : by.manager ? by : null;
  return {
    log: { userName: by.name, authorizedByName: manager?.name ?? null, at, offline: true },
    problem: manager ? undefined : `${by.name} quitó productos sin autorización de un encargado.`,
  };
}

/** Turno de la caja de este aparato (bloqueado para que no cambie mientras se aplica la operación). */
async function deviceShift(tx: Tx, device: Device, shiftId: number, lock: "share" | "update") {
  const registerId = await registerForDevice(tx, device.registerId);
  const rid = await currentRestaurantId();
  const shift =
    lock === "update"
      ? await lockShiftForClose(tx, { shiftId })
      : (
          await tx.$queryRaw<{ id: number; status: string; registerId: number }[]>`
            SELECT id, status, "registerId" FROM "CashShift" WHERE id = ${shiftId} AND "restaurantId" = ${rid} FOR SHARE`
        )[0] ?? null;
  if (!shift) throw new OpError("El turno de caja no existe en el servidor.");
  if (shift.registerId !== registerId) throw new OpError("El turno es de otra caja.");
  return shift;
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
      const { log, problem } = await removalLog(tx, p, at);
      let left = Math.max(1, int(p.quantity) || 1);
      const items = await tx.orderItem.findMany({
        where: { orderId: order.id, productId: int(p.productId), variant: String(p.variant ?? "") },
        orderBy: { id: "asc" },
      });
      const price = num(p.price);
      for (const item of items) {
        if (!Number.isNaN(price) && Math.abs(item.price - price) >= 0.005) continue;
        while (left > 0 && (await tx.orderItem.findUnique({ where: { id: item.id } }))) {
          await orders.removeOne(tx, item.id, order.tableId, log);
          left--;
        }
      }
      const problems = [left > 0 ? `No quedaban suficientes en la cuenta: faltaron ${left} por quitar.` : null, problem].filter(Boolean);
      return problems.length ? conflict(problems.join(" "), { orderId: order.id }) : applied({ orderId: order.id });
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
      const { log, problem } = await removalLog(tx, p, at);
      await orders.clearOrder(tx, order.id, order.tableId, log);
      return problem ? conflict(problem, { orderId: order.id }) : applied({ orderId: order.id });
    }

    case "order.cancelTakeout": {
      const order = await resolveOrder(tx, p.orderUid);
      if (!order) return applied({ duplicate: true });
      const { log, problem } = await removalLog(tx, p, at);
      const r = await orders.cancelTakeout(tx, order.id, log);
      if (!r.success) return conflict(r.error, { orderId: order.id });
      return problem ? conflict(problem, { orderId: order.id }) : applied({ orderId: order.id });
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
          shiftId: await resolveShift(tx, p),
          lines,
          invoice,
          authorizedBy: typeof p.authorizedBy === "string" ? p.authorizedBy : null,
          expectedAmount: Number.isFinite(p.expectedAmount) ? p.expectedAmount : null,
        },
      });
      const result = { paymentId: res.id, amount: res.amount, invoiceNumber: res.invoice?.number ?? null, orderId: order.id };
      return res.conflicts.length ? conflict(res.conflicts.join(" "), result) : applied(result);
    }

    // --- Turnos de caja hechos sin conexión (docs/plan-turnos-caja.md, "Sin conexión")
    case "shift.open": {
      if (!(await getRestaurant())?.shiftsEnabled) throw new OpError("Los turnos de caja están apagados.");
      if (typeof p.shiftUid !== "string" || !UUID_RE.test(p.shiftUid)) throw new OpError("Turno no válido.");
      const registerId = await registerForDevice(tx, device.registerId);
      if (!registerId) throw new OpError("El aparato no tiene una caja asignada.");
      const rid = await currentRestaurantId();
      const [open] = await tx.$queryRaw<{ id: number; openingCash: number }[]>`
        SELECT id, "openingCash" FROM "CashShift" WHERE "registerId" = ${registerId} AND "restaurantId" = ${rid} AND status = 'OPEN' FOR UPDATE`;
      // Alguien abrió la caja en línea mientras el aparato no tenía internet: todo va a ese turno
      if (open) {
        return conflict(
          `La caja ya tenía un turno abierto en el servidor (fondo ${open.openingCash.toFixed(2)}). Lo hecho sin conexión quedó en ese turno; el fondo del aparato era ${num(p.openingCash).toFixed(2)}.`,
          { shiftId: open.id, merged: true }
        );
      }
      const by = await cashPerson(tx, p.userId, p.userName);
      const shift = await openShiftTx(tx, { registerId, openingCash: num(p.openingCash), by, at });
      return by.cashier ? applied({ shiftId: shift.id }) : conflict(`${by.name} abrió el turno sin ser cajero ni encargado.`, { shiftId: shift.id });
    }

    case "shift.movement": {
      const shiftId = await resolveShift(tx, p);
      if (!shiftId) throw new OpError("El turno de este movimiento no existe en el servidor.");
      const shift = await deviceShift(tx, device, shiftId, "share");
      const by = await cashPerson(tx, p.userId, p.userName);
      const authorizedBy = p.authorizedById != null ? await cashPerson(tx, p.authorizedById, p.authorizedByName) : null;
      const mv = await addMovementTx(tx, {
        shiftId,
        type: String(p.type ?? ""),
        amount: num(p.amount),
        reason: String(p.reason ?? ""),
        category: typeof p.category === "string" ? p.category : null,
        by,
        authorizedBy: authorizedBy ? { id: authorizedBy.id, name: authorizedBy.name } : null,
        at,
      });
      const result = { movementId: mv.id, shiftId };
      const problems: string[] = [];
      if (shift.status !== "OPEN") problems.push("El turno ya estaba cerrado: el movimiento quedó anotado, pero no entra en su arqueo.");
      if (!by.cashier) problems.push(`${by.name} no es cajero ni encargado.`);
      const limit = (await getRestaurant())?.withdrawalLimit ?? 0;
      if (movementSign(mv.type) < 0 && mv.amount > limit && !by.manager && !authorizedBy?.manager) {
        problems.push("Salida arriba del límite sin autorización de un encargado.");
      }
      return problems.length ? conflict(problems.join(" "), result) : applied(result);
    }

    case "shift.close": {
      const shiftId = await resolveShift(tx, p);
      if (!shiftId) throw new OpError("El turno de este cierre no existe en el servidor.");
      const shift = await deviceShift(tx, device, shiftId, "update");
      if (shift.status !== "OPEN") {
        return conflict(`El turno ya se había cerrado en el servidor; este cierre (contado ${num(p.countedCash).toFixed(2)}) no se aplicó.`, { shiftId });
      }
      const by = await cashPerson(tx, p.userId, p.userName);
      const r = await closeShiftTx(tx, { shiftId, countedCash: num(p.countedCash), note: String(p.note ?? ""), by, at });
      const result = { shiftId, ...r };
      return by.cashier ? applied(result) : conflict(`${by.name} cerró el turno sin ser cajero ni encargado.`, result);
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
