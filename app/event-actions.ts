"use server";

// Eventos y encargos: cotización con líneas de precio editable, estados y anticipos.
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { rootPrisma } from "@/lib/prisma-base";
import { requireAdmin } from "@/lib/session";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";
import { OpError, runOp, type Tx } from "@/lib/ops/db";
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
  CONFIRMED: ["QUOTE", "DONE", "CANCELLED"],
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

export async function addEventPayment(
  eventId: number,
  input: { amount: number; method: string; reference: string }
): Promise<Result & { confirmed?: boolean }> {
  const me = await requireAdmin();
  return guard(async () => {
    await requireEvents();
    const amount = money(input.amount);
    if (!(amount > 0)) throw new OpError("Escribe el monto del anticipo");
    if (!EVENT_PAYMENT_METHOD_LABEL[input.method]) throw new OpError("Elige cómo pagó");
    let confirmed = false;
    await runOp(async (tx) => {
      const e = await lockEvent(tx, eventId);
      if (e.status === "CANCELLED") throw new OpError("El evento está cancelado");
      if (amount > eventBalance(e) + 0.001) throw new OpError(`Pasa del saldo pendiente`);
      await tx.eventPayment.create({
        data: { eventId, amount, method: input.method, reference: clean(input.reference, 60), receivedBy: me.name },
      });
      await recomputePaid(tx, eventId);
      // Con el primer anticipo la cotización queda confirmada
      if (e.status === "QUOTE") {
        await tx.event.update({ where: { id: eventId }, data: { status: "CONFIRMED" } });
        confirmed = true;
      }
    });
    refresh(eventId);
    return { success: true, confirmed };
  });
}

export async function voidEventPayment(paymentId: number, reason: string): Promise<Result> {
  await requireAdmin();
  return guard(async () => {
    await requireEvents();
    const why = clean(reason, 200);
    if (why.length < 3) throw new OpError("Escribe el motivo de la anulación");
    const p = await prisma.eventPayment.findUnique({ where: { id: paymentId } });
    if (!p) throw new OpError("El anticipo no existe");
    await runOp(async (tx) => {
      await lockEvent(tx, p.eventId);
      const fresh = await tx.eventPayment.findUniqueOrThrow({ where: { id: paymentId } });
      if (fresh.status !== "ACTIVE") throw new OpError("Ese anticipo ya estaba anulado");
      await tx.eventPayment.update({ where: { id: paymentId }, data: { status: "VOID", voidReason: why } });
      await recomputePaid(tx, p.eventId);
    });
    refresh(p.eventId);
    return { success: true };
  });
}
