"use server";

// Eventos y encargos: cotización con líneas de precio editable, estados y anticipos.
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { rootPrisma } from "@/lib/prisma-base";
import { requireAdmin } from "@/lib/session";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";
import { OpError, runOp, type Tx } from "@/lib/ops/db";
import { lockOpenShift } from "@/lib/cash-movements";
import { chargeEventSale, type EventChargeInput, type EventChargeResult } from "@/lib/ops/event-charge";
import {
  EVENT_PAYMENT_METHOD_LABEL,
  EVENT_STATUS_LABEL,
  MAX_EVENT_ITEMS,
  cleanEventTypes,
  eventBalance,
  eventTotal,
  parseEventDate,
  round2,
} from "@/lib/events";

type Result = { success: boolean; error?: string; id?: number };
const clean = (v: unknown, max = 120) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const money = (v: unknown) => round2(Number(v));

function refresh(id?: number) {
  revalidatePath("/admin/eventos");
  if (id) revalidatePath(`/admin/eventos/${id}`);
  // Los anticipos en efectivo cambian la caja del turno (punto de venta y Reportes → Caja)
  revalidatePath("/admin/reportes", "layout");
  revalidatePath("/", "layout");
}

async function guard<T extends Result>(fn: () => Promise<T>): Promise<T | Result> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof OpError) return { success: false, error: e.message };
    throw e;
  }
}

async function requireEvents() {
  if (!(await getRestaurant())?.eventsEnabled) throw new OpError("Los eventos están apagados (Ajustes → Eventos)");
}

/** Bloquea el evento (FOR UPDATE) para que dos personas no cambien sus anticipos a la vez. */
async function lockEvent(tx: Tx, id: number) {
  const rid = await currentRestaurantId();
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT id FROM "Event" WHERE id = ${id} AND "restaurantId" = ${rid} FOR UPDATE`;
  if (!rows.length) throw new OpError("El evento no existe");
  return tx.event.findUniqueOrThrow({ where: { id } });
}

async function recomputePaid(tx: Tx, eventId: number) {
  const sum = await tx.eventPayment.aggregate({ where: { eventId, status: "ACTIVE" }, _sum: { amount: true } });
  const paid = round2(sum._sum.amount ?? 0);
  await tx.event.update({ where: { id: eventId }, data: { paid } });
  return paid;
}

// ---------------------------------------------------------------------------
// Ajustes
// ---------------------------------------------------------------------------

export async function saveEventSettings(input: { enabled: boolean; types: string[]; quoteTerms: string }): Promise<Result> {
  await requireAdmin("OWNER");
  const types = cleanEventTypes(Array.isArray(input.types) ? input.types : []);
  if (input.enabled && types.length === 0) return { success: false, error: "Deja al menos un tipo de evento" };
  await rootPrisma.restaurant.update({
    where: { id: await currentRestaurantId() },
    data: { eventsEnabled: !!input.enabled, eventTypes: types, quoteTerms: String(input.quoteTerms ?? "").trim().slice(0, 800) },
  });
  revalidatePath("/admin", "layout");
  return { success: true };
}

// ---------------------------------------------------------------------------
// Evento y cotización
// ---------------------------------------------------------------------------

export interface EventItemInput {
  productId: number | null;
  name: string;
  quantity: number;
  unitPrice: number;
}

export interface EventInput {
  type: string;
  title: string;
  customerName: string;
  customerPhone: string;
  day: string; // YYYY-MM-DD
  time: string; // HH:MM
  guests: number | null;
  place: string;
  notes: string;
  items: EventItemInput[];
}

async function build(input: EventInput, currentType?: string) {
  const restaurant = await getRestaurant();
  const types = restaurant?.eventTypes ?? [];
  const type = clean(input.type, 40);
  // Se acepta el tipo que ya tenía el evento aunque luego se haya quitado de la lista
  if (!types.includes(type) && type !== currentType) throw new OpError("Elige el tipo de evento");
  const customerName = clean(input.customerName, 80);
  if (customerName.length < 2) throw new OpError("Escribe el nombre del cliente");
  const date = parseEventDate(String(input.day ?? ""), String(input.time ?? ""));
  if (!date) throw new OpError("Elige la fecha del evento");
  let guests: number | null = null;
  if (input.guests !== null && input.guests !== undefined && String(input.guests) !== "") {
    guests = Math.round(Number(input.guests));
    if (!(guests > 0 && guests <= 100_000)) throw new OpError("El número de personas no es válido");
  }

  const raw = Array.isArray(input.items) ? input.items : [];
  if (raw.length === 0) throw new OpError("Agrega al menos una línea a la cotización");
  if (raw.length > MAX_EVENT_ITEMS) throw new OpError(`Máximo ${MAX_EVENT_ITEMS} líneas`);
  const productIds = [...new Set(raw.map((i) => Number(i.productId)).filter((id) => Number.isInteger(id) && id > 0))];
  const known = new Set(
    productIds.length ? (await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true } })).map((p) => p.id) : []
  );
  const items = raw.map((i, position) => {
    const name = clean(i.name, 120);
    if (name.length < 2) throw new OpError(`Línea ${position + 1}: escribe qué es`);
    const quantity = round2(Number(i.quantity));
    if (!(quantity > 0 && quantity <= 100_000)) throw new OpError(`${name}: la cantidad no es válida`);
    const unitPrice = money(i.unitPrice);
    if (!(unitPrice >= 0 && unitPrice <= 10_000_000)) throw new OpError(`${name}: el precio no es válido`);
    const pid = Number(i.productId);
    return { productId: known.has(pid) ? pid : null, name, quantity, unitPrice, position };
  });

  return {
    type,
    title: clean(input.title, 100),
    customerName,
    customerPhone: clean(input.customerPhone, 30),
    date,
    guests,
    place: clean(input.place, 100),
    notes: String(input.notes ?? "").trim().slice(0, 1000),
    total: eventTotal(items),
    items,
  };
}

export async function saveEvent(id: number | null, input: EventInput): Promise<Result> {
  const me = await requireAdmin();
  return guard(async () => {
    await requireEvents();
    if (id) {
      const current = await prisma.event.findUnique({ where: { id } });
      if (!current) throw new OpError("El evento no existe");
      const { items, ...data } = await build(input, current.type);
      await runOp(async (tx) => {
        const locked = await lockEvent(tx, id);
        if (locked.status === "CANCELLED" || locked.status === "DONE") {
          throw new OpError(`Un evento ${EVENT_STATUS_LABEL[locked.status].toLowerCase()} no se puede editar`);
        }
        if (data.total + 0.001 < locked.paid) throw new OpError("El total no puede quedar menor que los anticipos recibidos");
        await tx.eventItem.deleteMany({ where: { eventId: id } });
        await tx.event.update({ where: { id }, data: { ...data, items: { create: items } } });
      });
      refresh(id);
      return { success: true, id };
    }

    const data = await build(input);
    // Número de cotización del restaurante: el siguiente libre (si dos chocan, se reintenta)
    for (let attempt = 0; ; attempt++) {
      try {
        const created = await runOp(async (tx) => {
          const last = await tx.event.aggregate({ _max: { number: true } });
          const { items, ...rest } = data;
          return tx.event.create({ data: { ...rest, number: (last._max.number ?? 0) + 1, createdBy: me.name, items: { create: items } } });
        });
        refresh();
        return { success: true, id: created.id };
      } catch (e) {
        if (attempt < 3 && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") continue;
        throw e;
      }
    }
  });
}

const TRANSITIONS: Record<string, string[]> = {
  QUOTE: ["CONFIRMED", "CANCELLED"],
  // A "Realizado" se llega cobrando el evento (chargeEvent): queda la venta con su factura
  CONFIRMED: ["QUOTE", "CANCELLED"],
  DONE: ["CONFIRMED"],
  CANCELLED: ["QUOTE"],
};

export async function setEventStatus(id: number, status: string, reason = ""): Promise<Result> {
  await requireAdmin();
  return guard(async () => {
    await requireEvents();
    const why = clean(reason, 200);
    await runOp(async (tx) => {
      const e = await lockEvent(tx, id);
      if (!TRANSITIONS[e.status]?.includes(status)) {
        throw new OpError(`No se puede pasar de ${EVENT_STATUS_LABEL[e.status]} a ${EVENT_STATUS_LABEL[status] ?? status}`);
      }
      if (e.paymentId) throw new OpError("El evento ya se cobró: su venta y su factura quedan como están");
      if (status === "CANCELLED" && why.length < 3) throw new OpError("Escribe el motivo de la cancelación");
      await tx.event.update({ where: { id }, data: { status, cancelReason: status === "CANCELLED" ? why : null } });
    });
    refresh(id);
    return { success: true };
  });
}

// ---------------------------------------------------------------------------
// Anticipos
// ---------------------------------------------------------------------------

/**
 * Turno de caja para un anticipo. Con turnos encendidos el efectivo entra a una caja abierta:
 * la elegida, o la única abierta. Transferencia y tarjeta quedan en el turno solo como referencia
 * (si hay una sola caja abierta o se eligió una).
 */
async function pickShift(tx: Tx, method: string, wanted: number | null | undefined, purpose: "in" | "out") {
  const open = await tx.cashShift.findMany({ where: { status: "OPEN" }, select: { id: true } });
  const cash = method === "CASH";
  let shiftId: number | null = null;
  if (wanted && open.some((s) => s.id === wanted)) shiftId = wanted;
  else if (open.length === 1) shiftId = open[0].id;
  else if (cash && open.length === 0) {
    throw new OpError(
      purpose === "in"
        ? "No hay turno de caja abierto: abre uno en el punto de venta para recibir el efectivo"
        : "El turno donde entró el efectivo ya cerró y no hay otro abierto: abre un turno para devolverlo"
    );
  } else if (cash) throw new OpError(purpose === "in" ? "Elige en qué caja entra el efectivo" : "Elige de qué caja sale la devolución");
  // Que no se cierre mientras tanto
  if (shiftId && !(await lockOpenShift(tx, shiftId))) {
    if (cash) throw new OpError("Ese turno de caja se acaba de cerrar: vuelve a intentarlo");
    shiftId = null;
  }
  return shiftId;
}

/** Siguiente número de comprobante de pago del restaurante (con candado para que dos no choquen). */
async function nextReceiptNumber(tx: Tx) {
  const rid = await currentRestaurantId();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${rid}, 7101)`;
  const last = await tx.eventPayment.aggregate({ _max: { number: true } });
  return (last._max.number ?? 0) + 1;
}

const depositReason = (e: { number: number; customerName: string }, receipt: number) =>
  clean(`Cotización #${e.number} · ${e.customerName} · comprobante #${receipt}`, 200);

export async function addEventPayment(
  eventId: number,
  input: { amount: number; method: string; reference: string; shiftId?: number | null }
): Promise<Result & { confirmed?: boolean; paymentId?: number }> {
  const me = await requireAdmin();
  return guard(async () => {
    await requireEvents();
    const amount = money(input.amount);
    if (!(amount > 0)) throw new OpError("Escribe el monto del anticipo");
    if (!EVENT_PAYMENT_METHOD_LABEL[input.method]) throw new OpError("Elige cómo pagó");
    const shifts = (await getRestaurant())?.shiftsEnabled === true;
    let confirmed = false;
    const payment = await runOp(async (tx) => {
      const e = await lockEvent(tx, eventId);
      if (e.status === "CANCELLED") throw new OpError("El evento está cancelado");
      if (e.paymentId || e.status === "DONE") throw new OpError("El evento ya se cobró");
      if (amount > eventBalance(e) + 0.001) throw new OpError(`Pasa del saldo pendiente`);
      const shiftId = shifts ? await pickShift(tx, input.method, input.shiftId, "in") : null;
      const number = await nextReceiptNumber(tx);
      const p = await tx.eventPayment.create({
        data: { eventId, number, shiftId, amount, method: input.method, reference: clean(input.reference, 60), receivedBy: me.name },
      });
      // El efectivo entra a la caja del turno: cuenta en el esperado del cierre, aparte de las ventas
      if (shiftId && input.method === "CASH") {
        await tx.cashMovement.create({
          data: { shiftId, type: "EVENT_DEPOSIT", amount, reason: depositReason(e, number), userName: me.name, eventPaymentId: p.id },
        });
      }
      await recomputePaid(tx, eventId);
      // Con el primer anticipo la cotización queda confirmada
      if (e.status === "QUOTE") {
        await tx.event.update({ where: { id: eventId }, data: { status: "CONFIRMED" } });
        confirmed = true;
      }
      return p;
    });
    refresh(eventId);
    return { success: true, confirmed, paymentId: payment.id };
  });
}

/**
 * Anula un anticipo. Si fue en efectivo y su turno sigue abierto, se anula también la entrada a la caja;
 * si ese turno ya cerró (el efectivo ya se contó), se anota la devolución como salida del turno abierto.
 */
export async function voidEventPayment(paymentId: number, reason: string, shiftId?: number | null): Promise<Result> {
  const me = await requireAdmin();
  return guard(async () => {
    await requireEvents();
    const why = clean(reason, 200);
    if (why.length < 3) throw new OpError("Escribe el motivo de la anulación");
    const p = await prisma.eventPayment.findUnique({ where: { id: paymentId } });
    if (!p) throw new OpError("El anticipo no existe");
    await runOp(async (tx) => {
      const e = await lockEvent(tx, p.eventId);
      const fresh = await tx.eventPayment.findUniqueOrThrow({ where: { id: paymentId } });
      if (fresh.status !== "ACTIVE") throw new OpError("Ese anticipo ya estaba anulado");
      if (e.paymentId) throw new OpError("El evento ya se cobró: el anticipo forma parte de su factura");
      const deposit = await tx.cashMovement.findFirst({ where: { eventPaymentId: paymentId, type: "EVENT_DEPOSIT", status: "ACTIVE" } });
      if (deposit) {
        if (await lockOpenShift(tx, deposit.shiftId)) {
          await tx.cashMovement.update({ where: { id: deposit.id }, data: { status: "VOID", voidReason: `Anticipo anulado: ${why}` } });
        } else {
          const out = await pickShift(tx, "CASH", shiftId, "out");
          await tx.cashMovement.create({
            data: {
              shiftId: out!,
              type: "EVENT_REFUND",
              amount: fresh.amount,
              reason: clean(`Devolución · ${depositReason(e, fresh.number ?? 0)} · ${why}`, 200),
              userName: me.name,
              eventPaymentId: paymentId,
            },
          });
        }
      }
      await tx.eventPayment.update({ where: { id: paymentId }, data: { status: "VOID", voidReason: why } });
      await recomputePaid(tx, p.eventId);
    });
    refresh(p.eventId);
    return { success: true };
  });
}

// ---------------------------------------------------------------------------
// Cobrar el evento: una sola factura por el total, descontando los anticipos
// ---------------------------------------------------------------------------

export async function chargeEvent(
  eventId: number,
  input: EventChargeInput & { shiftId?: number | null }
): Promise<Result & { charge?: EventChargeResult }> {
  await requireAdmin();
  return guard(async () => {
    await requireEvents();
    const shifts = (await getRestaurant())?.shiftsEnabled === true;
    const charge = await runOp(async (tx) => {
      const e = await lockEvent(tx, eventId);
      if (e.paymentId) throw new OpError("Este evento ya se cobró");
      if (e.status !== "QUOTE" && e.status !== "CONFIRMED") {
        throw new OpError(`Un evento ${EVENT_STATUS_LABEL[e.status].toLowerCase()} no se puede cobrar`);
      }
      // Con turnos, la venta queda en el turno abierto (como un cobro del punto de venta)
      let shiftId: number | null = null;
      if (shifts) {
        const open = await tx.cashShift.findMany({ where: { status: "OPEN" }, select: { id: true } });
        if (open.length === 0) throw new OpError("No hay turno de caja abierto: abre uno en el punto de venta para cobrar el evento");
        if (input.shiftId && open.some((o) => o.id === input.shiftId)) shiftId = input.shiftId;
        else if (open.length === 1) shiftId = open[0].id;
        else throw new OpError("Elige en qué caja se cobra");
        if (!(await lockOpenShift(tx, shiftId))) throw new OpError("Ese turno de caja se acaba de cerrar: vuelve a intentarlo");
      }
      const result = await chargeEventSale(tx, e, input, shiftId);
      await tx.event.update({ where: { id: eventId }, data: { status: "DONE", paymentId: result.paymentId } });
      return result;
    });
    refresh(eventId);
    return { success: true, charge };
  });
}
