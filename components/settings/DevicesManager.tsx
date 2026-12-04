"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { KeyRound, Loader2, MonitorSmartphone, Plus, Receipt, Trash2 } from "lucide-react";
import { createDevice, newPairingCode, revokeDeviceAction } from "@/app/offline-actions";
import { callAction } from "@/lib/client-action";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ConfirmAction } from "@/components/pos/ConfirmAction";
import { cn } from "@/lib/utils";

export const KIND_LABEL: Record<string, string> = {
  CAJA: "Caja",
  MESERO: "Teléfono o tablet de mesero",
  COCINA: "Pantalla de cocina",
  SERVIDOR_LOCAL: "Servidor local",
};

export interface DeviceRow {
  id: number;
  name: string;
  kind: string;
  canInvoice: boolean;
  paired: boolean;
  pairingExpiresAt: string | null;
  lastSeenAt: string | null;
  revokedAt: string | null;
  blocks: { id: number; from: string; to: string; lastUsed: string | null }[];
}

const when = (iso: string) => new Date(iso).toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });
const time = (iso: string) => new Date(iso).toLocaleTimeString("es-HN", { hour: "numeric", minute: "2-digit" });

function status(d: DeviceRow) {
  if (d.revokedAt) return { text: `Dado de baja el ${when(d.revokedAt)}`, tone: "muted" as const };
  if (!d.paired) {
    return d.pairingExpiresAt && new Date(d.pairingExpiresAt) > new Date()
      ? { text: `Esperando emparejar (el código vence a las ${time(d.pairingExpiresAt)})`, tone: "warn" as const }
      : { text: "Sin emparejar: genera un código nuevo", tone: "warn" as const };
  }
  return { text: d.lastSeenAt ? `Última conexión: ${when(d.lastSeenAt)}` : "Emparejado", tone: "ok" as const };
}

/** Ajustes → Sin conexión: aparatos que pueden trabajar sin internet. */
export function DevicesManager({ devices, isOwner }: { devices: DeviceRow[]; isOwner: boolean }) {
  const router = useRouter();
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: "", kind: "CAJA", canInvoice: true });
  const [saving, setSaving] = useState(false);
  const [code, setCode] = useState<{ name: string; code: string; expiresAt: string } | null>(null);

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => createDevice(form));
    setSaving(false);
    if (!res.success) return void toast.error(res.error);
    setAdding(false);
    setCode({ name: form.name.trim(), code: res.code!, expiresAt: res.expiresAt! });
    setForm({ name: "", kind: "CAJA", canInvoice: true });
    router.refresh();
  };

  const regenerate = async (d: DeviceRow) => {
    const res = await callAction(() => newPairingCode(d.id));
    if (!res.success) return void toast.error(res.error);
    setCode({ name: d.name, code: res.code!, expiresAt: res.expiresAt! });
    router.refresh();
  };

  const active = devices.filter((d) => !d.revokedAt);
  const revoked = devices.filter((d) => d.revokedAt);

  return (
    <section className="max-w-3xl rounded-2xl border bg-card p-5 space-y-4">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h2 className="font-semibold flex items-center gap-2">
            <MonitorSmartphone className="size-4 text-primary" /> Aparatos
          </h2>
          <p className="text-sm text-muted-foreground">
            Cajas, tablets y teléfonos que pueden seguir trabajando si se va el internet. Al volver, suben solos lo que hicieron.
          </p>
        </div>
        {isOwner && (
          <Button className="h-10 rounded-xl" onClick={() => setAdding(true)}>
            <Plus /> Agregar aparato
          </Button>
        )}
      </div>

      {active.length === 0 ? (
        <p className="text-sm text-muted-foreground rounded-xl border border-dashed p-4">
          Todavía no hay aparatos. {isOwner ? "Agrega la caja principal primero." : "El dueño puede agregarlos."}
        </p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {active.map((d) => {
            const s = status(d);
            return (
              <li key={d.id} className="flex items-start gap-3 px-4 py-3">
                <div className="flex-1 min-w-0 space-y-0.5">
                  <p className="text-sm font-medium truncate">{d.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {KIND_LABEL[d.kind] ?? d.kind}
                    {d.canInvoice ? " · factura" : " · no factura"}
                  </p>
                  <p className={cn("text-xs", s.tone === "ok" ? "text-emerald-400" : "text-amber-400")}>{s.text}</p>
                  {d.blocks.map((b) => (
                    <p key={b.id} className="text-xs text-muted-foreground flex items-center gap-1.5">
                      <Receipt className="size-3.5 shrink-0" />
                      <span className="tabular">
                        Facturas {b.from} a {b.to}
                        {b.lastUsed ? ` · usada hasta ${b.lastUsed}` : " · sin usar"}
                      </span>
                    </p>
                  ))}
                </div>
                {isOwner && (
                  <div className="flex gap-1 shrink-0">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-9 rounded-xl"
                      title="Código nuevo para emparejar"
                      aria-label={`Código nuevo para ${d.name}`}
                      onClick={() => regenerate(d)}
                    >
                      <KeyRound className="size-4" />
                    </Button>
                    <ConfirmAction
                      title={`¿Dar de baja ${d.name}?`}
                      description="Ya no podrá sincronizar. Lo que tenga sin subir se pierde, y los números de factura que no usó quedan registrados como no utilizados."
                      confirmLabel="Dar de baja"
                      successMessage="Aparato dado de baja"
                      action={async () => {
                        const res = await revokeDeviceAction(d.id);
                        router.refresh();
                        return res;
                      }}
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-9 rounded-xl text-red-300 hover:text-red-200"
                        title="Dar de baja"
                        aria-label={`Dar de baja ${d.name}`}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </ConfirmAction>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {revoked.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Dados de baja ({revoked.length})</summary>
          <ul className="mt-2 space-y-1 text-muted-foreground">
            {revoked.map((d) => (
              <li key={d.id}>
                {d.name} · {status(d).text}
              </li>
            ))}
          </ul>
        </details>
      )}

      <Dialog open={adding} onOpenChange={(v) => !saving && setAdding(v)}>
        <DialogContent className="sm:max-w-md rounded-2xl">
          <form onSubmit={create} className="space-y-4">
            <DialogHeader>
              <DialogTitle>Agregar aparato</DialogTitle>
              <DialogDescription>Te daremos un código para escribir en el aparato. Vence en 10 minutos.</DialogDescription>
            </DialogHeader>
            <label className="block space-y-1.5">
              <span className="block text-sm font-medium">Nombre</span>
              <Input
                required
                autoFocus
                placeholder="Caja 1, Tablet terraza…"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value.slice(0, 40) }))}
                className="h-11 rounded-xl"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="block text-sm font-medium">Tipo</span>
              <select
                value={form.kind}
                onChange={(e) => {
                  const kind = e.target.value;
                  setForm((f) => ({ ...f, kind, canInvoice: kind === "CAJA" || kind === "SERVIDOR_LOCAL" }));
                }}
                className="h-11 w-full rounded-xl border bg-transparent px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {Object.entries(KIND_LABEL).map(([value, label]) => (
                  <option key={value} value={value} className="bg-background">
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={form.canInvoice}
                onChange={(e) => setForm((f) => ({ ...f, canInvoice: e.target.checked }))}
                className="size-5 mt-0.5 accent-[var(--primary)]"
              />
              <span className="text-sm">
                <span className="font-medium">Cobra y factura sin internet</span>
                <span className="block text-muted-foreground">
                  Recibe un bloque de números de factura apartados solo para él. Déjalo apagado en los teléfonos que solo toman pedidos.
                </span>
              </span>
            </label>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" className="h-11" onClick={() => setAdding(false)} disabled={saving}>
                Cancelar
              </Button>
              <Button type="submit" className="h-11" disabled={saving}>
                {saving && <Loader2 className="animate-spin" />} Crear código
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={!!code} onOpenChange={(v) => !v && setCode(null)}>
        <DialogContent className="sm:max-w-sm rounded-2xl">
          <DialogHeader>
            <DialogTitle>Código para {code?.name}</DialogTitle>
            <DialogDescription>
              En el aparato, abre <span className="font-mono text-foreground">{typeof window !== "undefined" ? window.location.host : ""}/aparato</span>{" "}
              y escribe este código. Sirve una sola vez. Vence a las {code ? time(code.expiresAt) : ""}
            </DialogDescription>
          </DialogHeader>
          <p className="text-center font-mono text-4xl font-semibold tracking-[0.2em] py-4 select-all">{code?.code}</p>
          <DialogFooter>
            <Button className="h-11 w-full" onClick={() => setCode(null)}>
              Listo
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
