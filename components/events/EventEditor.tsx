"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Plus, Search, Trash2 } from "lucide-react";
import { saveEvent, type EventInput } from "@/app/event-actions";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { MAX_EVENT_ITEMS, eventTotal, lineTotal } from "@/lib/events";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

export interface MenuProduct {
  id: number;
  name: string;
  price: number;
  category: string;
}

/** Lo que el formulario necesita de un evento existente. */
export interface EditableEvent {
  id: number;
  type: string;
  title: string;
  customerName: string;
  customerPhone: string;
  day: string;
  time: string;
  guests: number | null;
  place: string;
  notes: string;
  items: { productId: number | null; name: string; quantity: number; unitPrice: number }[];
}

interface Line {
  key: number;
  productId: number | null;
  name: string;
  quantity: string;
  unitPrice: string;
  menuPrice: number | null; // Precio del menú, para avisar si se cambió
}

const num = (s: string) => {
  const n = parseFloat(s.replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const str = (n: number) => String(Math.round(n * 100) / 100);
const selectCls = "w-full h-12 rounded-xl border border-input bg-card px-3 outline-none focus:border-primary";
let seq = 0;

export function EventEditor({
  types,
  products,
  event,
  defaultDay,
}: {
  types: string[];
  products: MenuProduct[];
  event?: EditableEvent;
  defaultDay: string;
}) {
  const router = useRouter();
  const menuPrice = useMemo(() => new Map(products.map((p) => [p.id, p.price])), [products]);
  const [form, setForm] = useState(() => ({
    type: event?.type ?? types[0] ?? "",
    title: event?.title ?? "",
    customerName: event?.customerName ?? "",
    customerPhone: event?.customerPhone ?? "",
    day: event?.day ?? defaultDay,
    time: event?.time ?? "12:00",
    guests: event?.guests ? String(event.guests) : "",
    place: event?.place ?? "",
    notes: event?.notes ?? "",
  }));
  const [lines, setLines] = useState<Line[]>(() =>
    (event?.items ?? []).map((i) => ({
      key: ++seq,
      productId: i.productId,
      name: i.name,
      quantity: str(i.quantity),
      unitPrice: str(i.unitPrice),
      menuPrice: i.productId ? (menuPrice.get(i.productId) ?? null) : null,
    }))
  );
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));
  const setLine = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  // Si se dijo cuántas personas, los platos del menú se agregan con esa cantidad
  const defaultQty = form.guests && Number(form.guests) > 0 ? form.guests : "1";
  const addProduct = (p: MenuProduct) => {
    if (lines.length >= MAX_EVENT_ITEMS) return void toast.error(`Máximo ${MAX_EVENT_ITEMS} líneas`);
    setLines((ls) => [...ls, { key: ++seq, productId: p.id, name: p.name, quantity: defaultQty, unitPrice: str(p.price), menuPrice: p.price }]);
    setQuery("");
  };
  const addFree = () => {
    if (lines.length >= MAX_EVENT_ITEMS) return void toast.error(`Máximo ${MAX_EVENT_ITEMS} líneas`);
    setLines((ls) => [...ls, { key: ++seq, productId: null, name: "", quantity: "1", unitPrice: "", menuPrice: null }]);
  };

  const matches = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("es");
    if (!q) return [];
    return products.filter((p) => p.name.toLocaleLowerCase("es").includes(q) || p.category.toLocaleLowerCase("es").includes(q)).slice(0, 8);
  }, [query, products]);

  const total = eventTotal(lines.map((l) => ({ quantity: num(l.quantity), unitPrice: num(l.unitPrice) })));
  const perPerson = form.guests && Number(form.guests) > 0 ? total / Number(form.guests) : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const input: EventInput = {
      ...form,
      guests: form.guests ? Number(form.guests) : null,
      items: lines.map((l) => ({ productId: l.productId, name: l.name, quantity: num(l.quantity), unitPrice: num(l.unitPrice) })),
    };
    setSaving(true);
    const res = await callAction(() => saveEvent(event?.id ?? null, input));
    setSaving(false);
    if (!res.success) return void toast.error(res.error ?? "No se pudo guardar");
    toast.success(event ? "Cambios guardados" : "Cotización creada");
    if (event) router.refresh();
    else router.push(`/admin/eventos/${res.id}`);
  };

  return (
    <form onSubmit={submit} className="space-y-5">
      <section className="rounded-2xl border bg-card p-4 sm:p-5 space-y-4">
        <h2 className="font-semibold">Datos del evento</h2>
        <div className="grid sm:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <Label htmlFor="ev-type">Tipo</Label>
            <select id="ev-type" value={form.type} onChange={set("type")} className={selectCls}>
              {!types.includes(form.type) && form.type && <option value={form.type}>{form.type}</option>}
              {types.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ev-title">Nombre del evento (opcional)</Label>
            <Input id="ev-title" value={form.title} onChange={set("title")} placeholder="Graduación de Ana" className="h-12 rounded-xl" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ev-customer">Cliente</Label>
            <Input id="ev-customer" value={form.customerName} onChange={set("customerName")} placeholder="Nombre" className="h-12 rounded-xl" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="ev-phone">Teléfono</Label>
            <Input id="ev-phone" value={form.customerPhone} onChange={set("customerPhone")} inputMode="tel" placeholder="9999-9999" className="h-12 rounded-xl" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="ev-day">Fecha</Label>
              <Input id="ev-day" type="date" value={form.day} onChange={set("day")} className="h-12 rounded-xl" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-time">Hora</Label>
              <Input id="ev-time" type="time" value={form.time} onChange={set("time")} className="h-12 rounded-xl" />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="ev-guests">Personas</Label>
              <Input
                id="ev-guests"
                inputMode="numeric"
                value={form.guests}
                onChange={(e) => setForm((f) => ({ ...f, guests: e.target.value.replace(/\D/g, "").slice(0, 6) }))}
                placeholder="—"
                className="h-12 rounded-xl"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="ev-place">Lugar</Label>
              <Input id="ev-place" value={form.place} onChange={set("place")} placeholder="Salón, a domicilio…" className="h-12 rounded-xl" />
            </div>
          </div>
        </div>
      </section>

      <section className="rounded-2xl border bg-card p-4 sm:p-5 space-y-4">
        <div>
          <h2 className="font-semibold">Cotización</h2>
          <p className="text-sm text-muted-foreground">
            Agrega platos del menú o líneas libres (decoración, salón…). El nombre y el precio se pueden cambiar para este evento; el menú no
            cambia.
          </p>
        </div>

        {lines.length > 0 && (
          <div className="space-y-3">
            <div className="hidden sm:grid grid-cols-[minmax(0,1fr)_5.5rem_8rem_7rem_2.5rem] gap-2 text-xs text-muted-foreground px-1">
              <span>Descripción</span>
              <span className="text-right">Cantidad</span>
              <span className="text-right">Precio unitario</span>
              <span className="text-right">Total</span>
              <span />
            </div>
            {lines.map((l, i) => {
              const changed = l.menuPrice !== null && Math.abs(num(l.unitPrice) - l.menuPrice) > 0.004;
              return (
                <div key={l.key} className="grid grid-cols-[minmax(0,1fr)_2.5rem] sm:grid-cols-[minmax(0,1fr)_5.5rem_8rem_7rem_2.5rem] gap-2 items-start">
                  <div className="min-w-0">
                    <Input
                      aria-label={`Descripción de la línea ${i + 1}`}
                      value={l.name}
                      onChange={(e) => setLine(l.key, { name: e.target.value })}
                      placeholder="Ej. Decoración del salón"
                      className="h-11 rounded-xl"
                    />
                    <p className="text-[11px] text-muted-foreground mt-1 px-1">
                      {l.productId ? (changed ? `Del menú · precio del menú ${formatMoney(l.menuPrice!)}` : "Del menú") : "Línea libre"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                    aria-label="Quitar línea"
                    className="sm:hidden size-11 grid place-items-center rounded-xl text-muted-foreground hover:text-red-300 hover:bg-red-500/10"
                  >
                    <Trash2 className="size-4" />
                  </button>
                  <div className="col-span-2 sm:col-span-3 grid grid-cols-3 sm:grid-cols-[5.5rem_8rem_7rem] gap-2">
                    <Input
                      aria-label="Cantidad"
                      inputMode="decimal"
                      value={l.quantity}
                      onChange={(e) => setLine(l.key, { quantity: e.target.value.replace(/[^\d.]/g, "").slice(0, 8) })}
                      className="h-11 rounded-xl text-right tabular"
                    />
                    <div className="relative">
                      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">{BUSINESS.currency}</span>
                      <Input
                        aria-label="Precio unitario"
                        inputMode="decimal"
                        value={l.unitPrice}
                        onChange={(e) => setLine(l.key, { unitPrice: e.target.value.replace(/[^\d.]/g, "").slice(0, 10) })}
                        className={cn("h-11 rounded-xl text-right tabular pl-6", changed && "border-amber-400/60")}
                      />
                    </div>
                    <p className="h-11 grid items-center text-right tabular font-medium">
                      {formatMoney(lineTotal({ quantity: num(l.quantity), unitPrice: num(l.unitPrice) }))}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
                    aria-label="Quitar línea"
                    className="hidden sm:grid size-11 place-items-center rounded-xl text-muted-foreground hover:text-red-300 hover:bg-red-500/10"
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (matches[0]) addProduct(matches[0]);
                }
              }}
              placeholder="Agregar plato del menú…"
              aria-label="Buscar plato del menú"
              className="h-11 rounded-xl pl-9"
            />
            {matches.length > 0 && (
              <ul className="absolute z-20 mt-1 w-full rounded-xl border bg-popover shadow-lg overflow-hidden">
                {matches.map((p) => (
                  <li key={p.id}>
                    <button type="button" onClick={() => addProduct(p)} className="w-full px-3 py-2.5 flex items-center gap-3 text-left hover:bg-muted">
                      <span className="flex-1 min-w-0">
                        <span className="block truncate text-sm font-medium">{p.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">{p.category}</span>
                      </span>
                      <span className="tabular text-sm">{formatMoney(p.price)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {query.trim() && matches.length === 0 && (
              <p className="absolute z-20 mt-1 w-full rounded-xl border bg-popover shadow-lg px-3 py-2.5 text-sm text-muted-foreground">
                No está en el menú. Usa “Línea libre”.
              </p>
            )}
          </div>
          <Button type="button" variant="outline" onClick={addFree} className="h-11 rounded-xl">
            <Plus /> Línea libre
          </Button>
        </div>

        <div className="flex items-end justify-between gap-4 border-t pt-4">
          <p className="text-sm text-muted-foreground">
            {lines.length} línea{lines.length === 1 ? "" : "s"}
            {perPerson !== null && ` · ${formatMoney(perPerson)} por persona`}
          </p>
          <div className="text-right">
            <p className="text-xs text-muted-foreground">Total</p>
            <p className="text-2xl font-semibold tabular">{formatMoney(total)}</p>
          </div>
        </div>
      </section>

      <section className="rounded-2xl border bg-card p-4 sm:p-5 space-y-1.5">
        <Label htmlFor="ev-notes">Notas</Label>
        <textarea
          id="ev-notes"
          value={form.notes}
          onChange={set("notes")}
          rows={3}
          maxLength={1000}
          placeholder="Menú especial, alergias, montaje, hora de entrega…"
          className="w-full rounded-xl border border-input bg-card px-3 py-2.5 outline-none focus:border-primary resize-y"
        />
      </section>

      <div className="flex justify-end">
        <Button type="submit" disabled={saving} className="h-12 rounded-xl px-6">
          {saving && <Loader2 className="animate-spin" />}
          {event ? "Guardar cambios" : "Crear cotización"}
        </Button>
      </div>
    </form>
  );
}
