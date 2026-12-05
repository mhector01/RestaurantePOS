// Turnos de caja: nombres y cálculos compartidos (docs/plan-turnos-caja.md).

export const DEFAULT_REGISTER_NAME = "Caja principal";

export type CashMovementType = "WITHDRAWAL" | "EXPENSE" | "DEPOSIT" | "TIP_PAYOUT";

export const MOVEMENT_TYPES: { value: CashMovementType; label: string; hint: string; sign: 1 | -1 }[] = [
  { value: "WITHDRAWAL", label: "Retiro", hint: "Efectivo que sale de la caja (al dueño, a la caja fuerte, depósito al banco)", sign: -1 },
  { value: "EXPENSE", label: "Gasto", hint: "Un pago hecho con el efectivo de la caja; también queda en Gastos", sign: -1 },
  { value: "TIP_PAYOUT", label: "Propinas entregadas", hint: "Propinas que se le pagan al personal desde la caja", sign: -1 },
  { value: "DEPOSIT", label: "Entrada", hint: "Efectivo que entra a la caja (más cambio, reposición)", sign: 1 },
];

export const MOVEMENT_LABEL: Record<string, string> = Object.fromEntries(MOVEMENT_TYPES.map((t) => [t.value, t.label]));
export const movementSign = (type: string) => MOVEMENT_TYPES.find((t) => t.value === type)?.sign ?? -1;

/** ¿Esta persona puede abrir y cerrar turnos? Los encargados siempre; los demás si están marcados como cajeros. */
export const canHandleCash = (u: { role: string; canHandleCash: boolean }) => u.role === "ADMIN" || u.canHandleCash;
