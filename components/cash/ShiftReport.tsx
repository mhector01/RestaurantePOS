import { ArrowDownLeft, ArrowUpRight, Banknote, CalendarDays, CreditCard, HandCoins, Landmark, Receipt, Scale, Wallet } from "lucide-react";
import { formatMoney } from "@/lib/config";
import { MOVEMENT_LABEL, movementSign } from "@/lib/cash";
import type { ShiftSummary } from "@/lib/shift-summary";
import { EVENT_PAYMENT_METHOD_LABEL } from "@/lib/events";
import { cn } from "@/lib/utils";

const when = (d: Date) => d.toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });
const time = (d: Date) => d.toLocaleTimeString("es-HN", { hour: "numeric", minute: "2-digit" });

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-2", bold && "font-bold")}>
      <span className="truncate">{label}</span>
      <span className="shrink-0">{value}</span>
    </div>
  );
}

/** Qué significa la diferencia, en palabras. */
export function differenceLabel(diff: number | null) {
  if (diff === null) return "—";
  if (diff === 0) return "Cuadra";
  return diff < 0 ? `Faltante ${formatMoney(-diff)}` : `Sobrante ${formatMoney(diff)}`;
}

/**
 * Reporte de un turno de caja: en pantalla y como ticket de 80 mm (.print-area).
 * Con el turno abierto muestra el esperado hasta ahora (solo se usa en el panel).
 */
export function ShiftReport({ s, business }: { s: ShiftSummary; business: string }) {
  const active = s.movements.filter((m) => m.status === "ACTIVE");
  const closed = s.status === "CLOSED";
  const diff = s.difference;
  const eventItems = s.eventDeposits.items.filter((d) => d.status === "ACTIVE");

  return (
    <>
      {/* ---------- Ticket impreso ---------- */}
      <div className="print-area hidden print:block font-mono text-[11px] text-black bg-white">
        <p className="text-center font-bold text-sm">{business}</p>
        <p className="text-center font-bold">{closed ? "CIERRE DE TURNO" : "TURNO (SIN CERRAR)"}</p>
        <p className="text-center">{s.registerName} · Turno #{s.id}</p>
        <p>--------------------------------</p>
        <Row label="Abrió" value={s.openedByName} />
        <Row label="" value={when(s.openedAt)} />
        {closed && (
          <>
            <Row label="Cerró" value={s.closedByName ?? ""} />
            <Row label="" value={s.closedAt ? when(s.closedAt) : ""} />
          </>
        )}
        <p>--------------------------------</p>
        <p className="font-bold">Ventas ({s.counts.total} cobros)</p>
        <Row label="Efectivo" value={formatMoney(s.sales.cash)} />
        <Row label="Tarjeta" value={formatMoney(s.sales.card)} />
        <Row label="Transferencia" value={formatMoney(s.sales.transfer)} />
        {s.sales.prepaid > 0 && <Row label="Pagado con anticipos" value={formatMoney(s.sales.prepaid)} />}
        <Row label="TOTAL VENTAS" value={formatMoney(s.sales.total)} bold />
        {s.counts.MIXED > 0 && <p>({s.counts.MIXED} pago(s) mixto(s) repartidos arriba)</p>}
        {s.discounts > 0 && <Row label="Descuentos" value={formatMoney(s.discounts)} />}
        {s.tips.total > 0 && (
          <>
            <p>--------------------------------</p>
            <p className="font-bold">Propinas (no son venta)</p>
            <Row label="En efectivo" value={formatMoney(s.tips.cash)} />
            <Row label="Tarjeta / transf." value={formatMoney(s.tips.other)} />
          </>
        )}
        {active.length > 0 && (
          <>
            <p>--------------------------------</p>
            <p className="font-bold">Movimientos de caja</p>
            {active.map((m) => (
              <Row
                key={m.id}
                label={`${MOVEMENT_LABEL[m.type]}: ${m.reason}`}
                value={`${movementSign(m.type) < 0 ? "-" : "+"}${formatMoney(m.amount)}`}
              />
            ))}
          </>
        )}
        {eventItems.length > 0 && (
          <>
            <p>--------------------------------</p>
            <p className="font-bold">Anticipos de eventos (no son venta)</p>
            {eventItems.map((d, i) => (
              <Row key={i} label={`#${d.eventNumber} ${d.customer} (${EVENT_PAYMENT_METHOD_LABEL[d.method] ?? d.method})`} value={formatMoney(d.amount)} />
            ))}
          </>
        )}
        <p>--------------------------------</p>
        <p className="font-bold">Efectivo</p>
        <Row label="Fondo inicial" value={formatMoney(s.openingCash)} />
        <Row label="+ Ventas en efectivo" value={formatMoney(s.sales.cash)} />
        {s.tips.cash > 0 && <Row label="+ Propinas en efectivo" value={formatMoney(s.tips.cash)} />}
        {s.moved.DEPOSIT > 0 && <Row label="+ Entradas" value={formatMoney(s.moved.DEPOSIT)} />}
        {s.moved.EVENT_DEPOSIT > 0 && <Row label="+ Anticipos de eventos" value={formatMoney(s.moved.EVENT_DEPOSIT)} />}
        {s.moved.EVENT_REFUND > 0 && <Row label="- Devol. de anticipos" value={formatMoney(s.moved.EVENT_REFUND)} />}
        {s.moved.WITHDRAWAL > 0 && <Row label="- Retiros" value={formatMoney(s.moved.WITHDRAWAL)} />}
        {s.moved.EXPENSE > 0 && <Row label="- Gastos" value={formatMoney(s.moved.EXPENSE)} />}
        {s.moved.TIP_PAYOUT > 0 && <Row label="- Propinas entregadas" value={formatMoney(s.moved.TIP_PAYOUT)} />}
        <Row label="ESPERADO" value={formatMoney(s.expectedCash)} bold />
        {closed && (
          <>
            <Row label="CONTADO" value={formatMoney(s.countedCash ?? 0)} bold />
            <Row label="DIFERENCIA" value={differenceLabel(diff)} bold />
            {s.closeNote && <p>Nota: {s.closeNote}</p>}
          </>
        )}
        <p>--------------------------------</p>
        {s.latePayments.count > 0 && (
          <>
            <p className="font-bold">Cobros sincronizados tras el cierre ({s.latePayments.count})</p>
            <Row label="Ventas" value={formatMoney(s.latePayments.sales)} />
            <Row label="Efectivo con propinas" value={formatMoney(s.latePayments.cash)} />
            <p>No incluidos en el arqueo original.</p>
            <p>--------------------------------</p>
          </>
        )}
        <p className="mt-6">Firma: ____________________________</p>
      </div>

      {/* ---------- Pantalla ---------- */}
      <div className="print:hidden space-y-4">
        {closed && (
          <div
            className={cn(
              "rounded-2xl border p-5 flex flex-wrap items-center gap-4",
              diff === 0 ? "border-emerald-500/40 bg-emerald-500/10" : "border-amber-500/40 bg-amber-500/10"
            )}
          >
            <Scale className={cn("size-8", diff === 0 ? "text-emerald-400" : "text-amber-400")} />
            <div className="flex-1 min-w-[12rem]">
              <p className="text-sm text-muted-foreground">Resultado del cierre</p>
              <p className={cn("text-2xl font-semibold", diff === 0 ? "text-emerald-300" : "text-amber-200")}>{differenceLabel(diff)}</p>
              {s.closeNote && <p className="text-sm text-muted-foreground mt-1">Nota: {s.closeNote}</p>}
            </div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm tabular">
              <span className="text-muted-foreground">Esperado</span>
              <span className="text-right font-semibold">{formatMoney(s.expectedCash)}</span>
              <span className="text-muted-foreground">Contado</span>
              <span className="text-right font-semibold">{formatMoney(s.countedCash ?? 0)}</span>
            </div>
          </div>
        )}

        {s.latePayments.count > 0 && (
          <section className="rounded-2xl border border-amber-500/40 bg-amber-500/10 p-5 text-sm">
            <h2 className="font-semibold">Cobros sincronizados después del cierre ({s.latePayments.count})</h2>
            <p>Ventas: {formatMoney(s.latePayments.sales)} · Efectivo con propinas: {formatMoney(s.latePayments.cash)}</p>
            <p className="text-muted-foreground">Pertenecen a este turno y no modifican el arqueo original.</p>
          </section>
        )}

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <Stat
            label="Total vendido"
            value={formatMoney(s.sales.total)}
            sub={`${s.counts.total} cobros${s.sales.prepaid > 0 ? ` · ${formatMoney(s.sales.prepaid)} con anticipos` : ""}`}
            Icon={Receipt}
          />
          <Stat label="Efectivo" value={formatMoney(s.sales.cash)} Icon={Banknote} />
          <Stat label="Tarjeta" value={formatMoney(s.sales.card)} Icon={CreditCard} />
          <Stat label="Transferencia" value={formatMoney(s.sales.transfer)} Icon={Landmark} />
        </div>

        <section className="rounded-2xl border bg-card p-5">
          <div className="flex items-center gap-2 mb-3">
            <Wallet className="size-5 text-primary" />
            <h2 className="font-semibold">Efectivo de la caja</h2>
          </div>
          <dl className="text-sm space-y-1.5 tabular max-w-md">
            <Line label="Fondo inicial" value={s.openingCash} />
            <Line label="Ventas en efectivo" value={s.sales.cash} sign="+" />
            {s.tips.cash > 0 && <Line label="Propinas en efectivo" value={s.tips.cash} sign="+" />}
            {s.moved.DEPOSIT > 0 && <Line label="Entradas" value={s.moved.DEPOSIT} sign="+" />}
            {s.moved.EVENT_DEPOSIT > 0 && <Line label="Anticipos de eventos" value={s.moved.EVENT_DEPOSIT} sign="+" />}
            {s.moved.EVENT_REFUND > 0 && <Line label="Devoluciones de anticipos" value={s.moved.EVENT_REFUND} sign="−" />}
            {s.moved.WITHDRAWAL > 0 && <Line label="Retiros" value={s.moved.WITHDRAWAL} sign="−" />}
            {s.moved.EXPENSE > 0 && <Line label="Gastos" value={s.moved.EXPENSE} sign="−" />}
            {s.moved.TIP_PAYOUT > 0 && <Line label="Propinas entregadas" value={s.moved.TIP_PAYOUT} sign="−" />}
            <div className="flex justify-between border-t pt-2 mt-2 font-semibold text-base">
              <dt>{closed ? "Efectivo esperado" : "Esperado hasta ahora"}</dt>
              <dd>{formatMoney(s.expectedCash)}</dd>
            </div>
          </dl>
          {(s.discounts > 0 || s.tips.total > 0) && (
            <p className="text-xs text-muted-foreground mt-3">
              {s.discounts > 0 && `Descuentos dados: ${formatMoney(s.discounts)}. `}
              {s.tips.other > 0 && `Propinas con tarjeta o transferencia: ${formatMoney(s.tips.other)} (no están en el cajón).`}
            </p>
          )}
        </section>

        <section className="rounded-2xl border bg-card overflow-hidden">
          <div className="p-5 flex items-center gap-2">
            <HandCoins className="size-5 text-primary" />
            <h2 className="font-semibold">Movimientos de caja</h2>
          </div>
          {s.movements.length === 0 ? (
            <p className="px-5 pb-5 text-sm text-muted-foreground">No hubo retiros, gastos ni entradas.</p>
          ) : (
            <ul className="divide-y border-t">
              {s.movements.map((m) => {
                const out = movementSign(m.type) < 0;
                const voided = m.status === "VOID";
                return (
                  <li key={m.id} className={cn("px-5 py-3 flex items-start gap-3", voided && "opacity-50")}>
                    {out ? <ArrowUpRight className="size-4 mt-0.5 text-amber-400" /> : <ArrowDownLeft className="size-4 mt-0.5 text-emerald-400" />}
                    <div className="flex-1 min-w-0 text-sm">
                      <p className="font-medium">
                        {MOVEMENT_LABEL[m.type]} <span className="text-muted-foreground font-normal">· {time(m.createdAt)}</span>
                      </p>
                      <p className="text-muted-foreground">{m.reason}</p>
                      <p className="text-xs text-muted-foreground">
                        {m.userName}
                        {m.authorizedByName && m.authorizedByName !== m.userName ? ` · autorizó ${m.authorizedByName}` : ""}
                      </p>
                      {voided && <p className="text-xs text-destructive">Anulado: {m.voidReason}</p>}
                    </div>
                    <span className={cn("text-sm font-semibold tabular", voided && "line-through")}>
                      {out ? "−" : "+"}
                      {formatMoney(m.amount)}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {s.eventDeposits.items.length > 0 && (
          <section className="rounded-2xl border bg-card overflow-hidden">
            <div className="p-5 flex items-center gap-2">
              <CalendarDays className="size-5 text-primary" />
              <div>
                <h2 className="font-semibold">Anticipos de eventos</h2>
                <p className="text-sm text-muted-foreground">
                  Dinero recibido a cuenta de eventos y encargos. No es venta: se factura al cobrar el evento. Solo el efectivo
                  entra en el esperado.
                </p>
              </div>
            </div>
            <ul className="divide-y border-t">
              {s.eventDeposits.items.map((d, i) => (
                <li key={i} className={cn("px-5 py-3 flex justify-between gap-3 text-sm", d.status === "VOID" && "opacity-50")}>
                  <span className="min-w-0">
                    <span className="font-medium">{d.customer}</span>
                    <span className="text-muted-foreground">
                      {" "}
                      · cotización #{d.eventNumber}
                      {d.number ? ` · comprobante #${d.number}` : ""} · {EVENT_PAYMENT_METHOD_LABEL[d.method] ?? d.method}
                      {d.status === "VOID" ? " · anulado" : ""}
                    </span>
                  </span>
                  <span className={cn("font-semibold tabular", d.status === "VOID" && "line-through")}>{formatMoney(d.amount)}</span>
                </li>
              ))}
            </ul>
            <p className="px-5 py-3 border-t text-sm flex flex-wrap gap-x-4 tabular">
              <span>Efectivo: {formatMoney(s.eventDeposits.cash)}</span>
              {s.eventDeposits.other > 0 && <span className="text-muted-foreground">Transferencia y tarjeta: {formatMoney(s.eventDeposits.other)} (no están en el cajón)</span>}
            </p>
          </section>
        )}

        {s.byWaiter.length > 0 && (
          <section className="rounded-2xl border bg-card overflow-hidden">
            <div className="p-5">
              <h2 className="font-semibold">Ventas por mesero</h2>
            </div>
            <ul className="divide-y border-t">
              {s.byWaiter.map((w) => (
                <li key={w.name} className="px-5 py-3 flex justify-between text-sm">
                  <span>
                    {w.name} <span className="text-muted-foreground">({w.count} cuenta{w.count === 1 ? "" : "s"})</span>
                  </span>
                  <span className="font-semibold tabular">{formatMoney(w.total)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}

function Line({ label, value, sign }: { label: string; value: number; sign?: "+" | "−" }) {
  return (
    <div className="flex justify-between">
      <dt className="text-muted-foreground">
        {sign ? `${sign} ` : ""}
        {label}
      </dt>
      <dd>{formatMoney(value)}</dd>
    </div>
  );
}

function Stat({ label, value, sub, Icon }: { label: string; value: string; sub?: string; Icon: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="rounded-2xl p-4 border bg-card">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{label}</p>
        <Icon className="size-4 text-muted-foreground" />
      </div>
      <p className="text-xl sm:text-2xl font-semibold tabular mt-2 truncate">{value}</p>
      {sub && <p className="text-xs text-muted-foreground mt-1">{sub}</p>}
    </div>
  );
}
