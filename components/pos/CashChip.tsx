"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Loader2, Lock, Wallet } from "lucide-react";
import type { CashState } from "@/lib/cash-server";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { CashMovements } from "@/components/pos/CashMovements";
import { CloseShiftForm } from "@/components/pos/CloseShiftForm";
import { usePosActions } from "@/components/pos/PosActions";

const time = (iso: string) => new Date(iso).toLocaleTimeString("es-HN", { hour: "numeric", minute: "2-digit" });

/**
 * Caja de este aparato en el punto de venta (solo con turnos de caja encendidos).
 * Muestra si hay turno abierto; si no, permite elegir la caja y abrir el turno con su fondo.
 */
export function CashChip({ state, canOpen, isManager = false }: { state: CashState; canOpen: boolean; isManager?: boolean }) {
  const { chooseRegister, openShift, refresh } = usePosActions();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cash, setCash] = useState("");
  const [pin, setPin] = useState("");
  const [changing, setChanging] = useState(false);
  const [closing, setClosing] = useState(false);

  if (!state.enabled) return null;
  const { register, shift, registers } = state;
  const choosing = !register || changing;

  const pick = async (id: number) => {
    setBusy(true);
    const res = await callAction(() => chooseRegister(id));
    setBusy(false);
    if (!res.success) return void toast.error(res.error);
    setChanging(false);
    refresh();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (cash.trim() === "") return void toast.error("Escribe el fondo inicial (puede ser 0)");
    setBusy(true);
    const res = await callAction(() => openShift({ openingCash: Number(cash), pin: canOpen ? undefined : pin }));
    setBusy(false);
    if (!res.success) return void toast.error(res.error);
    toast.success("Turno abierto");
    setOpen(false);
    setCash("");
    setPin("");
    refresh();
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          "h-11 px-3 rounded-full border text-sm font-medium inline-flex items-center gap-2 transition-colors",
          shift
            ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/15"
            : "border-amber-500/40 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
        )}
        title={shift ? `Turno abierto por ${shift.openedByName}` : "Abrir turno de caja"}
      >
        <Wallet className="size-4" />
        <span className="max-w-[10rem] truncate">
          {shift ? (registers.length > 1 ? register?.name : "Caja abierta") : register ? "Abrir caja" : "Elegir caja"}
        </span>
      </button>

      <Dialog
        open={open}
        onOpenChange={(v) => {
          setOpen(v);
          if (!v) {
            setChanging(false);
            setClosing(false);
          }
        }}
      >
        <DialogContent className="sm:max-w-sm rounded-3xl">
          <DialogHeader>
            <DialogTitle>{choosing ? "¿En qué caja estás?" : register!.name}</DialogTitle>
            <DialogDescription>
              {choosing
                ? "Este aparato cobrará en la caja que elijas. Se recuerda para la próxima vez."
                : shift
                  ? `Turno abierto por ${shift.openedByName} · ${time(shift.openedAt)}`
                  : "Para cobrar, primero abre el turno contando el efectivo con que empieza la caja."}
            </DialogDescription>
          </DialogHeader>

          {choosing ? (
            <div className="grid gap-2">
              {registers.map((r) => (
                <Button
                  key={r.id}
                  variant={r.id === register?.id ? "default" : "outline"}
                  className="h-12 rounded-xl justify-start"
                  disabled={busy}
                  onClick={() => pick(r.id)}
                >
                  <Wallet /> {r.name}
                </Button>
              ))}
            </div>
          ) : shift && closing ? (
            <CloseShiftForm
              expectedCash={state.expectedCash}
              openAccounts={state.openAccounts}
              canClose={canOpen}
              offline={state.offline}
              onBack={() => setClosing(false)}
              onClosedOffline={() => {
                setClosing(false);
                setOpen(false);
              }}
            />
          ) : shift ? (
            <div className="space-y-4">
              <div className="rounded-xl border p-4 flex items-center justify-between">
                <span className="text-sm text-muted-foreground">Fondo inicial</span>
                <span className="font-semibold tabular">{formatMoney(shift.openingCash)}</span>
              </div>
              <CashMovements movements={state.movements} withdrawalLimit={state.withdrawalLimit} canHandle={canOpen} isManager={isManager} />
              <div className="grid gap-2">
                <Button variant="secondary" className="w-full h-11 rounded-xl" onClick={() => setClosing(true)}>
                  <Lock /> Cerrar turno
                </Button>
                {registers.length > 1 && (
                  <Button variant="outline" className="w-full h-11 rounded-xl" onClick={() => setChanging(true)}>
                    Cambiar de caja
                  </Button>
                )}
              </div>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              <label className="block space-y-1.5">
                <span className="block text-sm font-medium">Fondo inicial (efectivo en la caja)</span>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">{BUSINESS.currency}</span>
                  <Input
                    inputMode="decimal"
                    value={cash}
                    onChange={(e) => setCash(e.target.value.replace(/[^\d.]/g, "").slice(0, 10))}
                    placeholder="0.00"
                    autoFocus
                    className="h-14 rounded-xl pl-7 text-xl font-semibold tabular"
                  />
                </div>
              </label>
              {!canOpen && (
                <label className="block space-y-1.5">
                  <span className="block text-sm font-medium">PIN de un cajero o encargado</span>
                  <Input
                    type="password"
                    inputMode="numeric"
                    maxLength={4}
                    value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                    placeholder="••••"
                    className="h-12 rounded-xl text-center text-xl tracking-[0.5em] tabular"
                  />
                </label>
              )}
              <Button type="submit" className="w-full h-12 rounded-xl text-base" disabled={busy || (!canOpen && pin.length !== 4)}>
                {busy && <Loader2 className="animate-spin" />} Abrir turno
              </Button>
              {registers.length > 1 && (
                <button type="button" className="w-full text-sm text-muted-foreground hover:text-foreground" onClick={() => setChanging(true)}>
                  Cambiar de caja
                </button>
              )}
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
