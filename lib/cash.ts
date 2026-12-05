// Turnos de caja: nombres y cálculos compartidos (docs/plan-turnos-caja.md).

export const DEFAULT_REGISTER_NAME = "Caja principal";

export type CashMovementType = "WITHDRAWAL" | "EXPENSE" | "DEPOSIT" | "TIP_PAYOUT";
/** Movimientos que anota el sistema, no la cajera: anticipos de eventos y sus devoluciones. */
export type SystemMovementType = "EVENT_DEPOSIT" | "EVENT_REFUND";

export const MOVEMENT_TYPES: { value: CashMovementType; label: string; hint: string; sign: 1 | -1 }[] = [
  { value: "WITHDRAWAL", label: "Retiro", hint: "Efectivo que sale de la caja (al dueño, a la caja fuerte, depósito al banco)", sign: -1 },
  { value: "EXPENSE", label: "Gasto", hint: "Un pago hecho con el efectivo de la caja; también queda en Gastos", sign: -1 },
  { value: "TIP_PAYOUT", label: "Propinas entregadas", hint: "Propinas que se le pagan al personal desde la caja", sign: -1 },
  { value: "DEPOSIT", label: "Entrada", hint: "Efectivo que entra a la caja (más cambio, reposición)", sign: 1 },
];

/** Los anota el sistema al registrar o anular un anticipo de evento (lib/ops/event-cash.ts). No se eligen a mano. */
export const SYSTEM_MOVEMENT_TYPES: { value: SystemMovementType; label: string; hint: string; sign: 1 | -1 }[] = [
  { value: "EVENT_DEPOSIT", label: "Anticipo de evento", hint: "Efectivo que dejó un cliente a cuenta de un evento o encargo", sign: 1 },
  { value: "EVENT_REFUND", label: "Devolución de anticipo", hint: "Efectivo devuelto por un anticipo anulado", sign: -1 },
];

/** Todos los tipos, para historiales y filtros. */
export const ALL_MOVEMENT_TYPES = [...MOVEMENT_TYPES, ...SYSTEM_MOVEMENT_TYPES];

export const MOVEMENT_LABEL: Record<string, string> = Object.fromEntries(ALL_MOVEMENT_TYPES.map((t) => [t.value, t.label]));
export const movementSign = (type: string) => ALL_MOVEMENT_TYPES.find((t) => t.value === type)?.sign ?? -1;
/** ¿Lo puede anotar (o anular) la cajera desde el punto de venta? */
export const isManualMovement = (type: string) => MOVEMENT_TYPES.some((t) => t.value === type);

/** ¿Esta persona puede abrir y cerrar turnos? Los encargados siempre; los demás si están marcados como cajeros. */
export const canHandleCash = (u: { role: string; canHandleCash: boolean }) => u.role === "ADMIN" || u.canHandleCash;
