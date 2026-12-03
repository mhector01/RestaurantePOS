// Bloques de números de factura apartados para un aparato, para que facture sin internet sin
// repetir números. El servidor adelanta el contador del rango CAI al apartar el bloque, así que
// ningún otro aparato (ni la caja en línea) puede recibir esos números.
import type { Device, InvoiceBlock, InvoiceRange } from "@prisma/client";
import { formatInvoiceNumber } from "@/lib/fiscal";
import { getFiscalSettings } from "@/lib/invoicing";
import { OpError, runOp } from "@/lib/ops/db";
import { currentRestaurantId } from "@/lib/tenant";

export const DEFAULT_BLOCK_SIZE = 50;
export const MAX_BLOCK_SIZE = 500;
/** Un aparato puede tener el bloque en uso y uno de reserva. */
export const MAX_ACTIVE_BLOCKS = 2;

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Lo que el aparato necesita para facturar con su bloque (y lo que imprime en la factura). */
export function blockView(b: InvoiceBlock & { range: InvoiceRange }) {
  return {
    id: b.id,
    fromNumber: b.fromNumber,
    toNumber: b.toNumber,
    lastUsed: b.lastUsed,
    status: b.status,
    prefix: b.range.prefix,
    cai: b.range.cai,
    rangeFrom: formatInvoiceNumber(b.range.prefix, b.range.rangeFrom),
    rangeTo: formatInvoiceNumber(b.range.prefix, b.range.rangeTo),
    deadline: b.range.deadline.toISOString(),
  };
}
export type BlockView = ReturnType<typeof blockView>;

/** Aparta un bloque nuevo de números del rango CAI vigente para el aparato. */
export async function reserveBlock(device: Device, requested?: number): Promise<{ error: string } | { block: BlockView }> {
  if (!device.canInvoice) return { error: "Este aparato no está autorizado para facturar." };
  const settings = await getFiscalSettings();
  if (!settings.enabled) return { error: "La facturación no está activada." };
  const size = Math.min(MAX_BLOCK_SIZE, Math.max(1, Math.floor(Number(requested) || DEFAULT_BLOCK_SIZE)));
  const restaurantId = await currentRestaurantId();

  try {
    const block = await runOp(async (tx) => {
      const active = await tx.invoiceBlock.count({ where: { deviceId: device.id, status: "ACTIVE" } });
      if (active >= MAX_ACTIVE_BLOCKS) {
        throw new OpError(`Este aparato ya tiene ${MAX_ACTIVE_BLOCKS} bloques activos; usa esos primero.`);
      }
      // Mismo bloqueo que la emisión en línea (lib/invoicing.ts): nadie más toma números mientras tanto.
      // SQL directo: el filtro automático no aplica aquí, por eso va el restaurante a mano.
      const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "InvoiceRange"
        WHERE "restaurantId" = ${restaurantId} AND active = true AND "nextNumber" <= "rangeTo" AND deadline >= ${startOfToday()}
        ORDER BY id ASC
        LIMIT 1
        FOR UPDATE`;
      if (rows.length === 0) throw new OpError("No hay un rango CAI vigente con números disponibles.");
      const range = await tx.invoiceRange.findUniqueOrThrow({ where: { id: rows[0].id } });
      const fromNumber = range.nextNumber;
      const toNumber = Math.min(range.rangeTo, fromNumber + size - 1);
      await tx.invoiceRange.update({ where: { id: range.id }, data: { nextNumber: toNumber + 1 } });
      return tx.invoiceBlock.create({
        data: { rangeId: range.id, deviceId: device.id, fromNumber, toNumber },
        include: { range: true },
      });
    });
    return { block: blockView(block) };
  } catch (e) {
    if (e instanceof OpError) return { error: e.message };
    throw e;
  }
}
