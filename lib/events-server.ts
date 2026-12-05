// Datos que necesitan las pantallas de eventos (solo servidor).
import prisma from "@/lib/prisma";
import type { MenuProduct } from "@/components/events/EventEditor";

/** Platos del menú para armar la cotización. */
export async function menuProducts(): Promise<MenuProduct[]> {
  const products = await prisma.product.findMany({
    orderBy: [{ category: { name: "asc" } }, { name: "asc" }],
    select: { id: true, name: true, price: true, category: { select: { name: true } } },
  });
  return products.map((p) => ({ id: p.id, name: p.name, price: p.price, category: p.category.name }));
}
