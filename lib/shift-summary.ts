// Resumen de un turno de caja: ventas por forma de pago, propinas, movimientos y efectivo esperado.
// Lo usan el cierre (para guardar el esperado) y el reporte del turno.
import prisma from "@/lib/prisma";
import type { Tx } from "@/lib/ops/db";
import { movementSign } from "@/lib/cash";
import { paymentSplit } from "@/lib/payments";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface ShiftSummary {
  id: number;
  registerName: string;
  status: string;
  openedByName: string;
  openedAt: Date;
  closedByName: string | null;
  closedAt: Date | null;
  openingCash: number;
  /** Ventas (sin propina) por forma de pago. Un pago mixto se reparte entre efectivo y lo otro. */
  /** prepaid: parte de los eventos cobrados que ya se había pagado con anticipos (no entra ahora al cajón). */
  sales: { cash: number; card: number; transfer: number; prepaid: number; total: number };
  /** Cuántos cobros hubo de cada forma (un mixto cuenta aparte). */
  counts: { CASH: number; CARD: number; TRANSFER: number; MIXED: number; total: number };
  discounts: number;
  /** Cobros incorporados tras cerrar, fuera del arqueo original. */
  latePayments: { count: number; sales: number; cash: number };
  tips: { cash: number; other: number; total: number };
  tipsByWaiter: { name: string; amount: number }[];
  byWaiter: { name: string; total: number; count: number }[];
  movements: {
    id: number;
    type: string;
    amount: number;
    reason: string;
    userName: string;
    authorizedByName: string | null;
    status: string;
    voidReason: string | null;
    createdAt: Date;
  }[];
  /** Totales de movimientos activos por tipo. */
  moved: { WITHDRAWAL: number; EXPENSE: number; DEPOSIT: number; TIP_PAYOUT: number; EVENT_DEPOSIT: number; EVENT_REFUND: number };
  /**
   * Anticipos de eventos recibidos en este turno (no son venta: la venta se registra al cobrar el evento).
   * Los de efectivo ya están en los movimientos (EVENT_DEPOSIT); los demás solo se informan.
   */
  eventDeposits: {
    cash: number;
    other: number;
    items: { number: number | null; eventNumber: number; customer: string; method: string; amount: number; status: string }[];
  };
  /** Efectivo que debe haber: fondo + ventas y propinas en efectivo + entradas − salidas. */
  expectedCash: number;
  countedCash: number | null;
  difference: number | null;
  closeNote: string;
}

type Db = Tx | typeof prisma;

/** Calcula el resumen. Con `db` = transacción, lee dentro de ella (el cierre bloquea el turno antes). */
export async function shiftSummary(shiftId: number, db: Db = prisma): Promise<ShiftSummary | null> {
  const shift = await db.cashShift.findUnique({
    where: { id: shiftId },
    include: {
      register: { select: { name: true } },
      payments: { select: { amount: true, tip: true, method: true, cardAmount: true, mixedWith: true, prepaid: true, discount: true, syncedAt: true, order: { select: { id: true, user: { select: { name: true } } } } } },
      movements: { orderBy: { createdAt: "asc" } },
      eventPayments: {
        orderBy: { receivedAt: "asc" },
        select: { number: true, method: true, amount: true, status: true, event: { select: { number: true, customerName: true } } },
      },
    },
  });
  if (!shift) return null;

  const sales = { cash: 0, card: 0, transfer: 0, prepaid: 0, total: 0 };
  const counts = { CASH: 0, CARD: 0, TRANSFER: 0, MIXED: 0, total: 0 };
  const tips = { cash: 0, other: 0, total: 0 };
  let discounts = 0;
  const latePayments = { count: 0, sales: 0, cash: 0 };
  const tipsBy = new Map<string, number>();
  const waiters = new Map<string, { total: number; orders: Set<number> }>();
  for (const p of shift.payments) {
    const s = paymentSplit(p);
    // Llegó después de que el cierre se registró en el servidor (un cierre sin conexión llega después de closedAt)
    const closedAt = shift.closeRecordedAt ?? shift.closedAt;
    if (shift.status === "CLOSED" && closedAt && p.syncedAt && p.syncedAt > closedAt) {
      latePayments.count += 1;
      latePayments.sales += p.amount;
      latePayments.cash += s.cash + s.tipCash;
      continue;
    }
    sales.cash += s.cash;
    sales.card += s.card;
    sales.transfer += s.transfer;
    sales.prepaid += s.prepaid;
    sales.total += p.amount;
    tips.cash += s.tipCash;
    tips.other += s.tipCard + s.tipTransfer;
    discounts += p.discount;
    const m = p.method as keyof typeof counts;
    if (m in counts) counts[m] += 1;
    counts.total += 1;
    const who = p.order.user?.name ?? "Sin asignar";
    if (p.tip > 0) tipsBy.set(who, (tipsBy.get(who) ?? 0) + p.tip);
    const w = waiters.get(who) ?? { total: 0, orders: new Set<number>() };
    w.total += p.amount;
    w.orders.add(p.order.id);
    waiters.set(who, w);
  }
  tips.total = tips.cash + tips.other;

  const moved = { WITHDRAWAL: 0, EXPENSE: 0, DEPOSIT: 0, TIP_PAYOUT: 0, EVENT_DEPOSIT: 0, EVENT_REFUND: 0 };
  let movedNet = 0;
  for (const mv of shift.movements) {
    if (mv.status !== "ACTIVE") continue;
    if (mv.type in moved) moved[mv.type as keyof typeof moved] += mv.amount;
    movedNet += movementSign(mv.type) * mv.amount;
  }

  const expectedCash = round2(shift.openingCash + sales.cash + tips.cash + movedNet);
  return {
    id: shift.id,
    registerName: shift.register.name,
    status: shift.status,
    openedByName: shift.openedByName,
    openedAt: shift.openedAt,
    closedByName: shift.closedByName,
    closedAt: shift.closedAt,
    openingCash: shift.openingCash,
    sales: { cash: round2(sales.cash), card: round2(sales.card), transfer: round2(sales.transfer), prepaid: round2(sales.prepaid), total: round2(sales.total) },
    counts,
    discounts: round2(discounts),
    latePayments: { ...latePayments, sales: round2(latePayments.sales), cash: round2(latePayments.cash) },
    tips: { cash: round2(tips.cash), other: round2(tips.other), total: round2(tips.total) },
    tipsByWaiter: [...tipsBy.entries()].map(([name, amount]) => ({ name, amount: round2(amount) })).sort((a, b) => b.amount - a.amount),
    byWaiter: [...waiters.entries()]
      .map(([name, w]) => ({ name, total: round2(w.total), count: w.orders.size }))
      .sort((a, b) => b.total - a.total),
    movements: shift.movements.map((m) => ({
      id: m.id,
      type: m.type,
      amount: m.amount,
      reason: m.reason,
      userName: m.userName,
      authorizedByName: m.authorizedByName,
      status: m.status,
      voidReason: m.voidReason,
      createdAt: m.createdAt,
    })),
    moved: {
      WITHDRAWAL: round2(moved.WITHDRAWAL),
      EXPENSE: round2(moved.EXPENSE),
      DEPOSIT: round2(moved.DEPOSIT),
      TIP_PAYOUT: round2(moved.TIP_PAYOUT),
      EVENT_DEPOSIT: round2(moved.EVENT_DEPOSIT),
      EVENT_REFUND: round2(moved.EVENT_REFUND),
    },
    eventDeposits: {
      cash: round2(moved.EVENT_DEPOSIT),
      other: round2(shift.eventPayments.filter((p) => p.status === "ACTIVE" && p.method !== "CASH").reduce((a, p) => a + p.amount, 0)),
      items: shift.eventPayments.map((p) => ({
        number: p.number,
        eventNumber: p.event.number,
        customer: p.event.customerName,
        method: p.method,
        amount: p.amount,
        status: p.status,
      })),
    },
    // Cerrado: el esperado que se guardó al cerrar (no cambia aunque luego se edite algo)
    expectedCash: shift.status === "CLOSED" && shift.expectedCash !== null ? shift.expectedCash : expectedCash,
    countedCash: shift.countedCash,
    difference: shift.difference,
    closeNote: shift.closeNote,
  };
}
