"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Ban, CheckCircle2, Loader2, Plus, RotateCcw, X } from "lucide-react";
import { addEventPayment, setEventStatus, voidEventPayment } from "@/app/event-actions";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { EVENT_PAYMENT_METHODS, EVENT_PAYMENT_METHOD_LABEL, eventBalance } from "@/lib/events";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

export interface PanelPayment {
  id: number;
  amount: number;
  method: string;
  reference: string;
  receivedBy: string;
  receivedAt: string; // ya con formato
  status: string;
  voidReason: string | null;
}

interface Props {
  id: number;
  status: string;
  total: number;
  paid: number;
  cancelReason: string | null;
  payments: PanelPayment[];
}

/** Columna del evento: total, anticipos, saldo y los botones para cambiar el estado. */
export function EventPanel({ id, status, total, paid, cancelReason, payments }: Props) {
  const router = useRouter();
  const balance = eventBalance({ total, paid });
  const [busy, setBusy] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [paying, setPaying] = useState(false);
  const [voiding, setVoiding] = useState<PanelPayment | null>(null);

  const move = async (to: string, label: string) => {
    setBusy(to);
    const res = await callAction(() => setEventStatus(id, to));
    setBusy(null);
    if (!res.success) return void toast.error(res.error ?? "No se pudo cambiar");
    toast.success(label);
    router.refresh();
  };

  return (
    <div className="space-y-4">
      <section className="rounded-2xl border bg-card p-4 sm:p-5 space-y-3">
        <div className="grid grid-cols-2 gap-2 text-sm tabular">
          <span className="text-muted-foreground">Total</span>
          <span className="text-right font-semibold">{formatMoney(total)}</span>
          <span className="text-muted-foreground">Anticipos</span>
          <span className="text-right">{formatMoney(paid)}</span>
        </div>
        <div className="flex items-end justify-between border-t pt-3">
          <span className="text-sm text-muted-foreground">Saldo pendiente</span>
          <span className={cn("text-2xl font-semibold tabular", balance === 0 ? "text-emerald-400" : "")}>{formatMoney(balance)}</span>
        </div>
        {status !== "CANCELLED" && balance > 0 && (
          <Button onClick={() => setPaying(true)} className="w-full h-11 rounded-xl">
            <Plus /> Registrar anticipo
          </Button>
        )}
      </section>

      <section className="rounded-2xl border bg-card p-4 sm:p-5 space-y-2">
        <h2 className="font-semibold mb-1">Estado</h2>
        {status === "CANCELLED" && <p className="text-sm text-red-300">Cancelado{cancelReason ? `: ${cancelReason}` : ""}</p>}
        {status === "QUOTE" && (
          <>
            <p className="text-sm text-muted-foreground">Cotización: el cliente aún no confirma. Al registrar el primer anticipo queda confirmado.</p>
            <Button variant="outline" disabled={!!busy} onClick={() => move("CONFIRMED", "Evento confirmado")} className="w-full h-11 rounded-xl">
              {busy === "CONFIRMED" ? <Loader2 className="animate-spin" /> : <CheckCircle2 />} Confirmar sin anticipo
            </Button>
          </>
        )}
        {status === "CONFIRMED" && (
          <>
            <Button variant="outline" disabled={!!busy} onClick={() => move("DONE", "Evento marcado como realizado")} className="w-full h-11 rounded-xl">
              {busy === "DONE" ? <Loader2 className="animate-spin" /> : <CheckCircle2 />} Marcar realizado
            </Button>
            <Button variant="ghost" disabled={!!busy} onClick={() => move("QUOTE", "Volvió a cotización")} className="w-full h-10 rounded-xl text-muted-foreground">
              <RotateCcw /> Volver a cotización
            </Button>
          </>
        )}
        {status === "DONE" && (
          <>
            <p className="text-sm text-emerald-400">Realizado.</p>
            <Button variant="ghost" disabled={!!busy} onClick={() => move("CONFIRMED", "Volvió a confirmado")} className="w-full h-10 rounded-xl text-muted-foreground">
              <RotateCcw /> Volver a confirmado (para editar)
            </Button>
          </>
        )}
        {(status === "QUOTE" || status === "CONFIRMED") && (
          <Button variant="ghost" disabled={!!busy} onClick={() => setCancelling(true)} className="w-full h-10 rounded-xl text-red-300 hover:text-red-200">
            <Ban /> Cancelar evento
          </Button>
        )}
        {status === "CANCELLED" && (
          <Button variant="outline" disabled={!!busy} onClick={() => move("QUOTE", "Evento reabierto como cotización")} className="w-full h-11 rounded-xl">
            {busy === "QUOTE" ? <Loader2 className="animate-spin" /> : <RotateCcw />} Reabrir como cotización
          </Button>
        )}
      </section>

      <section className="rounded-2xl border bg-card overflow-hidden">
        <h2 className="font-semibold px-4 sm:px-5 pt-4 sm:pt-5 pb-3">Anticipos</h2>
        {payments.length === 0 ? (
          <p className="px-4 sm:px-5 pb-5 text-sm text-muted-foreground">Todavía no hay anticipos.</p>
        ) : (
          <ul className="divide-y border-t">
            {payments.map((p) => {
              const voided = p.status === "VOID";
              return (
                <li key={p.id} className={cn("px-4 sm:px-5 py-3 flex items-start gap-3", voided && "opacity-60")}>
                  <div className="flex-1 min-w-0">
                    <p className={cn("font-medium tabular", voided && "line-through")}>
                      {formatMoney(p.amount)} <span className="text-muted-foreground font-normal">· {EVENT_PAYMENT_METHOD_LABEL[p.method] ?? p.method}</span>
                    </p>
                    <p className="text-xs text-muted-foreground truncate">
                      {p.receivedAt} · {p.receivedBy}
                      {p.reference && ` · Ref. ${p.reference}`}
                    </p>
                    {voided && <p className="text-xs text-red-300 truncate">Anulado: {p.voidReason}</p>}
                  </div>
                  {!voided && (
                    <button
                      type="button"
                      onClick={() => setVoiding(p)}
                      aria-label="Anular anticipo"
                      className="size-9 grid place-items-center rounded-lg text-muted-foreground hover:text-red-300 hover:bg-red-500/10"
                    >
                      <X className="size-4" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <PaymentDialog open={paying} onClose={() => setPaying(false)} id={id} balance={balance} />
      <ReasonDialog
        open={cancelling}
        onClose={() => setCancelling(false)}
        title="Cancelar evento"
        description={paid > 0 ? `Tiene ${formatMoney(paid)} en anticipos: quedan anotados; si se devuelven, anúlalos con el motivo.` : "Queda en la lista de cancelados."}
        confirm="Cancelar evento"
        run={(reason) => setEventStatus(id, "CANCELLED", reason)}
        done="Evento cancelado"
      />
      <ReasonDialog
        open={!!voiding}
        onClose={() => setVoiding(null)}
        title="Anular anticipo"
        description={voiding ? `${formatMoney(voiding.amount)} · ${EVENT_PAYMENT_METHOD_LABEL[voiding.method] ?? voiding.method}. Úsalo si se registró mal o se devolvió.` : ""}
        confirm="Anular"
        run={(reason) => voidEventPayment(voiding!.id, reason)}
        done="Anticipo anulado"
      />
    </div>
  );
}

function PaymentDialog({ open, onClose, id, balance }: { open: boolean; onClose: () => void; id: number; balance: number }) {
  const router = useRouter();
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("CASH");
  const [reference, setReference] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => addEventPayment(id, { amount: Number(amount || 0), method, reference }));
    setSaving(false);
    if (!res.success) return void toast.error(res.error ?? "No se pudo guardar");
    toast.success("confirmed" in res && res.confirmed ? "Anticipo registrado · evento confirmado" : "Anticipo registrado");
    setAmount("");
    setReference("");
    onClose();
    router.refresh();
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-md rounded-3xl">
        <DialogHeader>
          <DialogTitle>Registrar anticipo</DialogTitle>
          <DialogDescription>Saldo pendiente: {formatMoney(balance)}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">{BUSINESS.currency}</span>
            <Input
              autoFocus
              inputMode="decimal"
              aria-label="Monto"
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, "").slice(0, 10))}
              placeholder="0.00"
              className="h-12 rounded-xl pl-8 text-lg tabular"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => setAmount(String(Math.round((balance / 2) * 100) / 100))} className="h-9 px-3 rounded-lg border text-sm hover:border-primary/50">
              50 %
            </button>
            <button type="button" onClick={() => setAmount(String(balance))} className="h-9 px-3 rounded-lg border text-sm hover:border-primary/50">
              Todo el saldo
            </button>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {EVENT_PAYMENT_METHODS.map((m) => (
              <button
                key={m.value}
                type="button"
                onClick={() => setMethod(m.value)}
                className={cn(
                  "h-11 rounded-xl border text-sm font-medium",
                  method === m.value ? "bg-primary/15 border-primary/50 text-primary" : "text-muted-foreground hover:text-foreground"
                )}
              >
                {m.label}
              </button>
            ))}
          </div>
          {method !== "CASH" && (
            <Input
              aria-label="Referencia"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder={method === "TRANSFER" ? "Número de transferencia (opcional)" : "Voucher (opcional)"}
              className="h-11 rounded-xl"
            />
          )}
          <Button type="submit" disabled={saving} className="w-full h-12 rounded-xl">
            {saving && <Loader2 className="animate-spin" />} Registrar
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ReasonDialog({
  open,
  onClose,
  title,
  description,
  confirm,
  run,
  done,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirm: string;
  run: (reason: string) => Promise<{ success: boolean; error?: string }>;
  done: string;
}) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => run(reason));
    setSaving(false);
    if (!res.success) return void toast.error(res.error ?? "No se pudo guardar");
    toast.success(done);
    setReason("");
    onClose();
    router.refresh();
  };
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-md rounded-3xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <Input autoFocus aria-label="Motivo" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Motivo" className="h-12 rounded-xl" />
          <Button type="submit" variant="destructive" disabled={saving} className="w-full h-12 rounded-xl">
            {saving && <Loader2 className="animate-spin" />} {confirm}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
