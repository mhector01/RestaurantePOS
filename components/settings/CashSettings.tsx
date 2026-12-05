"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Check, Loader2, Pencil, Plus, Power, Wallet, X } from "lucide-react";
import { saveCashSettings, saveRegister, setRegisterActive } from "@/app/cash-actions";
import { callAction } from "@/lib/client-action";
import { BUSINESS } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface RegisterRow {
  id: number;
  name: string;
  active: boolean;
  openBy: string | null; // Quién tiene el turno abierto ahora
}

interface Props {
  enabled: boolean;
  withdrawalLimit: number;
  blindClose: boolean;
  registers: RegisterRow[];
  cashiers: string[];
}

/** Ajustes → Caja: turnos de caja, límite de retiros, cierre ciego y cajas. */
export function CashSettings({ enabled, withdrawalLimit, blindClose, registers, cashiers }: Props) {
  const [form, setForm] = useState({ enabled, limit: String(withdrawalLimit || 0), blindClose });
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() =>
      saveCashSettings({ enabled: form.enabled, withdrawalLimit: Number(form.limit || 0), blindClose: form.blindClose })
    );
    setSaving(false);
    if (!res.success) return void toast.error(res.error);
    toast.success("Ajustes de caja guardados");
  };

  return (
    <>
      <form onSubmit={submit} className="rounded-2xl border bg-card p-5 space-y-5 max-w-3xl">
        <div>
          <h2 className="font-semibold">Turnos de caja</h2>
          <p className="text-sm text-muted-foreground">
            Cada turno se abre con un fondo inicial y se cierra contando el efectivo. Durante el turno se anotan los retiros, gastos y
            entradas de efectivo, y al cerrar se ve si hubo faltante o sobrante.
          </p>
        </div>

        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
            className="size-5 mt-0.5 accent-[var(--primary)]"
          />
          <span>
            <span className="block text-sm font-medium">Usar turnos de caja</span>
            <span className="block text-xs text-muted-foreground">
              Apagado, se usa el cierre de caja de siempre (Reportes → Caja).
            </span>
          </span>
        </label>

        {form.enabled && (
          <>
            <label className="block space-y-1.5 max-w-xs">
              <span className="block text-sm font-medium">Retiros y gastos sin autorización hasta</span>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">{BUSINESS.currency}</span>
                <Input
                  inputMode="decimal"
                  value={form.limit}
                  onChange={(e) => setForm((f) => ({ ...f, limit: e.target.value.replace(/[^\d.]/g, "").slice(0, 9) }))}
                  className="h-12 rounded-xl pl-7 tabular"
                />
              </div>
              <span className="block text-xs text-muted-foreground">
                Arriba de este monto se pide el PIN de un encargado y queda anotado quién autorizó. Con 0 siempre se pide.
              </span>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={form.blindClose}
                onChange={(e) => setForm((f) => ({ ...f, blindClose: e.target.checked }))}
                className="size-5 mt-0.5 accent-[var(--primary)]"
              />
              <span>
                <span className="block text-sm font-medium">Cierre ciego</span>
                <span className="block text-xs text-muted-foreground">
                  Quien cierra escribe el efectivo contado sin ver antes cuánto debería haber. Es lo más seguro contra faltantes.
                </span>
              </span>
            </label>
          </>
        )}

        <Button type="submit" className="h-11 rounded-xl" disabled={saving}>
          {saving && <Loader2 className="animate-spin" />} Guardar
        </Button>
      </form>

      {enabled && (
        <>
          <Registers registers={registers} />
          <div className="rounded-2xl border bg-card p-5 max-w-3xl mt-5">
            <h2 className="font-semibold">Quién maneja la caja</h2>
            <p className="text-sm text-muted-foreground">
              Abren y cierran turnos los encargados y las personas marcadas como cajeros en{" "}
              <Link href="/admin/usuarios" className="text-primary underline-offset-2 hover:underline">
                Personal
              </Link>
              .
            </p>
            <p className="text-sm mt-3">
              {cashiers.length > 0 ? cashiers.join(", ") : <span className="text-amber-300">Nadie todavía: marca al menos un cajero.</span>}
            </p>
          </div>
        </>
      )}
    </>
  );
}

function Registers({ registers }: { registers: RegisterRow[] }) {
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const start = (id: number | "new", current = "") => {
    setEditing(id);
    setName(current);
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const res = await callAction(() => saveRegister(editing === "new" ? null : (editing as number), name));
    setBusy(false);
    if (!res.success) return void toast.error(res.error);
    setEditing(null);
  };

  const toggle = async (r: RegisterRow) => {
    setBusy(true);
    const res = await callAction(() => setRegisterActive(r.id, !r.active));
    setBusy(false);
    if (!res.success) toast.error(res.error);
  };

  const form = (
    <form onSubmit={save} className="flex gap-2 flex-1">
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ej. Barra" autoFocus className="h-10 rounded-xl" maxLength={40} />
      <Button type="submit" size="icon" className="size-10 rounded-xl shrink-0" disabled={busy} aria-label="Guardar caja">
        {busy ? <Loader2 className="animate-spin" /> : <Check />}
      </Button>
      <Button type="button" variant="ghost" size="icon" className="size-10 rounded-xl shrink-0" onClick={() => setEditing(null)} aria-label="Cancelar">
        <X />
      </Button>
    </form>
  );

  return (
    <div className="rounded-2xl border bg-card p-5 max-w-3xl mt-5 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="font-semibold">Cajas</h2>
          <p className="text-sm text-muted-foreground">
            Cada caja lleva su propio turno. Si cobras en un solo lugar, con una caja basta.
          </p>
        </div>
        {editing === null && (
          <Button variant="outline" className="h-10 rounded-xl shrink-0" onClick={() => start("new")}>
            <Plus /> Agregar
          </Button>
        )}
      </div>

      <ul className="divide-y rounded-xl border">
        {registers.map((r) => (
          <li key={r.id} className={cn("flex items-center gap-3 px-3 py-2.5 min-h-14", !r.active && "opacity-60")}>
            <Wallet className="size-4 text-muted-foreground shrink-0" />
            {editing === r.id ? (
              form
            ) : (
              <>
                <div className="flex-1 min-w-0">
                  <p className="font-medium truncate">{r.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {!r.active ? "Desactivada" : r.openBy ? `Turno abierto por ${r.openBy}` : "Sin turno abierto"}
                  </p>
                </div>
                <Button variant="ghost" size="icon" className="size-10 rounded-xl" onClick={() => start(r.id, r.name)} aria-label={`Renombrar ${r.name}`}>
                  <Pencil className="size-4" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-10 rounded-xl"
                  disabled={busy}
                  onClick={() => toggle(r)}
                  aria-label={r.active ? `Desactivar ${r.name}` : `Activar ${r.name}`}
                  title={r.active ? "Desactivar" : "Activar"}
                >
                  <Power className="size-4" />
                </Button>
              </>
            )}
          </li>
        ))}
        {editing === "new" && <li className="flex items-center gap-3 px-3 py-2.5">{form}</li>}
      </ul>
    </div>
  );
}
