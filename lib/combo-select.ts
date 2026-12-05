// Lógica de elegir las opciones de un combo, sin dependencias de servidor:
// la usan el servidor (lib/combos.ts) y el aparato sin conexión (lib/offline/local-ops.ts).

/**
 * Lo elegido en una parte del combo: el id de la opción, o, en una parte que se puede mezclar
 * (ej. cubeta de 6 cervezas), cuántas unidades van de cada opción: { opción: unidades }.
 */
export type SlotChoice = number | Record<number, number>;
export type ComboSelection = Record<number, SlotChoice>; // slotId → lo elegido

export interface SlotDef {
  id: number;
  name: string;
  quantity: number;
  /** Las unidades de la parte se pueden repartir entre varias opciones. */
  mixed?: boolean;
  options: { id: number; productId: number; extraPrice: number }[];
}

export interface ResolvedPart {
  productId: number;
  quantity: number;
  slotName: string;
}

/** Una parte mezclable de verdad: más de una opción y más de una unidad. */
export const isMixSlot = (s: Pick<SlotDef, "mixed" | "quantity" | "options">) => !!s.mixed && s.options.length > 1 && s.quantity > 1;

/** Unidades por opción de una parte mezclable (un número suelto = todas las unidades de esa opción). */
export function mixCounts(slot: Pick<SlotDef, "quantity">, choice: SlotChoice | undefined): Record<number, number> {
  if (typeof choice === "number") return { [choice]: slot.quantity };
  return choice && typeof choice === "object" ? choice : {};
}

/**
 * Valida lo elegido y devuelve las partes, el recargo y una clave de la combinación ("variant").
 * Las partes con una sola opción se toman solas. En una parte mezclable, las unidades deben sumar
 * exactamente las de la parte, y el recargo de cada opción se cobra por unidad.
 */
export function resolveSlots(slots: SlotDef[], selection: ComboSelection = {}) {
  const parts: ResolvedPart[] = [];
  let extra = 0;
  const keys: string[] = [];
  for (const slot of slots) {
    if (slot.options.length === 0) continue;
    if (isMixSlot(slot)) {
      const counts = mixCounts(slot, selection[slot.id]);
      const picked: { option: SlotDef["options"][number]; units: number }[] = [];
      let total = 0;
      for (const option of slot.options) {
        const raw = Number(counts[option.id] ?? 0);
        if (!Number.isInteger(raw) || raw < 0) return { error: `Cantidad no válida en ${slot.name.toLowerCase()}` } as const;
        if (raw > 0) picked.push({ option, units: raw });
        total += raw;
      }
      if (total === 0) return { error: `Elige ${slot.name.toLowerCase()}` } as const;
      if (total !== slot.quantity) return { error: `${slot.name}: van ${total} de ${slot.quantity}` } as const;
      for (const { option, units } of picked) {
        parts.push({ productId: option.productId, quantity: units, slotName: slot.name });
        extra += option.extraPrice * units;
      }
      keys.push(`${slot.id}:${picked.map((p) => `${p.option.id}x${p.units}`).join("+")}`);
      continue;
    }
    const choice = selection[slot.id];
    const chosen = slot.options.length === 1 ? slot.options[0] : slot.options.find((o) => o.id === choice);
    if (!chosen) return { error: `Elige ${slot.name.toLowerCase()}` } as const;
    parts.push({ productId: chosen.productId, quantity: slot.quantity, slotName: slot.name });
    extra += chosen.extraPrice;
    keys.push(`${slot.id}:${chosen.id}`);
  }
  if (parts.length === 0) return { error: "Este combo aún no tiene productos configurados" } as const;
  return { parts, extra: Math.round(extra * 100) / 100, variant: keys.join(",") } as const;
}

/** "3:7,4:9x2+10x4" → { 3: 7, 4: { 9: 2, 10: 4 } } (la combinación elegida de un combo). */
export function selectionFromVariant(variant: string): ComboSelection | undefined {
  if (!variant) return undefined;
  const sel: ComboSelection = {};
  for (const pair of variant.split(",")) {
    const [slotRaw, rest = ""] = pair.split(":");
    const slot = Number(slotRaw);
    if (!Number.isInteger(slot)) continue;
    if (rest.includes("x")) {
      const counts: Record<number, number> = {};
      for (const piece of rest.split("+")) {
        const [option, units] = piece.split("x").map(Number);
        if (Number.isInteger(option) && Number.isInteger(units)) counts[option] = units;
      }
      sel[slot] = counts;
    } else if (Number.isInteger(Number(rest))) {
      sel[slot] = Number(rest);
    }
  }
  return sel;
}
