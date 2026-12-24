// Lo que un aparato necesita para trabajar solo (GET /api/sync/snapshot).
// El catálogo (menú, mesas, meseros, datos del negocio) cambia poco: lleva una "versión" y solo se
// manda si el aparato tiene otra. Las cuentas abiertas, los agotados y los bloques de facturas van siempre.
import { createHash } from "node:crypto";
import type { Device } from "@prisma/client";
import prisma from "@/lib/prisma";
import { getFiscalSettings } from "@/lib/invoicing";
import { outOfStockProductIds } from "@/lib/stock";
import { getBusiness, getRestaurant } from "@/lib/tenant";
import { blockView } from "@/lib/sync/blocks";
import { registerForDevice } from "@/lib/cash-server";

/**
 * Versión del catálogo: cambia si se crea, edita o borra algo del menú, las mesas, los meseros
 * o los datos del restaurante (cuenta de filas + última modificación de cada tabla).
 */
export async function catalogVersion() {
  const agg = (r: { _count: { _all: number }; _max: { updatedAt: Date | null } }) =>
    `${r._count._all}:${r._max.updatedAt?.getTime() ?? 0}`;
  const q = { _count: { _all: true }, _max: { updatedAt: true } } as const;
  const [categories, products, slots, options, areas, tables, users, restaurant, fiscal] = await Promise.all([
    prisma.category.aggregate(q),
    prisma.product.aggregate(q),
    prisma.comboSlot.aggregate(q),
    prisma.comboOption.aggregate(q),
    prisma.area.aggregate(q),
    prisma.table.aggregate(q),
    prisma.user.aggregate(q),
    getRestaurant(),
    getFiscalSettings(),
  ]);
  const parts = [categories, products, slots, options, areas, tables, users].map(agg);
  parts.push(String(restaurant?.updatedAt.getTime() ?? 0), String(fiscal.updatedAt.getTime()));
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

async function catalog() {
  const [restaurant, business, fiscal, categories, products, areas, tables, users] = await Promise.all([
    getRestaurant(),
    getBusiness(),
    getFiscalSettings(),
    prisma.category.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, kitchen: true } }),
    prisma.product.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        price: true,
        taxRate: true,
        categoryId: true,
        isCombo: true,
        image: true,
        comboSlots: {
          orderBy: [{ position: "asc" }, { id: "asc" }],
          select: {
            id: true,
            name: true,
            quantity: true,
            mixed: true,
            options: {
              orderBy: [{ position: "asc" }, { id: "asc" }],
              select: { id: true, productId: true, extraPrice: true },
            },
          },
        },
      },
    }),
    prisma.area.findMany({ orderBy: [{ position: "asc" }, { id: "asc" }], select: { id: true, name: true } }),
    prisma.table.findMany({
      orderBy: { number: "asc" },
      select: { id: true, number: true, areaId: true, shape: true, seats: true, x: true, y: true },
    }),
    // Solo el hash del PIN, nunca el PIN (ver lib/pin.ts)
    prisma.user.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, role: true, pinHash: true, canHandleCash: true } }),
  ]);
  return {
    business,
    rules: {
      pinKey: restaurant?.pinKey ?? "",
      // Turnos de caja (docs/plan-turnos-caja.md)
      shiftsEnabled: restaurant?.shiftsEnabled ?? false,
      withdrawalLimit: restaurant?.withdrawalLimit ?? 0,
      blindClose: restaurant?.blindClose ?? true,
      removalPin: restaurant?.removalPin ?? false,
      discountLimit: restaurant?.discountLimit ?? 10,
      seniorPercent: restaurant?.seniorPercent ?? 25,
      tipEnabled: restaurant?.tipEnabled ?? true,
      tipPercent: restaurant?.tipPercent ?? 10,
    },
    fiscal: {
      enabled: fiscal.enabled,
      legalName: fiscal.legalName,
      tradeName: fiscal.tradeName,
      rtn: fiscal.rtn,
      address: fiscal.address,
      phone: fiscal.phone,
      email: fiscal.email,
      footer: fiscal.footer,
    },
    categories,
    products,
    areas,
    tables,
    users,
  };
}

/** Cuentas abiertas, con lo pedido, lo que está en cocina y lo ya abonado (cuenta dividida). */
function openOrders() {
  return prisma.order.findMany({
    where: { status: "OPEN" },
    orderBy: { id: "asc" },
    select: {
      id: true,
      uid: true,
      tableId: true,
      name: true,
      phone: true,
      userId: true,
      createdAt: true,
      items: {
        orderBy: { id: "asc" },
        select: {
          productId: true,
          variant: true,
          price: true,
          quantity: true,
          parts: { select: { productId: true, quantity: true, slotName: true } },
        },
      },
      kitchenItems: { select: { productId: true, quantity: true, status: true } },
      payments: { select: { amount: true } },
    },
  });
}

/**
 * Caja del aparato y su turno abierto (con sus movimientos), para que pueda seguir sin conexión:
 * cobrar en ese turno, anotar movimientos y cerrarlo. null con los turnos apagados.
 */
async function deviceCash(device: Device) {
  if (!(await getRestaurant())?.shiftsEnabled) return null;
  const registerId = await registerForDevice(prisma, device.registerId);
  if (!registerId) return { register: null, shift: null };
  const [register, shift] = await Promise.all([
    prisma.cashRegister.findUnique({ where: { id: registerId }, select: { id: true, name: true } }),
    prisma.cashShift.findFirst({
      where: { registerId, status: "OPEN" },
      select: {
        id: true,
        openingCash: true,
        openedByName: true,
        openedAt: true,
        movements: {
          orderBy: { createdAt: "asc" },
          select: { id: true, type: true, amount: true, reason: true, userName: true, authorizedByName: true, status: true, voidReason: true, createdAt: true },
        },
      },
    }),
  ]);
  return { register, shift };
}

export async function buildSnapshot(device: Device, knownVersion?: string | null) {
  const version = await catalogVersion();
  const [cat, outOfStock, open, blocks, cash] = await Promise.all([
    knownVersion === version ? null : catalog(),
    outOfStockProductIds(),
    openOrders(),
    prisma.invoiceBlock.findMany({
      where: { deviceId: device.id, status: "ACTIVE" },
      orderBy: { fromNumber: "asc" },
      include: { range: true },
    }),
    deviceCash(device),
  ]);
  return {
    serverTime: new Date().toISOString(),
    version,
    device: { id: device.id, name: device.name, kind: device.kind, canInvoice: device.canInvoice },
    catalog: cat, // null = el aparato ya tiene esta versión
    outOfStock,
    openOrders: open,
    invoiceBlocks: blocks.map(blockView),
    /** Turno abierto de la caja del aparato (lo usan los cobros sin conexión). */
    shiftId: cash?.shift?.id ?? null,
    cash,
  };
}
