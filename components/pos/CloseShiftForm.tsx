"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ChevronLeft, Loader2, Lock } from "lucide-react";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePosActions } from "@/components/pos/PosActions";

interface Props {
  /** Esperado (null con cierre ciego: no se muestra antes de contar). */
  expectedCash: number | null;
  openAccounts: number;
  /** Quien tiene la sesión es cajero o encargado (si no, se pide el PIN de uno). */
  canClose: boolean;
  onBack: () => void;
  offline?: boolean;
  /** Sin conexión: el cierre queda en el aparato y el reporte se imprime al volver la conexión. */
  onClosedOffline?: () => void;
}

/** Cierre del turno: se cuenta el efectivo y se escribe el total. Al cerrar abre el reporte para imprimirlo. */
export function CloseShiftForm({ expectedCash, openAccounts, canClose, offline, onBack, onClosedOffline }: Props) {
  const { closeShift, navigate } = usePosActions();
  const [counted, setCounted] = useState("");
  const [note, setNote] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);

  const value = Number(counted || 0);
  const diff = expectedCash !== null && counted !== "" ? Math.round((value - expectedCash) * 100) / 100 : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (counted.trim() === "") return void toast.error("Escribe el efectivo contado");
    setBusy(true);
    const res = await callAction(() => closeShift({ countedCash: value, note, pin: canClose ? undefined : pin }));
    setBusy(false);
    if (!res.success) return void toast.error(res.error);
    if (!res.shiftId) {
      toast.success("Turno cerrado en el aparato. El reporte se puede imprimir cuando vuelva la conexión.");
      onClosedOffline?.();
      return;
    }
    toast.success("Turno cerrado");
    navigate(`/turno/${res.shiftId}?imprimir=1`);
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <button type="button" onClick={onBack} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ChevronLeft className="size-4" /> Cerrar turno
      </button>
      {openAccounts > 0 && (
        <p className="rounded-xl border border-amber-500/40 bg-amber-500/10 text-amber-200 text-sm px-3 py-2">
          Hay {openAccounts} cuenta{openAccounts === 1 ? "" : "s"} abierta{openAccounts === 1 ? "" : "s"}. Si se cobran después, entran en el
          siguiente turno.
        </p>
      )}
      <label className="block space-y-1.5">
        <span className="block text-sm font-medium">Efectivo contado en la caja (total)</span>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">{BUSINESS.currency}</span>
          <Input
            inputMode="decimal"
            value={counted}
            onChange={(e) => setCounted(e.target.value.replace(/[^\d.]/g, "").slice(0, 11))}
            placeholder="0.00"
            autoFocus
            className="h-14 rounded-xl pl-7 text-xl font-semibold tabular"
          />
        </div>
        <span className="block text-xs text-muted-foreground">
          {expectedCash === null
            ? "Cuenta todo el efectivo, incluido el fondo inicial. El sistema te dirá después si cuadra."
            : `Debería haber ${formatMoney(expectedCash)} (con el fondo inicial).`}
          {offline && " Sin conexión: el cierre se sube al volver el internet y el reporte se imprime entonces."}
        </span>
      </label>
      {diff !== null && diff !== 0 && (
        <p className="text-sm font-medium text-amber-300">{diff < 0 ? `Faltan ${formatMoney(-diff)}` : `Sobran ${formatMoney(diff)}`}</p>
      )}
      <label className="block space-y-1.5">
        <span className="block text-sm font-medium">
          Nota {diff !== null && diff !== 0 ? "(obligatoria: qué pasó)" : "(opcional)"}
        </span>
        <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="Ej. Se dio mal un cambio" className="h-12 rounded-xl" />
      </label>
      {!canClose && (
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
      <Button type="submit" className="w-full h-12 rounded-xl text-base" disabled={busy || (!canClose && pin.length !== 4)}>
        {busy ? <Loader2 className="animate-spin" /> : <Lock />} {offline ? "Cerrar turno" : "Cerrar turno e imprimir"}
      </Button>
    </form>
  );
}
