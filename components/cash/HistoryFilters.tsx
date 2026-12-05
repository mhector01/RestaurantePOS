"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import { ALL_MOVEMENT_TYPES } from "@/lib/cash";

interface Props {
  registers: { id: number; name: string; active: boolean }[];
  people: string[];
  /** En la vista de movimientos también se filtra por tipo. */
  withType: boolean;
}

const selectClass = "h-10 rounded-xl border bg-card px-3 text-sm max-w-full";

/** Filtros del historial de caja (caja, persona y tipo). Se guardan en la dirección, junto al periodo. */
export function HistoryFilters({ registers, people, withType }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();

  const set = (key: string, value: string) => {
    const q = new URLSearchParams(params.toString());
    if (value) q.set(key, value);
    else q.delete(key);
    router.push(`${pathname}?${q.toString()}`, { scroll: false });
  };
  const active = ["caja", "persona", ...(withType ? ["tipo"] : [])].some((k) => params.get(k));

  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      {registers.length > 1 && (
        <select aria-label="Caja" value={params.get("caja") ?? ""} onChange={(e) => set("caja", e.target.value)} className={selectClass}>
          <option value="">Todas las cajas</option>
          {registers.map((r) => (
            <option key={r.id} value={r.id}>
              {r.name}
              {r.active ? "" : " (inactiva)"}
            </option>
          ))}
        </select>
      )}
      <select aria-label="Persona" value={params.get("persona") ?? ""} onChange={(e) => set("persona", e.target.value)} className={selectClass}>
        <option value="">Todas las personas</option>
        {people.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      {withType && (
        <select aria-label="Tipo" value={params.get("tipo") ?? ""} onChange={(e) => set("tipo", e.target.value)} className={selectClass}>
          <option value="">Todos los tipos</option>
          {ALL_MOVEMENT_TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </select>
      )}
      {active && (
        <button
          type="button"
          onClick={() => {
            const q = new URLSearchParams(params.toString());
            ["caja", "persona", "tipo"].forEach((k) => q.delete(k));
            router.push(`${pathname}?${q.toString()}`, { scroll: false });
          }}
          className="h-10 px-3 rounded-xl text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1"
        >
          <X className="size-4" /> Quitar filtros
        </button>
      )}
    </div>
  );
}
