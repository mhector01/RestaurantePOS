// Base de las operaciones de pedido, cocina y cobro (lib/ops). Cada operación corre completa
// en una transacción: o se guarda todo, o nada. Las usan las acciones del servidor de hoy y,
// más adelante, la sincronización de aparatos sin conexión (ver docs/plan-offline-fase1.md).
import prisma from "@/lib/prisma";
import { currentRestaurantId } from "@/lib/tenant";

/** Cliente de Prisma dentro de una transacción (con el mismo filtro por restaurante). */
export type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Quién y desde dónde hace la operación. */
export interface OpContext {
  /** Mesero que tiene la sesión abierta (null si no hay). */
  waiterId: number | null;
  /** Nombre del mesero, para el registro de descuentos. */
  waiterName?: string | null;
  /** Caja desde la que se cobra (turnos de caja; ver lib/cash-server.ts). */
  registerId?: number | null;
}

/** Error esperado (validación): deshace la transacción y se muestra tal cual al usuario. */
export class OpError extends Error {}

/** Corre una operación en una transacción. Más tiempo que el predeterminado (5 s) para cobros grandes. */
export function runOp<T>(fn: (tx: Tx) => Promise<T>) {
  return prisma.$transaction(fn, { maxWait: 10_000, timeout: 20_000 });
}

/**
 * Bloquea la fila hasta que termine la transacción, para que dos aparatos no cambien
 * la misma mesa o la misma cuenta a la vez (la segunda operación espera a la primera).
 * SQL directo: el filtro automático no aplica aquí, por eso va el restaurante a mano.
 */
export async function lockTable(tx: Tx, tableId: number) {
  const rid = await currentRestaurantId();
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Table" WHERE id = ${tableId} AND "restaurantId" = ${rid} FOR UPDATE`;
  return rows.length > 0;
}

export async function lockOrder(tx: Tx, orderId: number) {
  const rid = await currentRestaurantId();
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Order" WHERE id = ${orderId} AND "restaurantId" = ${rid} FOR UPDATE`;
  return rows.length > 0;
}
