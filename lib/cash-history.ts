import prisma from "@/lib/prisma";
import type { Period } from "@/lib/period";
import { ALL_MOVEMENT_TYPES, isManualMovement, movementSign } from "@/lib/cash";

// Historial de turnos de caja y de sus movimientos (Reportes → Caja), con filtros.

export interface CashFilter {
  registerId?: number;
  /** Nombre de la persona: en turnos, quien abrió o cerró; en movimientos, quien lo hizo o autorizó. */
  person?: string;
  /** Solo movimientos: WITHDRAWAL, EXPENSE, DEPOSIT o TIP_PAYOUT. */
  type?: string;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Lee los filtros de la dirección (?caja=2&persona=Ana&tipo=WITHDRAWAL). */
export function cashFilter(sp: { caja?: string; persona?: string; tipo?: string }): CashFilter {
  const registerId = Number(sp.caja);
  const type = ALL_MOVEMENT_TYPES.some((t) => t.value === sp.tipo) ? sp.tipo : undefined;
  return {
    registerId: Number.isInteger(registerId) && registerId > 0 ? registerId : undefined,
    person: sp.persona?.trim() || undefined,
    type,
  };
}

/** Los mismos filtros, para enlaces y descargas. */
export function cashFilterQuery(f: CashFilter) {
  const q = new URLSearchParams();
  if (f.registerId) q.set("caja", String(f.registerId));
  if (f.person) q.set("persona", f.person);
  if (f.type) q.set("tipo", f.type);
  return q.toString();
}

/** Turnos cerrados en el periodo, con totales y faltantes/sobrantes por cajero (quien abrió el turno). */
export async function shiftHistory(period: Period, f: CashFilter) {
  const shifts = await prisma.cashShift.findMany({
    where: {
      status: "CLOSED",
      closedAt: { gte: period.start, lt: period.end },
      ...(f.registerId ? { registerId: f.registerId } : {}),
      ...(f.person ? { OR: [{ openedByName: f.person }, { closedByName: f.person }] } : {}),
    },
    orderBy: { closedAt: "desc" },
    include: { register: { select: { name: true } } },
  });

  const short = shifts.filter((s) => (s.difference ?? 0) < 0);
  const over = shifts.filter((s) => (s.difference ?? 0) > 0);
  const byCashier = new Map<string, { shifts: number; short: number; over: number; shortCount: number; overCount: number }>();
  for (const s of shifts) {
    const c = byCashier.get(s.openedByName) ?? { shifts: 0, short: 0, over: 0, shortCount: 0, overCount: 0 };
    const d = s.difference ?? 0;
    c.shifts++;
    if (d < 0) {
      c.short += -d;
      c.shortCount++;
    } else if (d > 0) {
      c.over += d;
      c.overCount++;
    }
    byCashier.set(s.openedByName, c);
  }

  return {
    shifts,
    count: shifts.length,
    balanced: shifts.length - short.length - over.length,
    short: round2(short.reduce((a, s) => a - (s.difference ?? 0), 0)),
    shortCount: short.length,
    over: round2(over.reduce((a, s) => a + (s.difference ?? 0), 0)),
    overCount: over.length,
    byCashier: [...byCashier.entries()]
      .map(([name, c]) => ({ name, ...c, short: round2(c.short), over: round2(c.over), net: round2(c.over - c.short) }))
      .sort((a, b) => a.net - b.net),
  };
}

/** Movimientos de caja del periodo (incluye los anulados, marcados), con totales por tipo. */
export async function movementHistory(period: Period, f: CashFilter) {
  const movements = await prisma.cashMovement.findMany({
    where: {
      createdAt: { gte: period.start, lt: period.end },
      ...(f.registerId ? { shift: { registerId: f.registerId } } : {}),
      ...(f.type ? { type: f.type } : {}),
      ...(f.person ? { OR: [{ userName: f.person }, { authorizedByName: f.person }] } : {}),
    },
    orderBy: { createdAt: "desc" },
    include: { shift: { select: { id: true, register: { select: { name: true } } } } },
  });
  const active = movements.filter((m) => m.status === "ACTIVE");
  // Los de eventos solo aparecen si hubo (los restaurantes sin eventos no los ven)
  const byType = ALL_MOVEMENT_TYPES.map((t) => {
    const list = active.filter((m) => m.type === t.value);
    return { type: t.value, label: t.label, count: list.length, amount: round2(list.reduce((a, m) => a + m.amount, 0)) };
  }).filter((t) => t.count > 0 || isManualMovement(t.type));
  return {
    movements,
    activeCount: active.length,
    voidCount: movements.length - active.length,
    byType,
    /** Suma con signo: lo que entró menos lo que salió de las cajas por movimientos. */
    net: round2(active.reduce((a, m) => a + movementSign(m.type) * m.amount, 0)),
    authorized: active.filter((m) => m.authorizedByName).length,
  };
}

/** Cajas y personas que aparecen en el historial (para los filtros). */
export async function cashFilterOptions() {
  const [registers, opened, closed, users, authorizers] = await Promise.all([
    prisma.cashRegister.findMany({ orderBy: [{ position: "asc" }, { id: "asc" }], select: { id: true, name: true, active: true } }),
    prisma.cashShift.findMany({ distinct: ["openedByName"], select: { openedByName: true } }),
    prisma.cashShift.findMany({ distinct: ["closedByName"], where: { closedByName: { not: null } }, select: { closedByName: true } }),
    prisma.cashMovement.findMany({ distinct: ["userName"], select: { userName: true } }),
    prisma.cashMovement.findMany({ distinct: ["authorizedByName"], where: { authorizedByName: { not: null } }, select: { authorizedByName: true } }),
  ]);
  const people = new Set<string>([
    ...opened.map((s) => s.openedByName),
    ...closed.map((s) => s.closedByName ?? ""),
    ...users.map((m) => m.userName),
    ...authorizers.map((m) => m.authorizedByName ?? ""),
  ]);
  people.delete("");
  return { registers, people: [...people].sort((a, b) => a.localeCompare(b, "es")) };
}
