import prisma from "@/lib/prisma";
import { formatMoney } from "@/lib/config";
import { resolvePeriod } from "@/lib/period";
import { Panel, ReportHeader, StatTile } from "@/components/reports/Blocks";

export const dynamic = "force-dynamic";

const LIMIT = 300;
const KIND_LABEL: Record<string, string> = { ITEM: "Producto quitado", CLEAR: "Cuenta vaciada", CANCEL: "Pedido cancelado" };

/** Lo que se quitó de las cuentas sin cobrarse (solo con la autorización de borrado encendida). */
export default async function BorradosPage({ searchParams }: { searchParams: Promise<{ p?: string; desde?: string; hasta?: string }> }) {
  const period = resolvePeriod(await searchParams, "hoy");
  const where = { createdAt: { gte: period.start, lt: period.end } };
  const [rows, totals] = await Promise.all([
    prisma.orderRemoval.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: LIMIT }),
    prisma.orderRemoval.aggregate({ where, _sum: { quantity: true, amount: true }, _count: { _all: true } }),
  ]);

  return (
    <>
      <ReportHeader title="Productos borrados" period={period} />
      <div className="grid grid-cols-2 gap-3 sm:gap-4 mb-4 max-w-xl">
        <StatTile label="Unidades quitadas" value={String(totals._sum.quantity ?? 0)} />
        <StatTile label="Valor quitado" value={formatMoney(totals._sum.amount ?? 0)} />
      </div>
      <Panel title="Detalle" description="Lo que se quitó de las cuentas antes de cobrar, y quién lo autorizó.">
        {rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No se quitó nada en este periodo.</p>
        ) : (
          <ul className="divide-y">
            {rows.map((r) => (
              <li key={r.id} className="py-3 flex items-start justify-between gap-4 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">
                    {r.quantity > 0 && `${r.quantity} × `}
                    {r.product}
                    {r.detail && <span className="font-normal text-muted-foreground"> · {r.detail}</span>}
                  </p>
                  <p className="text-muted-foreground">
                    {r.place} · {KIND_LABEL[r.kind] ?? r.kind}
                    {r.offline && " · sin conexión"}
                  </p>
                  <p className="text-muted-foreground">
                    Lo quitó {r.userName} ·{" "}
                    {r.authorizedByName ? `Autorizó ${r.authorizedByName}` : <span className="text-red-300 font-medium">Sin autorización</span>}
                  </p>
                </div>
                <div className="text-right shrink-0">
                  <p className="font-semibold tabular">{formatMoney(r.amount)}</p>
                  <p className="text-xs text-muted-foreground">{r.createdAt.toLocaleString("es-HN", { dateStyle: "short", timeStyle: "short" })}</p>
                </div>
              </li>
            ))}
          </ul>
        )}
        {totals._count._all > LIMIT && (
          <p className="mt-3 text-sm text-muted-foreground">Se muestran los últimos {LIMIT}. Elige un periodo más corto para ver el resto.</p>
        )}
      </Panel>
    </>
  );
}
