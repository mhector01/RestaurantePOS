"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ArrowDownLeft, ArrowUpRight, ChevronLeft, Loader2, Undo2 } from "lucide-react";
import { MOVEMENT_LABEL, MOVEMENT_TYPES, isManualMovement, movementSign, type CashMovementType } from "@/lib/cash";
import type { CashMovementRow } from "@/lib/cash-server";
import { callAction } from "@/lib/client-action";
import { BUSINESS, formatMoney } from "@/lib/config";
import { EXPENSE_CATEGORIES } from "@/lib/expenses";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { usePosActions } from "@/components/pos/PosActions";

const time = (iso: string) => new Date(iso).toLocaleTimeString("es-HN", { hour: "numeric", minute: "2-digit" });

interface Props {
  movements: CashMovementRow[];
  withdrawalLimit: number;
  /** Quien tiene la sesión puede anotar movimientos (cajero o encargado). */
  canHandle: boolean;
  /** Quien tiene la sesión es encargado: no necesita PIN para autorizar. */
  isManager: boolean;
}

function PinField({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-sm font-medium">{label}</span>
      <Input
        type="password"
        inputMode="numeric"
        maxLength={4}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, "").slice(0, 4))}
        placeholder="••••"
        className="h-12 rounded-xl text-center text-xl tracking-[0.5em] tabular"
      />
    </label>
  );
}

/** Movimientos del turno abierto: anotar retiros, gastos, entradas y propinas entregadas; ver y anular. */
export function CashMovements({ movements, withdrawalLimit, canHandle, isManager }: Props) {
  const { addCashMovement, voidCashMovement, refresh } = usePosActions();
  const [type, setType] = useState<CashMovementType | null>(null);
  const [voiding, setVoiding] = useState<CashMovementRow | null>(null);
  const [form, setForm] = useState({ amount: "", reason: "", category: "OTHER", pin: "" });
  const [busy, setBusy] = useState(false);

  const reset = () => {
    setType(null);
    setVoiding(null);
    setForm({ amount: "", reason: "", category: "OTHER", pin: "" });
  };
  const amount = Number(form.amount || 0);
  const needsPin = !!type && movementSign(type) < 0 && amount > withdrawalLimit && !isManager;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!type) return;
    setBusy(true);
    const res = await callAction(() =>
      addCashMovement({ type, amount, reason: form.reason, category: form.category, pin: needsPin ? form.pin : undefined })
    );
    setBusy(false);
    if (!res.success) return void toast.error(res.error);
    toast.success(`${MOVEMENT_LABEL[type]} anotado`);
    reset();
    refresh();
  };

  const confirmVoid = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!voiding) return;
    setBusy(true);
    const res = await callAction(() => voidCashMovement(voiding.id, form.reason, isManager ? undefined : form.pin));
    setBusy(false);
    if (!res.success) return void toast.error(res.error);
    toast.success("Movimiento anulado");
    reset();
    refresh();
  };

  if (type) {
    const info = MOVEMENT_TYPES.find((t) => t.value === type)!;
    return (
      <form onSubmit={save} className="space-y-4">
        <button type="button" onClick={reset} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="size-4" /> {info.label}
        </button>
        <p className="text-xs text-muted-foreground -mt-2">{info.hint}</p>
        <label className="block space-y-1.5">
          <span className="block text-sm font-medium">Monto</span>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">{BUSINESS.currency}</span>
            <Input
              inputMode="decimal"
              value={form.amount}
              onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value.replace(/[^\d.]/g, "").slice(0, 10) }))}
              placeholder="0.00"
              autoFocus
              className="h-14 rounded-xl pl-7 text-xl font-semibold tabular"
            />
          </div>
        </label>
        <label className="block space-y-1.5">
          <span className="block text-sm font-medium">Motivo</span>
          <Input
            value={form.reason}
            onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
            placeholder={type === "EXPENSE" ? "Ej. Hielo y servilletas" : type === "DEPOSIT" ? "Ej. Cambio del banco" : "Ej. Depósito al banco"}
            maxLength={200}
            className="h-12 rounded-xl"
          />
        </label>
        {type === "EXPENSE" && (
          <label className="block space-y-1.5">
            <span className="block text-sm font-medium">Categoría del gasto</span>
            <select
              value={form.category}
              onChange={(e) => setForm((f) => ({ ...f, category: e.target.value }))}
              className="w-full h-12 rounded-xl border bg-background px-3 text-sm"
            >
              {EXPENSE_CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {needsPin && (
          <PinField
            value={form.pin}
            onChange={(pin) => setForm((f) => ({ ...f, pin }))}
            label={`Pasa de ${formatMoney(withdrawalLimit)}: PIN de un encargado`}
          />
        )}
        <Button type="submit" className="w-full h-12 rounded-xl text-base" disabled={busy || (needsPin && form.pin.length !== 4)}>
          {busy && <Loader2 className="animate-spin" />} Anotar {info.label.toLowerCase()}
        </Button>
      </form>
    );
  }

  if (voiding) {
    return (
      <form onSubmit={confirmVoid} className="space-y-4">
        <button type="button" onClick={reset} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="size-4" /> Anular movimiento
        </button>
        <div className="rounded-xl border p-3 text-sm">
          <p className="font-medium">
            {MOVEMENT_LABEL[voiding.type]} · {formatMoney(voiding.amount)}
          </p>
          <p className="text-muted-foreground">{voiding.reason}</p>
        </div>
        <label className="block space-y-1.5">
          <span className="block text-sm font-medium">Motivo de la anulación</span>
          <Input
            value={form.reason}
            onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
            placeholder="Ej. Se anotó dos veces"
            autoFocus
            maxLength={200}
            className="h-12 rounded-xl"
          />
        </label>
        {!isManager && <PinField value={form.pin} onChange={(pin) => setForm((f) => ({ ...f, pin }))} label="PIN de un encargado" />}
        <Button
          type="submit"
          variant="destructive"
          className="w-full h-12 rounded-xl text-base"
          disabled={busy || (!isManager && form.pin.length !== 4)}
        >
          {busy && <Loader2 className="animate-spin" />} Anular
        </Button>
      </form>
    );
  }

  return (
    <div className="space-y-4">
      {canHandle ? (
        <div className="grid grid-cols-2 gap-2">
          {MOVEMENT_TYPES.map((t) => (
            <Button key={t.value} variant="outline" className="h-12 rounded-xl justify-start" onClick={() => setType(t.value)}>
              {t.sign < 0 ? <ArrowUpRight className="text-amber-400" /> : <ArrowDownLeft className="text-emerald-400" />}
              {t.label}
            </Button>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Solo un cajero o encargado puede anotar movimientos de caja.</p>
      )}

      <div>
        <p className="text-sm font-medium mb-2">Movimientos del turno</p>
        {movements.length === 0 ? (
          <p className="text-sm text-muted-foreground rounded-xl border border-dashed p-4 text-center">Todavía no hay movimientos.</p>
        ) : (
          <ul className="rounded-xl border divide-y max-h-64 overflow-y-auto">
            {movements.map((m) => {
              const out = movementSign(m.type) < 0;
              const voided = m.status === "VOID";
              return (
                <li key={m.id} className={cn("flex items-start gap-3 px-3 py-2.5", voided && "opacity-50")}>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium">
                      {MOVEMENT_LABEL[m.type]} <span className="text-muted-foreground font-normal">· {time(m.createdAt)}</span>
                    </p>
                    <p className="text-xs text-muted-foreground truncate">{m.reason}</p>
                    <p className="text-xs text-muted-foreground">
                      {m.userName}
                      {m.authorizedByName && m.authorizedByName !== m.userName ? ` · autorizó ${m.authorizedByName}` : ""}
                    </p>
                    {voided && <p className="text-xs text-destructive">Anulado: {m.voidReason}</p>}
                  </div>
                  <span className={cn("text-sm font-semibold tabular", voided ? "line-through" : out ? "text-amber-300" : "text-emerald-300")}>
                    {out ? "−" : "+"}
                    {formatMoney(m.amount)}
                  </span>
                  {canHandle && !voided && isManualMovement(m.type) && (
                    <button
                      type="button"
                      onClick={() => setVoiding(m)}
                      aria-label={`Anular ${MOVEMENT_LABEL[m.type]}`}
                      title="Anular"
                      className="size-8 grid place-items-center rounded-lg text-muted-foreground hover:text-destructive hover:bg-muted"
                    >
                      <Undo2 className="size-4" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
