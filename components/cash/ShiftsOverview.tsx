import Link from "next/link";
import { ArrowDownLeft, ArrowUpRight, ChevronRight, Wallet } from "lucide-react";
import prisma from "@/lib/prisma";
import { formatMoney } from "@/lib/config";
import { MOVEMENT_LABEL, movementSign } from "@/lib/cash";
import { cashFilter, cashFilterOptions, cashFilterQuery, movementHistory, shiftHistory, type CashFilter } from "@/lib/cash-history";
import { resolvePeriod, type Period } from "@/lib/period";
import { shiftSummary } from "@/lib/shift-summary";
import { Panel, ReportHeader, StatTile } from "@/components/reports/Blocks";
import { differenceLabel } from "@/components/cash/ShiftReport";
import { HistoryFilters } from "@/components/cash/HistoryFilters";
import { cn } from "@/lib/utils";

const when = (d: Date) => d.toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });

export type CashSearchParams = { p?: string; desde?: string; hasta?: string; vista?: string; caja?: string; persona?: string; tipo?: string };

/**
 * Reportes → Caja con turnos de caja encendidos: los turnos abiertos (en vivo) y el historial del periodo,
 * por turnos o por movimientos, con filtros por caja, persona y tipo.
 */
export async function ShiftsOverview({ searchParams }: { searchParams: CashSearchParams }) {
  const period = resolvePeriod(searchParams);
  const movements = searchParams.vista === "movimientos";
  const filter = cashFilter(searchParams);
  const [open, options] = await Promise.all([
    prisma.cashShift.findMany({ where: { status: "OPEN" }, orderBy: { openedAt: "asc" }, select: { id: true } }),
    cashFilterOptions(),
  ]);
  const live = (await Promise.all(open.map((s) => shiftSummary(s.id)))).filter((s) => s !== null);

  const fq = cashFilterQuery(movements ? filter : { ...filter, type: undefined });
  const download = `/admin/reportes/csv?tipo=${movements ? "movimientos" : "turnos"}&${period.query}${fq ? `&${fq}` : ""}`;
  const viewHref = (v: "turnos" | "movimientos") => {
    const q = new URLSearchParams(period.query);
    if (v === "movimientos") q.set("vista", "movimientos");
    const keep = cashFilterQuery({ ...filter, type: v === "movimientos" ? filter.type : undefined });
    return `/admin/reportes/caja?${q.toString()}${keep ? `&${keep}` : ""}`;
  };

  return (
    <>
      <ReportHeader title="Caja" period={period} csvHref={download} />

      <section className="space-y-3 mb-6">
        <h2 className="font-semibold">Turnos abiertos</h2>
        {live.length === 0 ? (
          <p className="rounded-2xl border border-dashed p-6 text-sm text-muted-foreground text-center">
            No hay turnos abiertos. Se abren desde el punto de venta (botón de la caja).
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {live.map((s) => (
              <Link key={s.id} href={`/admin/reportes/caja/turno/${s.id}`} className="rounded-2xl border bg-card p-5 hover:border-primary/50 transition-colors">
                <div className="flex items-center gap-2">
                  <Wallet className="size-5 text-emerald-400" />
                  <p className="font-semibold flex-1">{s.registerName}</p>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </div>
                <p className="text-sm text-muted-foreground mt-1">
                  Abrió {s.openedByName} · {when(s.openedAt)}
                </p>
                <div className="grid grid-cols-2 gap-2 mt-4 text-sm tabular">
                  <span className="text-muted-foreground">Vendido</span>
                  <span className="text-right font-semibold">{formatMoney(s.sales.total)}</span>
                  <span className="text-muted-foreground">Efectivo esperado</span>
                  <span className="text-right font-semibold">{formatMoney(s.expectedCash)}</span>
                </div>
              </Link>
            ))}
          </div>
        )}
      </section>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <nav className="inline-flex rounded-xl border bg-card p-1 print:hidden">
          {(["turnos", "movimientos"] as const).map((v) => (
            <Link
              key={v}
              href={viewHref(v)}
              scroll={false}
              className={cn(
                "h-9 px-4 rounded-lg text-sm font-medium inline-flex items-center transition-colors",
                (v === "movimientos") === movements ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {v === "turnos" ? "Turnos" : "Movimientos"}
            </Link>
          ))}
        </nav>
        <HistoryFilters registers={options.registers} people={options.people} withType={movements} />
      </div>

      {movements ? <MovementsView period={period} filter={filter} /> : <ShiftsView period={period} filter={filter} />}
    </>
  );
}

async function ShiftsView({ period, filter }: { period: Period; filter: CashFilter }) {
  const h = await shiftHistory(period, filter);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <StatTile hero label="Turnos cerrados" value={h.count.toLocaleString("es-HN")} hint={`${h.balanced} cuadraron`} />
        <StatTile label="Faltantes" value={formatMoney(h.short)} hint={`${h.shortCount} turno${h.shortCount === 1 ? "" : "s"}`} />
        <StatTile label="Sobrantes" value={formatMoney(h.over)} hint={`${h.overCount} turno${h.overCount === 1 ? "" : "s"}`} />
        <StatTile label="Neto" value={formatMoney(h.over - h.short)} hint="Sobrantes − faltantes" />
      </div>

      {h.byCashier.length > 0 && (
        <Panel title="Por cajero" description="Faltantes y sobrantes de los turnos que abrió cada persona.">
          <div className="overflow-x-auto -mx-1">
            <table className="w-full text-sm tabular min-w-[32rem]">
              <thead className="text-xs text-muted-foreground">
                <tr className="border-b">
                  <th className="text-left font-medium py-2 px-1">Cajero</th>
                  <th className="text-right font-medium py-2 px-1">Turnos</th>
                  <th className="text-right font-medium py-2 px-1">Faltantes</th>
                  <th className="text-right font-medium py-2 px-1">Sobrantes</th>
                  <th className="text-right font-medium py-2 px-1">Neto</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {h.byCashier.map((c) => (
                  <tr key={c.name}>
                    <td className="py-2 px-1 font-medium">{c.name}</td>
                    <td className="py-2 px-1 text-right">{c.shifts}</td>
                    <td className="py-2 px-1 text-right">
                      {c.short ? formatMoney(c.short) : "—"}
                      {c.shortCount > 0 && <span className="text-xs text-muted-foreground"> ({c.shortCount})</span>}
                    </td>
                    <td className="py-2 px-1 text-right">
                      {c.over ? formatMoney(c.over) : "—"}
                      {c.overCount > 0 && <span className="text-xs text-muted-foreground"> ({c.overCount})</span>}
                    </td>
                    <td className={cn("py-2 px-1 text-right font-semibold", c.net < 0 ? "text-red-300" : c.net > 0 ? "text-amber-300" : "text-emerald-400")}>
                      {formatMoney(c.net)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <section className="rounded-2xl border bg-card overflow-hidden">
        <div className="p-5">
          <h2 className="font-semibold">Cierres</h2>
        </div>
        {h.shifts.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-muted-foreground">No hay turnos cerrados con estos filtros en el periodo.</p>
        ) : (
          <ul className="divide-y border-t">
            {h.shifts.map((s) => (
              <li key={s.id}>
                <Link href={`/admin/reportes/caja/turno/${s.id}`} className="px-5 py-3 flex items-center gap-3 hover:bg-muted/40">
                  <div className="flex-1 min-w-0">
                    <p className="font-medium truncate">
                      {s.register.name} <span className="text-muted-foreground font-normal">· #{s.id}</span>
                    </p>
                    <p className="text-xs text-muted-foreground truncate">
                      Abrió {s.openedByName} {when(s.openedAt)} · cerró {s.closedByName} {s.closedAt ? when(s.closedAt) : ""}
                    </p>
                    {s.closeNote && <p className="text-xs text-muted-foreground truncate">Nota: {s.closeNote}</p>}
                  </div>
                  <div className="text-right text-sm tabular">
                    <p className="font-semibold">{formatMoney(s.countedCash ?? 0)}</p>
                    <p className={cn("text-xs", s.difference === 0 ? "text-emerald-400" : (s.difference ?? 0) < 0 ? "text-red-300" : "text-amber-300")}>
                      {differenceLabel(s.difference)}
                    </p>
                  </div>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

async function MovementsView({ period, filter }: { period: Period; filter: CashFilter }) {
  const h = await movementHistory(period, filter);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {h.byType.map((t) => (
          <StatTile key={t.type} label={t.label} value={formatMoney(t.amount)} hint={`${t.count} movimiento${t.count === 1 ? "" : "s"}`} />
        ))}
      </div>
      <p className="text-sm text-muted-foreground">
        {h.activeCount} movimiento{h.activeCount === 1 ? "" : "s"} · neto {formatMoney(h.net)} · {h.authorized} con autorización
        {h.voidCount > 0 && ` · ${h.voidCount} anulado${h.voidCount === 1 ? "" : "s"} (no cuentan)`}
      </p>

      <section className="rounded-2xl border bg-card overflow-hidden">
        {h.movements.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground">No hay movimientos con estos filtros en el periodo.</p>
        ) : (
          <ul className="divide-y">
            {h.movements.map((m) => {
              const sign = movementSign(m.type);
              const voided = m.status === "VOID";
              return (
                <li key={m.id}>
                  <Link href={`/admin/reportes/caja/turno/${m.shift.id}`} className={cn("px-5 py-3 flex items-start gap-3 hover:bg-muted/40", voided && "opacity-60")}>
                    <span className={cn("mt-0.5 size-8 rounded-lg grid place-items-center shrink-0", sign > 0 ? "bg-emerald-500/15 text-emerald-400" : "bg-red-500/10 text-red-300")}>
                      {sign > 0 ? <ArrowDownLeft className="size-4" /> : <ArrowUpRight className="size-4" />}
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className={cn("font-medium truncate", voided && "line-through")}>
                        {MOVEMENT_LABEL[m.type] ?? m.type} · {m.reason}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">
                        {when(m.createdAt)} · {m.shift.register.name} · {m.userName}
                        {m.authorizedByName && ` · autorizó ${m.authorizedByName}`}
                      </p>
                      {voided && <p className="text-xs text-red-300 truncate">Anulado{m.voidReason ? `: ${m.voidReason}` : ""}</p>}
                    </div>
                    <span className={cn("tabular font-semibold whitespace-nowrap", sign > 0 ? "text-emerald-400" : "")}>
                      {sign > 0 ? "+" : "−"}
                      {formatMoney(m.amount)}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
