"use client";

import { useState } from "react";
import { Check, Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { formatMoney } from "@/lib/config";
import { cn } from "@/lib/utils";
import { isMixSlot, mixCounts, type ComboSelection } from "@/lib/combo-select";

export interface ComboSlotView {
  id: number;
  name: string;
  quantity: number;
  /** Las unidades se reparten entre las opciones (ej. cubeta de cervezas). */
  mixed?: boolean;
  options: { id: number; productId: number; name: string; extraPrice: number }[];
}
export interface ComboView {
  id: number;
  name: string;
  price: number;
  slots: ComboSlotView[];
}

/**
 * El mesero elige las opciones de un combo (bebida, acompañante…) antes de agregarlo.
 * En una parte mezclable reparte las unidades: ej. cubeta de 6 → 3 Salva Vida + 3 Imperial.
 */
export function ComboPicker({
  combo,
  soldOut,
  onClose,
  onConfirm,
}: {
  combo: ComboView | null;
  soldOut?: Set<number>;
  onClose: () => void;
  onConfirm: (selection: ComboSelection, price: number, detail: string) => void;
}) {
  const [picked, setPicked] = useState<ComboSelection>({});
  const [forId, setForId] = useState<number | null>(null);
  // Al abrir otro combo se empieza de cero
  if (combo && combo.id !== forId) {
    setForId(combo.id);
    setPicked({});
  }

  if (!combo) return null;
  const choiceSlots = combo.slots.filter((s) => s.options.length > 1);
  const units = (slot: ComboSlotView) => Object.values(mixCounts(slot, picked[slot.id])).reduce((a, n) => a + n, 0);
  const done = (slot: ComboSlotView) => (isMixSlot(slot) ? units(slot) === slot.quantity : picked[slot.id] !== undefined);
  const missing = choiceSlots.filter((s) => !done(s));
  const extra = choiceSlots.reduce((sum, s) => {
    if (isMixSlot(s)) {
      const counts = mixCounts(s, picked[s.id]);
      return sum + s.options.reduce((x, o) => x + o.extraPrice * (counts[o.id] ?? 0), 0);
    }
    return sum + (s.options.find((o) => o.id === picked[s.id])?.extraPrice ?? 0);
  }, 0);
  const detail = combo.slots
    .flatMap((s) => {
      if (isMixSlot(s)) {
        const counts = mixCounts(s, picked[s.id]);
        return s.options.filter((o) => counts[o.id] > 0).map((o) => `${counts[o.id]}× ${o.name}`);
      }
      const o = s.options.length === 1 ? s.options[0] : s.options.find((x) => x.id === picked[s.id]);
      return o ? [s.quantity > 1 ? `${s.quantity}× ${o.name}` : o.name] : [];
    })
    .join(" · ");

  /** Cambia las unidades de una opción en una parte mezclable (sin pasarse del total). */
  const setUnits = (slot: ComboSlotView, optionId: number, n: number) =>
    setPicked((p) => {
      const counts = { ...mixCounts(slot, p[slot.id]) };
      const others = Object.entries(counts).reduce((a, [id, v]) => a + (Number(id) === optionId ? 0 : v), 0);
      counts[optionId] = Math.max(0, Math.min(n, slot.quantity - others));
      return { ...p, [slot.id]: counts };
    });

  return (
    <Dialog open onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-lg rounded-3xl max-h-[92dvh] overflow-y-auto p-0 gap-0">
        <DialogHeader className="p-5 pb-3">
          <DialogTitle className="text-xl">{combo.name}</DialogTitle>
          <DialogDescription>
            {combo.slots
              .filter((s) => s.options.length === 1)
              .map((s) => (s.quantity > 1 ? `${s.quantity}× ${s.options[0].name}` : s.options[0].name))
              .join(" + ") || "Elige las opciones del combo"}
          </DialogDescription>
        </DialogHeader>

        <div className="px-5 space-y-5 pb-5">
          {choiceSlots.map((slot) =>
            isMixSlot(slot) ? (
              <MixSection key={slot.id} slot={slot} counts={mixCounts(slot, picked[slot.id])} soldOut={soldOut} setUnits={setUnits} />
            ) : (
            <section key={slot.id}>
              <h3 className="text-sm font-semibold mb-2 flex items-center gap-2">
                {slot.name}
                {slot.quantity > 1 && <span className="text-xs text-muted-foreground">({slot.quantity} unidades)</span>}
                {!picked[slot.id] && (
                  <span className="text-[11px] font-medium rounded-full px-2 py-0.5 bg-primary/15 text-primary">Elige 1</span>
                )}
              </h3>
              <div className="grid grid-cols-2 gap-2">
                {slot.options.map((o) => {
                  const active = picked[slot.id] === o.id;
                  return (
                    <button
                      key={o.id}
                      type="button"
                      onClick={() => setPicked((p) => ({ ...p, [slot.id]: o.id }))}
                      className={cn(
                        "min-h-14 rounded-xl border-2 px-3 py-2 text-left flex items-center gap-2 transition-colors",
                        active ? "border-primary bg-primary/10" : "border-border hover:border-primary/40"
                      )}
                    >
                      <span
                        className={cn(
                          "size-5 rounded-full border-2 grid place-items-center shrink-0",
                          active ? "border-primary bg-primary text-primary-foreground" : "border-muted-foreground/40"
                        )}
                      >
                        {active && <Check className="size-3" />}
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="block text-sm font-medium leading-snug">{o.name}</span>
                        {o.extraPrice > 0 && (
                          <span className="block text-xs text-primary tabular">+{formatMoney(o.extraPrice)}</span>
                        )}
                        {soldOut?.has(o.productId) && (
                          <span className="block text-[11px] font-semibold text-red-300">Sin stock</span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
            )
          )}
        </div>

        <div className="sticky bottom-0 border-t bg-popover p-4 flex items-center gap-3">
          <div className="flex-1 min-w-0">
            <p className="text-xs text-muted-foreground">Total</p>
            <p className="text-xl font-semibold tabular">{formatMoney(combo.price + extra)}</p>
          </div>
          <Button
            className="h-12 rounded-xl px-5 text-base"
            disabled={missing.length > 0}
            onClick={() => onConfirm(picked, combo.price + extra, detail)}
          >
            <Plus /> {missing.length === 0
              ? "Agregar"
              : isMixSlot(missing[0])
                ? `Faltan ${missing[0].quantity - units(missing[0])}`
                : `Falta ${missing[0].name.toLowerCase()}`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Parte mezclable: cuántas unidades van de cada opción. "Todas" pone todas en una opción. */
function MixSection({
  slot,
  counts,
  soldOut,
  setUnits,
}: {
  slot: ComboSlotView;
  counts: Record<number, number>;
  soldOut?: Set<number>;
  setUnits: (slot: ComboSlotView, optionId: number, n: number) => void;
}) {
  const total = Object.values(counts).reduce((a, n) => a + n, 0);
  const left = slot.quantity - total;
  const fillOne = (optionId: number) => {
    for (const o of slot.options) if (o.id !== optionId) setUnits(slot, o.id, 0);
    setUnits(slot, optionId, slot.quantity);
  };
  return (
    <section>
      <h3 className="text-sm font-semibold mb-2 flex items-center gap-2">
        {slot.name}
        <span
          className={cn(
            "text-[11px] font-medium rounded-full px-2 py-0.5 tabular",
            left === 0 ? "bg-emerald-500/15 text-emerald-300" : "bg-primary/15 text-primary"
          )}
        >
          {left === 0 ? `Listo · ${slot.quantity}` : total === 0 ? `Reparte ${slot.quantity}` : `Van ${total} de ${slot.quantity}`}
        </span>
      </h3>
      <ul className="space-y-2">
        {slot.options.map((o) => {
          const n = counts[o.id] ?? 0;
          return (
            <li
              key={o.id}
              className={cn(
                "min-h-14 rounded-xl border-2 pl-3 pr-1.5 py-1.5 flex items-center gap-2 transition-colors",
                n > 0 ? "border-primary bg-primary/10" : "border-border"
              )}
            >
              <span className="flex-1 min-w-0">
                <span className="block text-sm font-medium leading-snug">{o.name}</span>
                {o.extraPrice > 0 && <span className="block text-xs text-primary tabular">+{formatMoney(o.extraPrice)} c/u</span>}
                {soldOut?.has(o.productId) && <span className="block text-[11px] font-semibold text-red-300">Sin stock</span>}
              </span>
              {n < slot.quantity && (
                <button
                  type="button"
                  onClick={() => fillOne(o.id)}
                  className="h-9 px-2.5 rounded-lg text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted"
                >
                  Todas
                </button>
              )}
              <div className="flex items-center rounded-lg border bg-card">
                <button
                  type="button"
                  aria-label={`Una ${o.name} menos`}
                  disabled={n === 0}
                  onClick={() => setUnits(slot, o.id, n - 1)}
                  className="size-10 grid place-items-center disabled:opacity-30"
                >
                  <Minus className="size-4" />
                </button>
                <span className="w-7 text-center font-semibold tabular">{n}</span>
                <button
                  type="button"
                  aria-label={`Una ${o.name} más`}
                  disabled={left === 0}
                  onClick={() => setUnits(slot, o.id, n + 1)}
                  className="size-10 grid place-items-center disabled:opacity-30"
                >
                  <Plus className="size-4" />
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
