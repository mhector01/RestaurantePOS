import Link from "next/link";
import { CalendarDays, ChevronRight, Plus, Search } from "lucide-react";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/prisma";
import { getRestaurant } from "@/lib/tenant";
import { formatMoney } from "@/lib/config";
import { EVENT_STATUS_LABEL, eventBalance } from "@/lib/events";
import { PageHeader } from "@/components/admin/AdminNav";
import { StatTile } from "@/components/reports/Blocks";
import { Button } from "@/components/ui/button";
import { EventsOff } from "@/components/events/EventsOff";
import { STATUS_STYLE } from "@/components/events/status";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

type SP = { vista?: string; tipo?: string; q?: string };

const VIEWS = [
  { key: "proximos", label: "Próximos" },
  { key: "pasados", label: "Pasados" },
  { key: "cancelados", label: "Cancelados" },
] as const;

const whenDay = (d: Date) => d.toLocaleDateString("es-HN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
const whenTime = (d: Date) => d.toLocaleTimeString("es-HN", { hour: "numeric", minute: "2-digit" });

export default async function EventosPage({ searchParams }: { searchParams: Promise<SP> }) {
  const restaurant = await getRestaurant();
  if (!restaurant?.eventsEnabled) return <EventsOff />;
  const sp = await searchParams;
  const view = VIEWS.some((v) => v.key === sp.vista) ? sp.vista! : "proximos";
  const type = sp.tipo && sp.tipo.length <= 40 ? sp.tipo : "";
  const q = (sp.q ?? "").trim().slice(0, 60);
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const and: Prisma.EventWhereInput[] = [];
  if (type) and.push({ type });
  if (q) and.push({ OR: [{ customerName: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }, { customerPhone: { contains: q } }] });
  if (view === "proximos") and.push({ status: { in: ["QUOTE", "CONFIRMED"] }, date: { gte: today } });
  else if (view === "pasados") and.push({ status: { not: "CANCELLED" } }, { OR: [{ date: { lt: today } }, { status: "DONE" }] });
  else and.push({ status: "CANCELLED" });
  const where: Prisma.EventWhereInput = { AND: and };
  const [events, upcoming, typesInUse] = await Promise.all([
    prisma.event.findMany({ where, orderBy: [{ date: view === "proximos" ? "asc" : "desc" }, { id: "desc" }], take: 300 }),
    prisma.event.findMany({ where: { status: { in: ["QUOTE", "CONFIRMED"] }, date: { gte: today } }, select: { status: true, total: true, paid: true } }),
    prisma.event.findMany({ distinct: ["type"], select: { type: true } }),
  ]);
  const types = [...new Set([...restaurant.eventTypes, ...typesInUse.map((t) => t.type)])];

  const confirmed = upcoming.filter((e) => e.status === "CONFIRMED");
  const quotes = upcoming.filter((e) => e.status === "QUOTE");
  const pending = confirmed.reduce((s, e) => s + eventBalance(e), 0);
  const deposits = upcoming.reduce((s, e) => s + e.paid, 0);

  const href = (patch: Partial<SP>) => {
    const p = new URLSearchParams();
    const next = { vista: view, tipo: type, q, ...patch };
    if (next.vista && next.vista !== "proximos") p.set("vista", next.vista);
    if (next.tipo) p.set("tipo", next.tipo);
    if (next.q) p.set("q", next.q);
    const s = p.toString();
    return `/admin/eventos${s ? `?${s}` : ""}`;
  };

  // Agrupados por día para leerlos como agenda
  const groups: { day: string; items: typeof events }[] = [];
  for (const e of events) {
    const d = whenDay(e.date);
    if (groups.at(-1)?.day !== d) groups.push({ day: d, items: [] });
    groups.at(-1)!.items.push(e);
  }

  return (
    <>
      <PageHeader title="Eventos y encargos" description="Cotizaciones, anticipos y lo que falta por cobrar.">
        <Button asChild className="h-11 rounded-xl">
          <Link href="/admin/eventos/nuevo">
            <Plus /> Nueva cotización
          </Link>
        </Button>
      </PageHeader>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <StatTile hero label="Próximos confirmados" value={confirmed.length.toLocaleString("es-HN")} hint="Desde hoy" />
        <StatTile label="Cotizaciones sin confirmar" value={quotes.length.toLocaleString("es-HN")} hint={formatMoney(quotes.reduce((s, e) => s + e.total, 0))} />
        <StatTile label="Anticipos recibidos" value={formatMoney(deposits)} hint="De los próximos" />
        <StatTile label="Por cobrar" value={formatMoney(pending)} hint="Saldo de los confirmados" />
      </div>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <nav className="inline-flex rounded-xl border bg-card p-1">
          {VIEWS.map((v) => (
            <Link
              key={v.key}
              href={href({ vista: v.key })}
              scroll={false}
              className={cn(
                "h-9 px-4 rounded-lg text-sm font-medium inline-flex items-center transition-colors",
                v.key === view ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"
              )}
            >
              {v.label}
            </Link>
          ))}
        </nav>
        <form action="/admin/eventos" className="flex flex-wrap gap-2 flex-1 min-w-[16rem]">
          {view !== "proximos" && <input type="hidden" name="vista" value={view} />}
          <select name="tipo" defaultValue={type} aria-label="Tipo" className="h-11 rounded-xl border border-input bg-card px-3 text-sm">
            <option value="">Todos los tipos</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
          <div className="relative flex-1 min-w-[10rem]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
            <input
              name="q"
              defaultValue={q}
              placeholder="Cliente, teléfono o evento"
              aria-label="Buscar"
              className="w-full h-11 rounded-xl border border-input bg-card pl-9 pr-3 text-sm outline-none focus:border-primary"
            />
          </div>
          <Button type="submit" variant="outline" className="h-11 rounded-xl">
            Filtrar
          </Button>
        </form>
      </div>

      {events.length === 0 ? (
        <div className="rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
          <CalendarDays className="size-8 mx-auto mb-2" />
          {view === "proximos" ? "No hay eventos próximos." : view === "pasados" ? "No hay eventos pasados." : "No hay eventos cancelados."}
          {(type || q) && " Prueba quitando los filtros."}
        </div>
      ) : (
        <div className="space-y-4">
          {groups.map((g) => (
            <section key={g.day} className="rounded-2xl border bg-card overflow-hidden">
              <h2 className="px-4 sm:px-5 py-2.5 text-sm font-semibold capitalize bg-muted/40 border-b">{g.day}</h2>
              <ul className="divide-y">
                {g.items.map((e) => {
                  // Cobrado: la venta saldó el total (los anticipos más el saldo)
                  const balance = e.paymentId ? 0 : eventBalance(e);
                  return (
                    <li key={e.id}>
                      <Link href={`/admin/eventos/${e.id}`} className="px-4 sm:px-5 py-3 flex items-center gap-3 hover:bg-muted/40">
                        <span className="w-16 shrink-0 text-sm tabular text-muted-foreground">{whenTime(e.date)}</span>
                        <div className="flex-1 min-w-0">
                          <p className="font-medium truncate">
                            {e.customerName}
                            <span className="text-muted-foreground font-normal"> · {e.title || e.type}</span>
                          </p>
                          <p className="text-xs text-muted-foreground truncate">
                            #{e.number} · {e.type}
                            {e.guests ? ` · ${e.guests} personas` : ""}
                            {e.place ? ` · ${e.place}` : ""}
                            {e.customerPhone ? ` · ${e.customerPhone}` : ""}
                          </p>
                        </div>
                        <div className="text-right text-sm tabular">
                          <p className="font-semibold">{formatMoney(e.total)}</p>
                          <p className={cn("text-xs", balance === 0 ? "text-emerald-400" : "text-muted-foreground")}>
                            {e.paymentId ? "Cobrado" : balance === 0 ? "Pagado" : e.paid > 0 ? `Saldo ${formatMoney(balance)}` : "Sin anticipo"}
                          </p>
                        </div>
                        <span className={cn("hidden sm:inline-flex h-6 px-2 rounded-full text-xs font-medium items-center", STATUS_STYLE[e.status])}>
                          {EVENT_STATUS_LABEL[e.status] ?? e.status}
                        </span>
                        <ChevronRight className="size-4 text-muted-foreground shrink-0" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
