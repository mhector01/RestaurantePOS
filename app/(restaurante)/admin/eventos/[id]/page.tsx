import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Phone } from "lucide-react";
import prisma from "@/lib/prisma";
import { getBusiness, getRestaurant } from "@/lib/tenant";
import { PAYMENT_LABEL, formatMoney } from "@/lib/config";
import { isoDay } from "@/lib/period";
import { EVENT_PAYMENT_METHOD_LABEL, EVENT_STATUS_LABEL, hhmm, lineTotal } from "@/lib/events";
import { menuProducts } from "@/lib/events-server";
import { EventEditor } from "@/components/events/EventEditor";
import { EventPanel } from "@/components/events/EventPanel";
import { EventsOff } from "@/components/events/EventsOff";
import { STATUS_STYLE } from "@/components/events/status";
import { QuoteActions } from "@/components/events/QuoteActions";
import { cn } from "@/lib/utils";

export const dynamic = "force-dynamic";

const when = (d: Date) =>
  d.toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });

export default async function EventoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const restaurant = await getRestaurant();
  if (!restaurant?.eventsEnabled) return <EventsOff />;
  const id = Number((await params).id);
  if (!Number.isInteger(id) || id <= 0) notFound();
  const event = await prisma.event.findUnique({
    where: { id },
    include: {
      items: { orderBy: { position: "asc" } },
      payments: {
        orderBy: { receivedAt: "asc" },
        include: { movements: { where: { type: "EVENT_DEPOSIT", status: "ACTIVE" }, select: { shift: { select: { status: true } } } } },
      },
      // Cobro del evento: la venta y su factura (la vigente; si se reemitió, la nueva)
      payment: {
        select: {
          amount: true,
          prepaid: true,
          method: true,
          createdAt: true,
          invoices: { orderBy: { id: "desc" }, take: 1, select: { id: true, number: true, status: true } },
        },
      },
    },
  });
  if (!event) notFound();
  const editable = event.status === "QUOTE" || event.status === "CONFIRMED";
  const [products, business, openShifts] = await Promise.all([
    editable ? menuProducts() : Promise.resolve([]),
    getBusiness(),
    restaurant.shiftsEnabled
      ? prisma.cashShift.findMany({ where: { status: "OPEN" }, orderBy: { openedAt: "asc" }, select: { id: true, openedByName: true, register: { select: { name: true } } } })
      : Promise.resolve([]),
  ]);
  const longWhen = (d: Date) => d.toLocaleString("es-HN", { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit" });
  const eventLabel = event.title ? `${event.type} · ${event.title}` : event.type;
  // Lo pagado hasta cada anticipo (para el comprobante)
  const payments = event.payments.map((p, i) => {
    const upTo = event.payments.slice(0, i + 1).filter((x) => x.status === "ACTIVE");
    const paidToDate = Math.round(upTo.reduce((a, x) => a + x.amount, 0) * 100) / 100;
    return {
      id: p.id,
      amount: p.amount,
      method: p.method,
      reference: p.reference,
      receivedBy: p.receivedBy,
      receivedAt: when(p.receivedAt),
      status: p.status,
      voidReason: p.voidReason,
      refundFromOpenShift: p.movements.some((m) => m.shift.status !== "OPEN"),
      receipt: {
        business,
        number: p.number,
        received: longWhen(p.receivedAt),
        eventNumber: event.number,
        eventLabel,
        eventWhen: longWhen(event.date),
        customerName: event.customerName,
        customerPhone: event.customerPhone,
        amount: p.amount,
        method: EVENT_PAYMENT_METHOD_LABEL[p.method] ?? p.method,
        reference: p.reference,
        receivedBy: p.receivedBy,
        total: event.total,
        paidToDate,
        balance: Math.max(0, Math.round((event.total - paidToDate) * 100) / 100),
        voided: p.status === "VOID" ? (p.voidReason ?? "") : null,
      },
    };
  });

  return (
    <>
      <Link
        href="/admin/eventos"
        className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-3"
      >
        <ArrowLeft className="size-4" /> Eventos
      </Link>
      <div className="mb-6 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">
              {event.title || `${event.type} · ${event.customerName}`}
            </h1>
            <span
              className={cn(
                "h-6 px-2 rounded-full text-xs font-medium inline-flex items-center",
                STATUS_STYLE[event.status],
              )}
            >
              {EVENT_STATUS_LABEL[event.status] ?? event.status}
            </span>
          </div>
          <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2">
            <span>Cotización #{event.number}</span>·
            <span>{when(event.date)}</span>
            {event.customerPhone && (
              <>
                ·
                <a
                  href={`tel:${event.customerPhone.replace(/[^\d+]/g, "")}`}
                  className="inline-flex items-center gap-1 hover:text-foreground"
                >
                  <Phone className="size-3.5" /> {event.customerPhone}
                </a>
              </>
            )}
          </p>
        </div>
        {event.status !== "CANCELLED" && (
          <QuoteActions
            data={{
              business,
              number: event.number,
              issued: new Date().toLocaleDateString("es-HN", {
                day: "numeric",
                month: "long",
                year: "numeric",
              }),
              type: event.type,
              title: event.title,
              customerName: event.customerName,
              customerPhone: event.customerPhone,
              when: event.date.toLocaleString("es-HN", {
                weekday: "long",
                day: "numeric",
                month: "long",
                year: "numeric",
                hour: "numeric",
                minute: "2-digit",
              }),
              guests: event.guests,
              place: event.place,
              notes: event.notes,
              terms: restaurant.quoteTerms,
              items: event.items.map((i) => ({
                name: i.name,
                quantity: i.quantity,
                unitPrice: i.unitPrice,
              })),
              total: event.total,
              paid: event.paid,
            }}
          />
        )}
      </div>

      <div className="grid lg:grid-cols-[minmax(0,1fr)_320px] gap-5 items-start">
        {editable ? (
          <EventEditor
            types={restaurant.eventTypes}
            products={products}
            defaultDay={isoDay(event.date)}
            event={{
              id: event.id,
              type: event.type,
              title: event.title,
              customerName: event.customerName,
              customerPhone: event.customerPhone,
              day: isoDay(event.date),
              time: hhmm(event.date),
              guests: event.guests,
              place: event.place,
              notes: event.notes,
              items: event.items.map((i) => ({
                productId: i.productId,
                name: i.name,
                quantity: i.quantity,
                unitPrice: i.unitPrice,
              })),
            }}
          />
        ) : (
          <section className="rounded-2xl border bg-card overflow-hidden">
            <div className="p-4 sm:p-5 text-sm text-muted-foreground space-y-1">
              <p>
                {event.type} · {event.customerName}
                {event.guests ? ` · ${event.guests} personas` : ""}
                {event.place ? ` · ${event.place}` : ""}
              </p>
              {event.notes && (
                <p className="whitespace-pre-line">{event.notes}</p>
              )}
            </div>
            <ul className="divide-y border-t">
              {event.items.map((i) => (
                <li
                  key={i.id}
                  className="px-4 sm:px-5 py-2.5 flex gap-3 text-sm tabular"
                >
                  <span className="flex-1 min-w-0">{i.name}</span>
                  <span className="text-muted-foreground">
                    {i.quantity} × {formatMoney(i.unitPrice)}
                  </span>
                  <span className="w-24 text-right font-medium">
                    {formatMoney(lineTotal(i))}
                  </span>
                </li>
              ))}
            </ul>
            <p className="px-4 sm:px-5 py-3 border-t text-right font-semibold tabular">
              Total {formatMoney(event.total)}
            </p>
          </section>
        )}
        <div className="lg:sticky lg:top-6">
          <EventPanel
            id={event.id}
            number={event.number}
            customerName={event.customerName}
            charged={
              event.payment
                ? {
                    at: when(event.payment.createdAt),
                    method: PAYMENT_LABEL[event.payment.method] ?? event.payment.method,
                    balance: Math.round((event.payment.amount - event.payment.prepaid) * 100) / 100,
                    invoice: event.payment.invoices[0]
                      ? { id: event.payment.invoices[0].id, number: event.payment.invoices[0].number, voided: event.payment.invoices[0].status === "VOID" }
                      : null,
                  }
                : null
            }
            status={event.status}
            total={event.total}
            paid={event.paid}
            cancelReason={event.cancelReason}
            payments={payments}
            shifts={{
              enabled: restaurant.shiftsEnabled,
              open: openShifts.map((o) => ({ id: o.id, name: `${o.register.name} (abrió ${o.openedByName})` })),
            }}
          />
        </div>
      </div>
    </>
  );
}
