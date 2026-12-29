"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { CheckCircle2, Loader2, Printer } from "lucide-react";
import { chargeEvent } from "@/app/event-actions";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { normalizeRtn } from "@/lib/fiscal";
import { printWhenReady } from "@/lib/print";
import type { EventChargeResult } from "@/lib/ops/event-charge";
import { TicketPrint, type TicketPayment } from "@/components/TicketPrint";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { OpenShift } from "@/components/events/EventPanel";

const METHODS = [
  { value: "CASH", label: "Efectivo" },
  { value: "CARD", label: "Tarjeta" },
  { value: "TRANSFER", label: "Transferencia" },
];

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Cobrar el evento: se descuentan los anticipos, se cobra el saldo y sale una sola factura por el total. */
export function ChargeDialog({
  open,
  onClose,
  id,
  number,
  customerName,
  total,
  paid,
  shifts,
}: {
  open: boolean;
  onClose: () => void;
  id: number;
  number: number;
  customerName: string;
  total: number;
  paid: number;
  shifts: { enabled: boolean; open: OpenShift[] };
}) {
  const router = useRouter();
  const balance = round2(Math.max(0, total - paid));
  const [method, setMethod] = useState("CASH");
  const [received, setReceived] = useState("");
  const [reference, setReference] = useState("");
  const [name, setName] = useState(customerName);
  const [rtn, setRtn] = useState("");
  const [shiftId, setShiftId] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<{
    result: EventChargeResult;
    received: number;
  } | null>(null);
  const [printing, setPrinting] = useState(false);

  const cash = balance > 0 && method === "CASH";
  const receivedNum = Number(received || 0);
  const change =
    cash && receivedNum > balance ? round2(receivedNum - balance) : 0;
  const noShift = shifts.enabled && shifts.open.length === 0;
  const needShift = shifts.enabled && shifts.open.length > 1 && !shiftId;

  const close = () => {
    if (saving) return;
    onClose();
    if (done) {
      setDone(null);
      router.refresh();
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (rtn.trim() && !normalizeRtn(rtn))
      return void toast.error("El RTN debe tener 14 dígitos");
    if (cash && received && receivedNum < balance)
      return void toast.error("Lo recibido es menos que el saldo");
    setSaving(true);
    const res = await callAction(() =>
      chargeEvent(id, { method, reference, shiftId, customer: { name, rtn } }),
    );
    setSaving(false);
    if (!res.success || !("charge" in res) || !res.charge)
      return void toast.error(res.error ?? "No se pudo cobrar");
    if (res.charge.invoiceWarning) toast.warning(res.charge.invoiceWarning);
    toast.success(
      res.charge.invoice
        ? `Evento cobrado · factura ${res.charge.invoice.number}`
        : "Evento cobrado",
    );
    setDone({ result: res.charge, received: cash ? receivedNum : 0 });
  };

  const print = async () => {
    setPrinting(true);
    await printWhenReady();
    setPrinting(false);
  };

  const ticket: TicketPayment | null = done
    ? {
        id: done.result.paymentId,
        amount: done.result.total,
        method: done.result.method,
        reference: done.result.reference,
        createdAt: done.result.createdAt,
        label: `Evento · Cotización #${number}`,
        prepaid: done.result.prepaid,
        order: {
          id: done.result.orderId,
          name: customerName,
          table: { number: 0 },
          items: done.result.lines.map((l, i) => ({
            id: i,
            quantity: l.quantity,
            price: l.price,
            product: { name: l.name },
          })),
        },
        invoice: done.result.invoice,
      }
    : null;

  return (
    <>
      <Dialog open={open} onOpenChange={(v) => !v && close()}>
        <DialogContent className="sm:max-w-md rounded-3xl">
          {done ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <CheckCircle2 className="size-5 text-emerald-400" /> Evento
                  cobrado
                </DialogTitle>
                <DialogDescription>
                  {done.result.invoice
                    ? `Factura ${done.result.invoice.number} por ${formatMoney(done.result.total)}`
                    : `Venta por ${formatMoney(done.result.total)} (sin factura)`}
                </DialogDescription>
              </DialogHeader>
              <Summary
                total={done.result.total}
                paid={done.result.prepaid}
                balance={done.result.balance}
              />
              {done.received > 0 && (
                <p className="text-center text-lg tabular">
                  Cambio:{" "}
                  <span className="font-semibold">
                    {formatMoney(round2(done.received - done.result.balance))}
                  </span>
                </p>
              )}
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  onClick={print}
                  disabled={printing}
                  className="h-12 rounded-xl"
                >
                  {printing ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Printer />
                  )}{" "}
                  Imprimir
                </Button>
                <Button onClick={close} className="h-12 rounded-xl">
                  Listo
                </Button>
              </div>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>Cobrar evento</DialogTitle>
                <DialogDescription>
                  Una sola factura por el total. Los anticipos se descuentan y
                  se cobra el saldo. Queda como venta, descuenta el inventario y
                  el evento pasa a realizado.
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={submit} className="space-y-4">
                <Summary total={total} paid={paid} balance={balance} />
                {balance > 0 ? (
                  <div className="grid grid-cols-3 gap-2">
                    {METHODS.map((m) => (
                      <button
                        key={m.value}
                        type="button"
                        onClick={() => setMethod(m.value)}
                        className={cn(
                          "h-11 rounded-xl border text-sm font-medium",
                          method === m.value
                            ? "bg-primary/15 border-primary/50 text-primary"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Ya está pagado completo con los anticipos: solo se emite la
                    factura.
                  </p>
                )}
                {cash && (
                  <div className="space-y-1.5">
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">
                        {BUSINESS.currency}
                      </span>
                      <Input
                        inputMode="decimal"
                        aria-label="Recibido"
                        value={received}
                        onChange={(e) =>
                          setReceived(
                            e.target.value.replace(/[^\d.]/g, "").slice(0, 10),
                          )
                        }
                        placeholder={`Recibido (${balance.toFixed(2)})`}
                        className="h-11 rounded-xl pl-8 tabular"
                      />
                    </div>
                    {change > 0 && (
                      <p className="text-sm tabular">
                        Cambio: {formatMoney(change)}
                      </p>
                    )}
                  </div>
                )}
                {balance > 0 && method !== "CASH" && (
                  <Input
                    aria-label="Referencia"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    placeholder={
                      method === "TRANSFER"
                        ? "Número de transferencia (opcional)"
                        : "Voucher (opcional)"
                    }
                    className="h-11 rounded-xl"
                  />
                )}
                {noShift && (
                  <p className="rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2.5 text-sm">
                    No hay turno de caja abierto. La venta queda en el turno:
                    ábrelo en el punto de venta para cobrar el evento.
                  </p>
                )}
                {shifts.enabled && shifts.open.length === 1 && (
                  <p className="text-sm text-muted-foreground">
                    Se cobra en el turno abierto: {shifts.open[0].name}.
                  </p>
                )}
                {shifts.enabled && shifts.open.length > 1 && (
                  <select
                    aria-label="Caja"
                    value={shiftId ?? ""}
                    onChange={(e) =>
                      setShiftId(e.target.value ? Number(e.target.value) : null)
                    }
                    className="w-full h-11 rounded-xl border border-input bg-card px-3"
                  >
                    <option value="">¿En qué caja se cobra?</option>
                    {shifts.open.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                )}
                <div className="grid grid-cols-[minmax(0,1fr)_150px] gap-2">
                  <Input
                    aria-label="Cliente de la factura"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Cliente"
                    className="h-11 rounded-xl"
                  />
                  <Input
                    aria-label="RTN"
                    inputMode="numeric"
                    value={rtn}
                    onChange={(e) =>
                      setRtn(e.target.value.replace(/[^\d-]/g, "").slice(0, 16))
                    }
                    placeholder="RTN (opcional)"
                    className="h-11 rounded-xl tabular"
                  />
                </div>
                <Button
                  type="submit"
                  disabled={saving || noShift || needShift}
                  className="w-full h-12 rounded-xl"
                >
                  {saving && <Loader2 className="animate-spin" />}{" "}
                  {balance > 0
                    ? `Cobrar ${formatMoney(balance)}`
                    : "Emitir factura"}
                </Button>
              </form>
            </>
          )}
        </DialogContent>
      </Dialog>
      {ticket && (
        <TicketPrint
          payment={ticket}
          received={done?.received || undefined}
          change={
            done && done.received > 0
              ? round2(done.received - done.result.balance)
              : undefined
          }
        />
      )}
    </>
  );
}

function Summary({
  total,
  paid,
  balance,
}: {
  total: number;
  paid: number;
  balance: number;
}) {
  return (
    <div className="grid grid-cols-3 gap-2 text-center text-sm tabular rounded-xl bg-muted/40 p-3">
      <div>
        <p className="text-xs text-muted-foreground">Total</p>
        <p className="font-semibold">{formatMoney(total)}</p>
      </div>
      <div>
        <p className="text-xs text-muted-foreground">Anticipos</p>
        <p className="font-semibold">−{formatMoney(paid)}</p>
      </div>
      <div>
        <p className="text-xs text-muted-foreground">Saldo</p>
        <p className="font-semibold">{formatMoney(balance)}</p>
      </div>
    </div>
  );
}
