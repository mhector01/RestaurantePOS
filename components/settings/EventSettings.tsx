"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Plus, X } from "lucide-react";
import { saveEventSettings } from "@/app/event-actions";
import { callAction } from "@/lib/client-action";
import { MAX_EVENT_TYPES, cleanEventTypes } from "@/lib/events";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

/** Ajustes → Eventos: encender el módulo y los tipos de evento que ofrece el restaurante. */
export function EventSettings({ enabled, types, quoteTerms }: { enabled: boolean; types: string[]; quoteTerms: string }) {
  const router = useRouter();
  const [on, setOn] = useState(enabled);
  const [list, setList] = useState(types);
  const [draft, setDraft] = useState("");
  const [terms, setTerms] = useState(quoteTerms);
  const [saving, setSaving] = useState(false);

  const add = () => {
    const next = cleanEventTypes([...list, draft]);
    if (next.length === list.length) return void toast.error(draft.trim() ? "Ese tipo ya está" : "Escribe el tipo");
    setList(next);
    setDraft("");
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => saveEventSettings({ enabled: on, types: list, quoteTerms: terms }));
    setSaving(false);
    if (!res.success) return void toast.error(res.error ?? "No se pudo guardar");
    toast.success("Ajustes de eventos guardados");
    router.refresh();
  };

  return (
    <form onSubmit={submit} className="rounded-2xl border bg-card p-5 space-y-5 max-w-3xl">
      <div>
        <h2 className="font-semibold">Eventos y encargos</h2>
        <p className="text-sm text-muted-foreground">
          Cotizaciones para graduaciones, bautizos, cenas navideñas y pedidos por encargo: platos con el precio que se acuerde con el
          cliente, anticipos en efectivo, transferencia o tarjeta, y el saldo que falta cobrar.
        </p>
      </div>

      <label className="flex items-start gap-3 cursor-pointer">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="size-5 mt-0.5 accent-[var(--primary)]" />
        <span>
          <span className="block text-sm font-medium">Usar eventos y encargos</span>
          <span className="block text-xs text-muted-foreground">
            Aparece “Eventos” en el menú del panel. Apagarlo solo lo esconde: lo guardado no se borra.
          </span>
        </span>
      </label>

      {on && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Tipos de evento</p>
          <div className="flex flex-wrap gap-2">
            {list.map((t) => (
              <span key={t} className="h-9 pl-3 pr-1 rounded-full border bg-muted/40 text-sm inline-flex items-center gap-1">
                {t}
                <button
                  type="button"
                  onClick={() => setList((l) => l.filter((x) => x !== t))}
                  aria-label={`Quitar ${t}`}
                  className="size-7 grid place-items-center rounded-full text-muted-foreground hover:text-red-300 hover:bg-red-500/10"
                >
                  <X className="size-3.5" />
                </button>
              </span>
            ))}
          </div>
          {list.length < MAX_EVENT_TYPES && (
            <div className="flex gap-2 max-w-sm">
              <Input
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    add();
                  }
                }}
                placeholder="Ej. Primera comunión"
                aria-label="Nuevo tipo de evento"
                className="h-11 rounded-xl"
              />
              <Button type="button" variant="outline" onClick={add} className="h-11 rounded-xl">
                <Plus /> Agregar
              </Button>
            </div>
          )}
          <p className="text-xs text-muted-foreground">Quitar un tipo no cambia los eventos que ya lo usan.</p>
        </div>
      )}

      {on && (
        <label className="block space-y-1.5">
          <span className="block text-sm font-medium">Condiciones de la cotización</span>
          <textarea
            value={terms}
            onChange={(e) => setTerms(e.target.value)}
            rows={4}
            maxLength={800}
            placeholder={"Ej.\nPrecios incluyen ISV.\nSe reserva con el 50 % de anticipo.\nCotización válida por 15 días."}
            className="w-full rounded-xl border border-input bg-card px-3 py-2.5 text-sm outline-none focus:border-primary resize-y"
          />
          <span className="block text-xs text-muted-foreground">Salen al pie de cada cotización en PDF. Déjalo vacío si no quieres condiciones.</span>
        </label>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" className="h-11 rounded-xl" disabled={saving}>
          {saving && <Loader2 className="animate-spin" />} Guardar
        </Button>
        {enabled && (
          <Link href="/admin/eventos" className="text-sm text-primary underline-offset-2 hover:underline">
            Ir a Eventos
          </Link>
        )}
      </div>
    </form>
  );
}
