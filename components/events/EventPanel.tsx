"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Ban, CheckCircle2, HandCoins, Loader2, Plus, ReceiptText, RotateCcw, X } from "lucide-react";
import { addEventPayment, setEventStatus, voidEventPayment } from "@/app/event-actions";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { EVENT_PAYMENT_METHODS, EVENT_PAYMENT_METHOD_LABEL, eventBalance } from "@/lib/events";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { ReceiptData } from "@/lib/quote-pdf";
import { ReceiptDialog } from "@/components/events/ReceiptDialog";
import { ChargeDialog } from "@/components/events/ChargeDialog";
import { InvoiceActions } from "@/components/fiscal/InvoiceActions";

export interface PanelPayment {
  id: number;
  amount: number;
  method: string;
  reference: string;
  receivedBy: string;
  receivedAt: string; // ya con formato
  status: string;
  voidReason: string | null;
  /** Para el comprobante. */
  receipt: ReceiptData;
  /** En efectivo y el turno donde entró ya cerró: anularlo es una devolución desde una caja abierta. */
  refundFromOpenShift: boolean;
}

export interface OpenShift {
  id: number;
  name: string;
}

/** El evento ya se cobró: su venta y su factura. */
export interface EventCharged {
  at: string; // ya con formato
  method: string; // ya con texto
  balance: number;
  invoice: { id: number; number: string; voided: boolean } | null;
}

interface Props {
  id: number;
  number: number;
  customerName: string;
  charged: EventCharged | null;
  status: string;
  total: number;
  paid: number;
  cancelReason: string | null;
  payments: PanelPayment[];
  /** Con turnos de caja encendidos: las cajas abiertas (el efectivo entra a una de ellas). */
  shifts: { enabled: boolean; open: OpenShift[] };
}

/** Columna del evento: total, anticipos, saldo y los botones para cambiar el estado. */
export function EventPanel({ id, number, customerName, charged, status, total, paid, cancelReason, payments, shifts }: Props) {
  const router = useRouter();
  // Cobrado: la venta saldó lo que faltaba
  const balance = charged ? 0 : eventBalance({ total, paid });
  const [busy, setBusy] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [paying, setPaying] = useState(false);
  const [charging, setCharging] = useState(false);
  const [voiding, setVoiding] = useState<PanelPayment | null>(null);
  const [receipt, setReceipt] = useState<ReceiptData | null>(null);
  // Recién registrado: se abre su comprobante en cuanto llega en la lista
  const [justPaid, setJustPaid] = useState<number | null>(null);
  const shownReceipt = receipt ?? (justPaid ? (payments.find((x) => x.id === justPaid)?.receipt ?? null) : null);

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
          {charged && (
            <>
              <span className="text-muted-foreground">Saldo cobrado</span>
              <span className="text-right">{formatMoney(charged.balance)}</span>
            </>
          )}
        </div>
        <div className="flex items-end justify-between border-t pt-3">
          <span className="text-sm text-muted-foreground">Saldo pendiente</span>
          <span className={cn("text-2xl font-semibold tabular", balance === 0 ? "text-emerald-400" : "")}>{formatMoney(balance)}</span>
        </div>
        {(status === "QUOTE" || status === "CONFIRMED") && (
          <div className="grid gap-2">
            <Button onClick={() => setCharging(true)} className="w-full h-11 rounded-xl">
              <HandCoins /> Cobrar evento
            </Button>
            {balance > 0 && (
              <Button variant="outline" onClick={() => setPaying(true)} className="w-full h-11 rounded-xl">
                <Plus /> Registrar anticipo
              </Button>
            )}
          </div>
        )}
        {charged && (
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/30 px-3 py-2.5 text-sm space-y-1">
            <p className="font-medium text-emerald-300">Cobrado · {charged.at}</p>
            <p className="text-muted-foreground">
              {charged.balance > 0 ? `Saldo ${formatMoney(charged.balance)} en ${charged.method.toLowerCase()}` : "Pagado completo con anticipos"}
            </p>
            {charged.invoice ? (
              <div className="flex items-center justify-between gap-2">
                <span className={cn("tabular", charged.invoice.voided && "line-through text-muted-foreground")}>Factura {charged.invoice.number}</span>
                <InvoiceActions id={charged.invoice.id} number={charged.invoice.number} voided={charged.invoice.voided} />
              </div>
            ) : (
              <p className="text-muted-foreground">Sin factura (facturación apagada o sin rango CAI).</p>
            )}
          </div>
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
            <p className="text-sm text-muted-foreground">Confirmado. Al terminar, usa “Cobrar evento”: queda realizado con su factura.</p>
            <Button variant="ghost" disabled={!!busy} onClick={() => move("QUOTE", "Volvió a cotización")} className="w-full h-10 rounded-xl text-muted-foreground">
              <RotateCcw /> Volver a cotización
            </Button>
          </>
        )}
        {status === "DONE" && (
          <>
            <p className="text-sm text-emerald-400">Realizado.</p>
            {!charged && (
              <Button variant="ghost" disabled={!!busy} onClick={() => move("CONFIRMED", "Volvió a confirmado")} className="w-full h-10 rounded-xl text-muted-foreground">
                <RotateCcw /> Volver a confirmado (para editar)
              </Button>
            )}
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
                      {formatMoney(p.amount)} <span className="text-muted-foreground font-normal">· {EVENT_PAYMENT_METHOD_LABEL[p.method] ?? p.method}{p.receipt.number ? ` · #${p.receipt.number}` : ""}</span>
                    </p>
                    <p className="text-xs text-muted-foreground truncate">
                      {p.receivedAt} · {p.receivedBy}
                      {p.reference && ` · Ref. ${p.reference}`}
                    </p>
                    {voided && <p className="text-xs text-red-300 truncate">Anulado: {p.voidReason}</p>}
                  </div>
                  <button
                    type="button"
                    onClick={() => setReceipt(p.receipt)}
                    aria-label="Comprobante de pago"
                    title="Comprobante"
                    className="size-9 grid place-items-center rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted"
                  >
                    <ReceiptText className="size-4" />
                  </button>
                  {!voided && !charged && (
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

      <ChargeDialog
        open={charging}
        onClose={() => setCharging(false)}
        id={id}
        number={number}
        customerName={customerName}
        total={total}
        paid={paid}
        shifts={shifts}
      />
      <PaymentDialog open={paying} onClose={() => setPaying(false)} id={id} balance={balance} shifts={shifts} onPaid={setJustPaid} />
      <ReceiptDialog
        data={shownReceipt}
        onClose={() => {
          setReceipt(null);
          setJustPaid(null);
        }}
      />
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
        description={
          voiding
            ? `${formatMoney(voiding.amount)} · ${EVENT_PAYMENT_METHOD_LABEL[voiding.method] ?? voiding.method}. ` +
              (voiding.refundFromOpenShift
                ? "El turno donde entró ya cerró: se anota como devolución (salida) en la caja abierta."
                : voiding.method === "CASH" && shifts.enabled
                  ? "También se quita la entrada de la caja del turno."
                  : "Úsalo si se registró mal o se devolvió.")
            : ""
        }
        confirm="Anular"
        shiftChoice={voiding?.refundFromOpenShift && shifts.open.length > 1 ? shifts.open : undefined}
        run={(reason, shiftId) => voidEventPayment(voiding!.id, reason, shiftId)}
        done="Anticipo anulado"
      />
    </div>
  );
}

function PaymentDialog({
  open,
  onClose,
  id,
  balance,
  shifts,
  onPaid,
}: {
  open: boolean;
  onClose: () => void;
  id: number;
  balance: number;
  shifts: Props["shifts"];
  onPaid: (paymentId: number) => void;
}) {
  const router = useRouter();
  const [shiftId, setShiftId] = useState<number | null>(null);
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("CASH");
  const [reference, setReference] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => addEventPayment(id, { amount: Number(amount || 0), method, reference, shiftId }));
    setSaving(false);
    if (!res.success) return void toast.error(res.error ?? "No se pudo guardar");
    toast.success("confirmed" in res && res.confirmed ? "Anticipo registrado · evento confirmado" : "Anticipo registrado");
    setAmount("");
    setReference("");
    onClose();
    if ("paymentId" in res && res.paymentId) onPaid(res.paymentId);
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
          {method === "CASH" && shifts.enabled && shifts.open.length === 0 && (
            <p className="rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2.5 text-sm">
              No hay turno de caja abierto. El efectivo entra a la caja del turno: ábrelo en el punto de venta, o registra el anticipo como
              transferencia o tarjeta.
            </p>
          )}
          {method === "CASH" && shifts.enabled && shifts.open.length === 1 && (
            <p className="text-sm text-muted-foreground">Entra a la caja del turno abierto: {shifts.open[0].name}.</p>
          )}
          {method === "CASH" && shifts.enabled && shifts.open.length > 1 && (
            <select
              aria-label="Caja"
              value={shiftId ?? ""}
              onChange={(e) => setShiftId(e.target.value ? Number(e.target.value) : null)}
              className="w-full h-11 rounded-xl border border-input bg-card px-3"
            >
              <option value="">¿A qué caja entra el efectivo?</option>
              {shifts.open.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
          {method !== "CASH" && (
            <Input
              aria-label="Referencia"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder={method === "TRANSFER" ? "Número de transferencia (opcional)" : "Voucher (opcional)"}
              className="h-11 rounded-xl"
            />
          )}
          <Button
            type="submit"
            disabled={saving || (method === "CASH" && shifts.enabled && shifts.open.length === 0)}
            className="w-full h-12 rounded-xl"
          >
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
  shiftChoice,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description: string;
  confirm: string;
  run: (reason: string, shiftId: number | null) => Promise<{ success: boolean; error?: string }>;
  done: string;
  /** Si hay que elegir de qué caja sale el efectivo. */
  shiftChoice?: OpenShift[];
}) {
  const router = useRouter();
  const [reason, setReason] = useState("");
  const [shiftId, setShiftId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await callAction(() => run(reason, shiftId));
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
          {shiftChoice && (
            <select
              aria-label="Caja"
              value={shiftId ?? ""}
              onChange={(e) => setShiftId(e.target.value ? Number(e.target.value) : null)}
              className="w-full h-11 rounded-xl border border-input bg-card px-3"
            >
              <option value="">¿De qué caja sale la devolución?</option>
              {shiftChoice.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
          <Button type="submit" variant="destructive" disabled={saving} className="w-full h-12 rounded-xl">
            {saving && <Loader2 className="animate-spin" />} {confirm}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
