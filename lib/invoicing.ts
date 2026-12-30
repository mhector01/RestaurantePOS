import prisma from "@/lib/prisma";
import { currentRestaurantId } from "@/lib/tenant";
import type { InvoiceRange, Prisma } from "@prisma/client";
import { OpError, type Tx } from "@/lib/ops/db";
import {
  computeTotals,
  formatInvoiceNumber,
  normalizeTaxRate,
  splitComboAmount,
  type InvoiceIssuer,
  type InvoiceLine,
  type InvoiceView,
} from "@/lib/fiscal";

/** Avisar cuando queden pocas facturas o pocos días. */
export const LOW_RANGE_LEFT = 50;
export const DEADLINE_WARN_DAYS = 30;

export async function getFiscalSettings(db: Tx = prisma) {
  const found = await db.fiscalSettings.findFirst();
  if (found) return found;
  // Primera vez del restaurante. Si dos pantallas la crean a la vez, gana una y la otra la lee.
  try {
    return await prisma.fiscalSettings.create({ data: {} });
  } catch (e) {
    const again = await prisma.fiscalSettings.findFirst();
    if (again) return again;
    throw e;
  }
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

/** Rangos aún utilizables (con números disponibles y fecha límite vigente), en orden de uso. */
export function usableRanges() {
  return prisma.invoiceRange.findMany({
    where: { active: true, deadline: { gte: startOfToday() } },
    orderBy: { id: "asc" },
  });
}

export type FiscalAlert = { level: "error" | "warn"; message: string };

/** Estado de la facturación para mostrar alertas en el panel y en caja. */
export async function fiscalStatus() {
  const settings = await getFiscalSettings();
  if (!settings.enabled) return { enabled: false, alerts: [] as FiscalAlert[], available: 0, current: null };
  const ranges = (await usableRanges()).filter((r) => r.nextNumber <= r.rangeTo);
  const available = ranges.reduce((s, r) => s + (r.rangeTo - r.nextNumber + 1), 0);
  const current = ranges[0] ?? null;
  const alerts: FiscalAlert[] = [];

  if (!settings.rtn || !settings.legalName) {
    alerts.push({ level: "error", message: "Faltan los datos fiscales del negocio (RTN y razón social)." });
  }
  if (!current) {
    alerts.push({ level: "error", message: "No hay un rango CAI vigente: los cobros no generan factura." });
  } else {
    if (available <= LOW_RANGE_LEFT) {
      alerts.push({ level: "warn", message: `Quedan ${available} facturas en el rango autorizado. Solicita un nuevo CAI.` });
    }
    const days = Math.floor((current.deadline.getTime() - Date.now()) / 86_400_000);
    if (days <= DEADLINE_WARN_DAYS && ranges.every((r) => r.deadline.getTime() - Date.now() < DEADLINE_WARN_DAYS * 86_400_000)) {
      alerts.push({
        level: days <= 7 ? "error" : "warn",
        message: `La fecha límite de emisión del CAI vence ${days <= 0 ? "hoy" : `en ${days} día${days === 1 ? "" : "s"}`}.`,
      });
    }
  }
  return { enabled: true, alerts, available, current };
}

// ---------------------------------------------------------------------------
// Emisión
// ---------------------------------------------------------------------------

export interface SoldItem {
  productId: number;
  name: string;
  quantity: number;
  price: number;
  detail?: string | null;
  parts?: { productId: number; quantity: number }[];
}

/** Convierte lo cobrado en líneas de factura con su tasa de ISV (los combos reparten su precio). */
export async function buildInvoiceLines(items: SoldItem[], db: Tx = prisma): Promise<InvoiceLine[]> {
  const ids = new Set<number>();
  for (const i of items) {
    ids.add(i.productId);
    i.parts?.forEach((p) => ids.add(p.productId));
  }
  const products = await db.product.findMany({ where: { id: { in: [...ids] } }, select: { id: true, price: true, taxRate: true } });
  const byId = new Map(products.map((p) => [p.id, p]));

  return items.map((i) => {
    const total = Math.round(i.price * i.quantity * 100) / 100;
    if (i.parts && i.parts.length > 0) {
      const split = splitComboAmount(
        total,
        i.parts.map((p) => ({
          price: byId.get(p.productId)?.price ?? 0,
          quantity: p.quantity,
          tax: normalizeTaxRate(byId.get(p.productId)?.taxRate),
        }))
      );
      const rates = Object.keys(split);
      return {
        name: i.name,
        detail: i.detail ?? null,
        quantity: i.quantity,
        unitPrice: i.price,
        total,
        tax: rates.length === 1 ? (rates[0] as InvoiceLine["tax"]) : "MIXTO",
        split,
      };
    }
    return {
      name: i.name,
      detail: i.detail ?? null,
      quantity: i.quantity,
      unitPrice: i.price,
      total,
      tax: normalizeTaxRate(byId.get(i.productId)?.taxRate),
    };
  });
}

type Customer = { name?: string | null; rtn?: string | null };

/**
 * Emite la factura de un pago con el siguiente correlativo del rango vigente.
 * El número se toma con bloqueo de fila, así dos cajas nunca reciben el mismo.
 * Devuelve null si la facturación está apagada. Sin rango disponible devuelve un aviso,
 * salvo que el cobro requiera un rango para completar la transacción.
 */
export async function issueInvoice(input: {
  paymentId: number;
  orderId: number;
  method: string;
  lines: InvoiceLine[];
  customer?: Customer;
  replaces?: number; // id de la factura anulada a la que reemplaza
  /** Si la facturación está activa, no permite completar el cobro sin un rango CAI utilizable. */
  requireRange?: boolean;
  /** Descuento sin ISV ("Descuentos y rebajas otorgados"); las líneas ya traen el renglón negativo. */
  discountNet?: number;
  /** Propina voluntaria aceptada: se guarda con la factura e imprime aparte, fuera de los importes. */
  tip?: number;
  /**
   * Factura que un aparato ya emitió sin conexión con un número de su bloque: se guarda con ese
   * número (no se toma del rango) y con la fecha en que se emitió.
   */
  offline?: { blockId: number; sequence: number; deviceId: number; at: Date };
}, tx?: Tx): Promise<{ invoice: InvoiceView | null; warning?: string }> {
  const settings = await getFiscalSettings(tx);
  if (!settings.enabled) return { invoice: null };

  const totals = { ...computeTotals(input.lines), discount: Math.round((input.discountNet ?? 0) * 100) / 100 };
  const customerRtn = input.customer?.rtn || null;
  const customerName = (input.customer?.name || "").trim() || "Consumidor final";

  const restaurantId = await currentRestaurantId();
  const emit = async (tx: Tx) => {
    const offline = input.offline;
    let range: InvoiceRange;
    let sequence: number;
    if (offline) {
      // Número del bloque del aparato. SQL directo: va el restaurante a mano.
      const locked = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "InvoiceBlock" WHERE id = ${offline.blockId} AND "restaurantId" = ${restaurantId} FOR UPDATE`;
      if (locked.length === 0) throw new OpError("El bloque de facturas no existe.");
      const block = await tx.invoiceBlock.findUniqueOrThrow({ where: { id: offline.blockId }, include: { range: true } });
      if (block.deviceId !== offline.deviceId) throw new OpError("Ese bloque de facturas es de otro aparato.");
      if (offline.sequence < block.fromNumber || offline.sequence > block.toNumber) {
        throw new OpError("El número de factura no está dentro del bloque del aparato.");
      }
      range = block.range;
      sequence = offline.sequence;
      const lastUsed = Math.max(block.lastUsed ?? 0, sequence);
      await tx.invoiceBlock.update({
        where: { id: block.id },
        data: { lastUsed, ...(lastUsed >= block.toNumber && block.status === "ACTIVE" ? { status: "EXHAUSTED" } : {}) },
      });
    } else {
      // SQL directo: el filtro automático no aplica aquí, por eso va el restaurante a mano
      const rows = await tx.$queryRaw<{ id: number }[]>`
        SELECT id FROM "InvoiceRange"
        WHERE "restaurantId" = ${restaurantId} AND active = true AND "nextNumber" <= "rangeTo" AND deadline >= ${startOfToday()}
        ORDER BY id ASC
        LIMIT 1
        FOR UPDATE`;
      if (rows.length === 0) {
        if (input.requireRange) throw new OpError("No hay un rango CAI vigente. No se registró el cobro del evento; configura un rango disponible y vuelve a intentarlo.");
        return null;
      }
      range = await tx.invoiceRange.update({
        where: { id: rows[0].id },
        data: { nextNumber: { increment: 1 } },
      });
      sequence = range.nextNumber - 1;
    }
    const issuer: InvoiceIssuer = {
      legalName: settings.legalName,
      tradeName: settings.tradeName,
      rtn: settings.rtn,
      address: settings.address,
      phone: settings.phone,
      email: settings.email,
      footer: settings.footer,
      cai: range.cai,
      rangeFrom: formatInvoiceNumber(range.prefix, range.rangeFrom),
      rangeTo: formatInvoiceNumber(range.prefix, range.rangeTo),
      deadline: range.deadline.toISOString(),
    };
    const invoice = await tx.invoice.create({
      data: {
        number: formatInvoiceNumber(range.prefix, sequence),
        sequence,
        rangeId: range.id,
        paymentId: input.paymentId,
        orderId: input.orderId,
        customerName,
        customerRtn,
        exempt: totals.exempt,
        exonerated: totals.exonerated,
        taxable15: totals.taxable15,
        taxable18: totals.taxable18,
        isv15: totals.isv15,
        isv18: totals.isv18,
        discount: totals.discount,
        tip: Math.round((input.tip ?? 0) * 100) / 100,
        total: totals.total,
        method: input.method,
        lines: input.lines as unknown as Prisma.InputJsonValue,
        issuer: issuer as unknown as Prisma.InputJsonValue,
        ...(offline
          ? { offline: true, blockId: offline.blockId, deviceId: offline.deviceId, createdAt: offline.at, syncedAt: new Date() }
          : {}),
      },
    });
    if (input.replaces) {
      await tx.invoice.update({ where: { id: input.replaces }, data: { replacedById: invoice.id } });
    }
    return invoice;
  };
  const noRange = { invoice: null, warning: "No hay un rango CAI vigente. Se registró el pago, pero no se emitió factura." };

  // Dentro del cobro: si algo falla, el error deshace el cobro completo (no queda pagado sin factura)
  if (tx) {
    const created = await emit(tx);
    return created ? { invoice: toInvoiceView(created) } : noRange;
  }
  try {
    const created = await prisma.$transaction(emit);
    return created ? { invoice: toInvoiceView(created) } : noRange;
  } catch (error) {
    console.error("No se pudo emitir la factura", error);
    return { invoice: null, warning: "No se pudo emitir la factura. Revisa la configuración de facturación." };
  }
}

export function toInvoiceView(i: {
  id: number;
  number: string;
  customerName: string;
  customerRtn: string | null;
  exempt: number;
  exonerated: number;
  taxable15: number;
  taxable18: number;
  isv15: number;
  isv18: number;
  discount: number;
  tip: number;
  total: number;
  method: string;
  lines: Prisma.JsonValue;
  issuer: Prisma.JsonValue;
  status: string;
  createdAt: Date;
}): InvoiceView {
  return {
    id: i.id,
    number: i.number,
    customerName: i.customerName,
    customerRtn: i.customerRtn,
    exempt: i.exempt,
    exonerated: i.exonerated,
    taxable15: i.taxable15,
    taxable18: i.taxable18,
    isv15: i.isv15,
    isv18: i.isv18,
    discount: i.discount,
    tip: i.tip,
    // Sub-total antes del descuento (sin ISV); los importes gravados ya vienen con el descuento aplicado
    subtotal: Math.round((i.taxable15 + i.taxable18 + i.exempt + i.exonerated + i.discount) * 100) / 100,
    total: i.total,
    method: i.method,
    lines: i.lines as unknown as InvoiceLine[],
    issuer: i.issuer as unknown as InvoiceIssuer,
    status: i.status,
    createdAt: i.createdAt.toISOString(),
  };
}
