import prisma from "@/lib/prisma";
import type { Tx } from "@/lib/ops/db";

import { resolveSlots, type ComboSelection } from "@/lib/combo-select";

export type { ComboSelection, ResolvedPart } from "@/lib/combo-select";

/** Carga un combo con sus partes y opciones, en orden. */
export function loadCombo(productId: number, db: Tx = prisma) {
  return db.product.findUnique({
    where: { id: productId },
    include: {
      comboSlots: {
        orderBy: [{ position: "asc" }, { id: "asc" }],
        include: { options: { orderBy: [{ position: "asc" }, { id: "asc" }], include: { product: true } } },
      },
    },
  });
}

type LoadedCombo = NonNullable<Awaited<ReturnType<typeof loadCombo>>>;

/**
 * Valida lo que eligió el mesero y devuelve las partes, el recargo y una clave de la combinación.
 * Las partes con una sola opción se toman solas; las mezclables reparten sus unidades (ver lib/combo-select.ts).
 */
export function resolveCombo(combo: LoadedCombo, selection: ComboSelection = {}) {
  return resolveSlots(combo.comboSlots, selection);
}

/**
 * Expande líneas vendidas a productos individuales: el combo (por si tiene receta propia, ej. empaque)
 * más cada una de sus partes. Sirve para descontar inventario.
 */
export function expandSoldLines(
  lines: { productId: number; quantity: number; parts?: { productId: number; quantity: number }[] }[]
) {
  const out: { productId: number; quantity: number }[] = [];
  for (const l of lines) {
    out.push({ productId: l.productId, quantity: l.quantity });
    for (const p of l.parts ?? []) out.push({ productId: p.productId, quantity: p.quantity * l.quantity });
  }
  return out;
}

/** "Coca-Cola · Papas grandes" — resumen de lo elegido para mostrar debajo del nombre. */
export function partsLabel(parts: { quantity: number; product: { name: string } }[]) {
  return parts.map((p) => (p.quantity > 1 ? `${p.quantity}× ${p.product.name}` : p.product.name)).join(" · ");
}
