"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { saveRemovalSettings } from "@/app/auth-actions";
import { callAction } from "@/lib/client-action";
import { Button } from "@/components/ui/button";

/** Autorización para quitar productos de una cuenta (Ajustes → Negocio). */
export function RemovalSettings({ enabled, managers }: { enabled: boolean; managers: number }) {
  const [on, setOn] = useState(enabled);
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => saveRemovalSettings({ enabled: on }));
    setSaving(false);
    if (!res.success) return void toast.error(res.error);
    toast.success(on ? "Quitar productos ahora pide el PIN de un encargado" : "Cualquiera puede quitar productos");
  };

  return (
    <form onSubmit={submit} className="rounded-2xl border bg-card p-5 space-y-4 max-w-3xl mt-5">
      <div>
        <h2 className="font-semibold">Quitar productos de una cuenta</h2>
        <p className="text-sm text-muted-foreground">
          Si lo activas, quitar un producto, vaciar una cuenta o cancelar un pedido para llevar pide el PIN de un encargado. Lo que se
          quite queda anotado en Reportes → Borrados.
        </p>
      </div>
      <label className="flex items-center gap-3 cursor-pointer">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="size-5 accent-[var(--primary)]" />
        <span className="text-sm font-medium">Pedir PIN de encargado para quitar productos</span>
      </label>
      {managers === 0 && (
        <p className="text-sm text-amber-200">
          Aún no hay encargados que puedan autorizar: márcalos en{" "}
          <Link href="/admin/usuarios" className="text-primary font-medium">
            Personal
          </Link>
          .
        </p>
      )}
      <Button type="submit" className="h-11 rounded-xl" disabled={saving}>
        {saving && <Loader2 className="animate-spin" />} Guardar
      </Button>
    </form>
  );
}
