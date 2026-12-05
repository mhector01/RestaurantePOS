// Eventos y encargos: estados, formas de pago de los anticipos y cuentas (sirve en servidor y navegador).

export const EVENT_STATUSES = [
  { value: "QUOTE", label: "Cotización" },
  { value: "CONFIRMED", label: "Confirmado" },
  { value: "DONE", label: "Realizado" },
  { value: "CANCELLED", label: "Cancelado" },
] as const;

export const EVENT_STATUS_LABEL: Record<string, string> = Object.fromEntries(EVENT_STATUSES.map((s) => [s.value, s.label]));

export const EVENT_PAYMENT_METHODS = [
  { value: "CASH", label: "Efectivo" },
  { value: "TRANSFER", label: "Transferencia" },
  { value: "CARD", label: "Tarjeta" },
] as const;

export const EVENT_PAYMENT_METHOD_LABEL: Record<string, string> = Object.fromEntries(EVENT_PAYMENT_METHODS.map((m) => [m.value, m.label]));

/** Tipos que trae un restaurante nuevo (se cambian en Ajustes → Eventos). */
export const DEFAULT_EVENT_TYPES = ["Cena navideña", "Graduación", "Bautizo", "Cumpleaños", "Boda", "Encargo"];

export const MAX_EVENT_ITEMS = 60;
export const MAX_EVENT_TYPES = 20;

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface EventLine {
  quantity: number;
  unitPrice: number;
}

export const lineTotal = (l: EventLine) => round2(l.quantity * l.unitPrice);
export const eventTotal = (lines: EventLine[]) => round2(lines.reduce((s, l) => s + lineTotal(l), 0));

/** Lo que falta por pagar (nunca negativo). */
export const eventBalance = (e: { total: number; paid: number }) => Math.max(0, round2(e.total - e.paid));

/** Limpia la lista de tipos: sin vacíos, sin repetidos (sin importar mayúsculas), con tope. */
export function cleanEventTypes(types: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const t of types) {
    const name = String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    const key = name.toLocaleLowerCase("es");
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.slice(0, MAX_EVENT_TYPES);
}

/** "2026-12-24" + "19:30" → fecha local. Sin hora, mediodía (para que no se corra de día). */
export function parseEventDate(day: string, time: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const t = /^\d{2}:\d{2}$/.test(time) ? time : "12:00";
  const d = new Date(`${day}T${t}:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
