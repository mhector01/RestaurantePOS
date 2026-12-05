import Link from "next/link";
import { ChevronRight, Wallet } from "lucide-react";
import prisma from "@/lib/prisma";
import { formatMoney } from "@/lib/config";
import { shiftSummary } from "@/lib/shift-summary";
import { PageHeader } from "@/components/admin/AdminNav";
import { differenceLabel } from "@/components/cash/ShiftReport";
import { cn } from "@/lib/utils";

const when = (d: Date) => d.toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });

/** Reportes → Caja con turnos de caja encendidos: turnos abiertos (en vivo) y los últimos cerrados. */
export async function ShiftsOverview() {
  const [open, closed] = await Promise.all([
    prisma.cashShift.findMany({ where: { status: "OPEN" }, orderBy: { openedAt: "asc" }, select: { id: true } }),
    prisma.cashShift.findMany({
      where: { status: "CLOSED" },
      orderBy: { closedAt: "desc" },
      take: 30,
      include: { register: { select: { name: true } } },
    }),
  ]);
  const live = (await Promise.all(open.map((s) => shiftSummary(s.id)))).filter((s) => s !== null);

  return (
    <>
      <PageHeader title="Caja" description="Turnos de caja: lo que va del turno abierto y los cierres anteriores." />

      <section className="space-y-3">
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

      <section className="mt-6 rounded-2xl border bg-card overflow-hidden">
        <div className="p-5">
          <h2 className="font-semibold">Últimos cierres</h2>
        </div>
        {closed.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-muted-foreground">Todavía no se ha cerrado ningún turno.</p>
        ) : (
          <ul className="divide-y border-t">
            {closed.map((s) => (
              <li key={s.id}>
                <Link href={`/admin/reportes/caja/turno/${s.id}`} className="px-5 py-3 flex items-center gap-3 hover:bg-muted/40">
                  <div className="flex-1 min-w-0">
                    <p className="font-medium truncate">
                      {s.register.name} <span className="text-muted-foreground font-normal">· #{s.id}</span>
                    </p>
                    <p className="text-xs text-muted-foreground truncate">
                      {s.closedAt ? when(s.closedAt) : ""} · cerró {s.closedByName}
                    </p>
                  </div>
                  <div className="text-right text-sm tabular">
                    <p className="font-semibold">{formatMoney(s.countedCash ?? 0)}</p>
                    <p className={cn("text-xs", s.difference === 0 ? "text-emerald-400" : "text-amber-300")}>{differenceLabel(s.difference)}</p>
                  </div>
                  <ChevronRight className="size-4 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
