import Link from "next/link";
import { Banknote, CreditCard, HandCoins, Landmark, Receipt, TrendingUp, Trophy, Wallet } from "lucide-react";
import prisma from "@/lib/prisma";
import { PrintAndCloseButton } from "@/components/PrintAndCloseButton";
import { PageHeader } from "@/components/admin/AdminNav";
import { formatMoney } from "@/lib/config";
import { getBusiness, getRestaurant } from "@/lib/tenant";
import { ShiftsOverview, type CashSearchParams } from "@/components/cash/ShiftsOverview";
import { cn } from "@/lib/utils";
import { paymentSplit } from "@/lib/payments";

export const dynamic = "force-dynamic";

export default async function ReportesPage({ searchParams }: { searchParams: Promise<CashSearchParams> }) {
  // Con turnos de caja encendidos, cada caja se cierra desde el punto de venta (docs/plan-turnos-caja.md)
  if ((await getRestaurant())?.shiftsEnabled) return <ShiftsOverview searchParams={await searchParams} />;
  const business = await getBusiness();
  const [ordenesPagadas, openAccounts, cashExpenses] = await Promise.all([
    prisma.order.findMany({
      where: { status: "PAID" },
      include: { user: true, payments: true },
      orderBy: { updatedAt: "asc" },
    }),
    prisma.order.count({ where: { status: "OPEN", items: { some: {} } } }),
    // Gastos pagados con el efectivo de la caja en este turno (aún no entran en un cierre)
    prisma.expense.findMany({
      where: { method: "REGISTER", paid: true, registerClosed: false, status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      select: { id: true, description: true, supplierName: true, total: true },
    }),
  ]);

  let totalCash = 0;
  let totalCard = 0;
  let totalTransfer = 0;
  let totalRevenue = 0;
  // Propinas: no son venta; se cuentan aparte para cuadrar el cajón y entregarlas al personal
  let tipsCash = 0;
  let tipsCard = 0;
  const tipsByWaiter: Record<string, number> = {};
  for (const order of ordenesPagadas) {
    for (const p of order.payments) {
      totalRevenue += p.amount;
      // Un pago mixto suma a efectivo y a tarjeta lo que corresponde a cada uno
      const split = paymentSplit(p);
      totalCash += split.cash;
      totalCard += split.card;
      totalTransfer += split.transfer;
      tipsCash += split.tipCash;
      // Propinas por tarjeta o transferencia: no están en el cajón, se entregan en efectivo
      tipsCard += split.tipCard + split.tipTransfer;
      if (p.tip > 0) {
        const who = order.user?.name ?? "Sin asignar";
        tipsByWaiter[who] = (tipsByWaiter[who] ?? 0) + p.tip;
      }
    }
  }
  const totalTips = tipsCash + tipsCard;
  const cashOut = cashExpenses.reduce((s, e) => s + e.total, 0);
  const drawer = totalCash + tipsCash - cashOut;

  const totalOrders = ordenesPagadas.length;
  const avg = totalOrders > 0 ? totalRevenue / totalOrders : 0;
  const since = ordenesPagadas[0]?.createdAt;

  const waiterStats: Record<number, { name: string; total: number; count: number }> = {};
  for (const order of ordenesPagadas) {
    const key = order.userId ?? 0;
    const orderTotal = order.payments.reduce((s, p) => s + p.amount, 0);
    waiterStats[key] ??= { name: order.user?.name ?? "Sin asignar", total: 0, count: 0 };
    waiterStats[key].total += orderTotal;
    waiterStats[key].count += 1;
  }
  const ranking = Object.values(waiterStats).sort((a, b) => b.total - a.total);
  const best = ranking[0]?.total ?? 0;
  const now = new Date();

  return (
    <>
      {/* ---------- Corte impreso (solo al imprimir) ---------- */}
      <div className="print-area hidden print:block font-mono text-[11px] text-black bg-white">
        <p className="text-center font-bold text-sm">{business.name}</p>
        <p className="text-center font-bold">CORTE DE CAJA (Z)</p>
        <p className="text-center mb-2">{now.toLocaleString("es")}</p>
        <p>--------------------------------</p>
        <div className="flex justify-between font-bold text-sm">
          <span>TOTAL VENTAS</span>
          <span>{formatMoney(totalRevenue)}</span>
        </div>
        <div className="flex justify-between">
          <span>Efectivo en caja</span>
          <span>{formatMoney(totalCash)}</span>
        </div>
        <div className="flex justify-between">
          <span>Tarjeta</span>
          <span>{formatMoney(totalCard)}</span>
        </div>
        {totalTransfer > 0 && (
          <div className="flex justify-between">
            <span>Transferencia</span>
            <span>{formatMoney(totalTransfer)}</span>
          </div>
        )}
        <div className="flex justify-between">
          <span>Cuentas cobradas</span>
          <span>{totalOrders}</span>
        </div>
        {totalTips > 0 && (
          <>
            <p>--------------------------------</p>
            <p className="font-bold">Propinas (no son venta)</p>
            <div className="flex justify-between">
              <span>En efectivo</span>
              <span>{formatMoney(tipsCash)}</span>
            </div>
            <div className="flex justify-between">
              <span>Tarjeta / transf.</span>
              <span>{formatMoney(tipsCard)}</span>
            </div>
            {Object.entries(tipsByWaiter).map(([name, amount]) => (
              <div key={name} className="flex justify-between">
                <span>  {name}</span>
                <span>{formatMoney(amount)}</span>
              </div>
            ))}
          </>
        )}
        {cashOut > 0 && (
          <>
            <p>--------------------------------</p>
            <p className="font-bold">Gastos pagados de la caja</p>
            {cashExpenses.map((e) => (
              <div key={e.id} className="flex justify-between">
                <span className="truncate pr-2">  {e.description}</span>
                <span>-{formatMoney(e.total)}</span>
              </div>
            ))}
          </>
        )}
        {(cashOut > 0 || totalTips > 0) && (
          <div className="flex justify-between font-bold">
            <span>EFECTIVO QUE DEBE HABER</span>
            <span>{formatMoney(drawer)}</span>
          </div>
        )}
        <p>--------------------------------</p>
        <p className="font-bold">Por mesero</p>
        {ranking.map((m) => (
          <div key={m.name} className="flex justify-between">
            <span>
              {m.name} ({m.count})
            </span>
            <span>{formatMoney(m.total)}</span>
          </div>
        ))}
        <p>--------------------------------</p>
        <p className="text-center mt-2">Fin del turno</p>
      </div>

      {/* ---------- Pantalla ---------- */}
      <div className="print:hidden">
        <PageHeader
          title="Cierre de caja"
          description={
            since
              ? `Turno actual · desde ${since.toLocaleString("es", { dateStyle: "medium", timeStyle: "short" })}`
              : "Turno actual · aún sin ventas"
          }
        >
          <PrintAndCloseButton hasSales={totalOrders > 0 || cashOut > 0} openAccounts={openAccounts} />
        </PageHeader>

        {openAccounts > 0 && (
          <div className="mb-4 rounded-2xl border border-amber-300 bg-amber-50 text-amber-900 px-4 py-3 text-sm">
            Hay {openAccounts} cuenta{openAccounts === 1 ? "" : "s"} abierta{openAccounts === 1 ? "" : "s"}. Cóbralas
            antes de cerrar para que entren en este turno.
          </div>
        )}

        <div className={cn("grid grid-cols-2 gap-3 sm:gap-4", totalTransfer > 0 ? "lg:grid-cols-5" : "lg:grid-cols-4")}>
          <Card label="Total vendido" value={formatMoney(totalRevenue)} Icon={TrendingUp} tone="dark" />
          <Card label="Efectivo en caja" value={formatMoney(totalCash)} Icon={Banknote} tone="green" />
          <Card label="Tarjeta" value={formatMoney(totalCard)} Icon={CreditCard} tone="blue" />
          {totalTransfer > 0 && <Card label="Transferencia" value={formatMoney(totalTransfer)} Icon={Landmark} tone="blue" />}
          <Card label="Cuentas cobradas" value={String(totalOrders)} sub={`Promedio ${formatMoney(avg)}`} Icon={Receipt} />
        </div>

        {totalTips > 0 && (
          <section className="mt-4 rounded-2xl border bg-card p-5">
            <div className="flex items-center gap-2 mb-3">
              <HandCoins className="size-5 text-primary" />
              <h2 className="font-semibold">Propinas del turno</h2>
              <span className="ml-auto font-semibold tabular">{formatMoney(totalTips)}</span>
            </div>
            <p className="text-sm text-muted-foreground mb-3">
              No son venta ni llevan ISV. En efectivo: {formatMoney(tipsCash)} (ya están en el cajón: hay {formatMoney(totalCash + tipsCash)} en
              total{cashOut > 0 && `, antes de los gastos pagados de la caja`}). Con tarjeta o transferencia: {formatMoney(tipsCard)} (hay que entregarlas en efectivo).
            </p>
            <ul className="divide-y rounded-xl border">
              {Object.entries(tipsByWaiter)
                .sort((a, b) => b[1] - a[1])
                .map(([name, amount]) => (
                  <li key={name} className="px-4 py-2.5 flex justify-between text-sm">
                    <span>{name}</span>
                    <span className="font-semibold tabular">{formatMoney(amount)}</span>
                  </li>
                ))}
            </ul>
          </section>
        )}

        {cashOut > 0 && (
          <section className="mt-4 rounded-2xl border bg-card p-5">
            <div className="flex items-center gap-2 mb-3">
              <Wallet className="size-5 text-primary" />
              <h2 className="font-semibold">Gastos pagados de la caja</h2>
              <span className="ml-auto font-semibold tabular">−{formatMoney(cashOut)}</span>
            </div>
            <p className="text-sm text-muted-foreground mb-3">
              Salieron del cajón en este turno. Efectivo que debe haber: <span className="font-semibold text-foreground">{formatMoney(drawer)}</span>{" "}
              (ventas en efectivo {formatMoney(totalCash)}
              {tipsCash > 0 && ` + propinas ${formatMoney(tipsCash)}`} − gastos {formatMoney(cashOut)}).{" "}
              <Link href="/admin/gastos" className="underline underline-offset-2 hover:text-foreground">
                Ver gastos
              </Link>
            </p>
            <ul className="divide-y rounded-xl border">
              {cashExpenses.map((e) => (
                <li key={e.id} className="px-4 py-2.5 flex justify-between gap-3 text-sm">
                  <span className="truncate">
                    {e.description}
                    {e.supplierName && <span className="text-muted-foreground"> · {e.supplierName}</span>}
                  </span>
                  <span className="font-semibold tabular shrink-0">−{formatMoney(e.total)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="mt-4 rounded-2xl border bg-card overflow-hidden">
          <div className="p-5 flex items-center gap-2">
            <Trophy className="size-5 text-amber-500" />
            <h2 className="font-semibold">Ventas por mesero</h2>
          </div>
          {ranking.length === 0 ? (
            <p className="px-5 pb-6 text-sm text-muted-foreground">Todavía no hay ventas en este turno.</p>
          ) : (
            <ul className="divide-y border-t">
              {ranking.map((m, i) => (
                <li key={m.name} className="px-5 py-4 flex items-center gap-4">
                  <span
                    className={cn(
                      "size-9 rounded-full grid place-items-center text-sm font-semibold shrink-0",
                      i === 0 ? "bg-amber-100 text-amber-700" : "bg-muted text-muted-foreground"
                    )}
                  >
                    {i + 1}
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline justify-between gap-3">
                      <p className="font-medium truncate">{m.name}</p>
                      <p className="font-semibold tabular">{formatMoney(m.total)}</p>
                    </div>
                    <div className="mt-2 flex items-center gap-3">
                      <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
                        <div
                          className="h-full rounded-full bg-primary"
                          style={{ width: `${best > 0 ? (m.total / best) * 100 : 0}%` }}
                        />
                      </div>
                      <span className="text-xs text-muted-foreground w-20 text-right">
                        {m.count} cuenta{m.count === 1 ? "" : "s"}
                      </span>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function Card({
  label,
  value,
  sub,
  Icon,
  tone,
}: {
  label: string;
  value: string;
  sub?: string;
  Icon: React.ComponentType<{ className?: string }>;
  tone?: "dark" | "green" | "blue";
}) {
  return (
    <div className={cn("rounded-2xl p-4 sm:p-5 border", tone === "dark" ? "bg-gradient-to-br from-primary to-orange-700 text-primary-foreground border-primary" : "bg-card")}>
      <div className="flex items-center justify-between">
        <p className={cn("text-sm", tone === "dark" ? "text-white/80" : "text-muted-foreground")}>{label}</p>
        <Icon
          className={cn(
            "size-4",
            tone === "dark" ? "text-primary" : tone === "green" ? "text-success" : tone === "blue" ? "text-sky-600" : "text-muted-foreground"
          )}
        />
      </div>
      <p
        className={cn(
          "text-xl sm:text-3xl font-semibold tabular mt-2 truncate",
          tone === "green" && "text-success",
          tone === "blue" && "text-sky-600"
        )}
      >
        {value}
      </p>
      {sub && <p className="text-xs text-muted-foreground mt-1">{sub}</p>}
    </div>
  );
}
