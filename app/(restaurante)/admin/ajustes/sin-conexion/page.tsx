import { WifiOff } from "lucide-react";
import prisma from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { getRestaurant } from "@/lib/tenant";
import { formatInvoiceNumber } from "@/lib/fiscal";
import { DevicesManager } from "@/components/settings/DevicesManager";
import { SyncReview, type ReviewRow } from "@/components/settings/SyncReview";

export const dynamic = "force-dynamic";

type OpResult = { reason?: string; error?: string; orderId?: number; invoiceNumber?: string | null; amount?: number } | null;

export default async function SinConexionPage() {
  const me = await requireAdmin();
  const restaurant = await getRestaurant();
  if (!restaurant?.offlineMode) {
    return (
      <div className="rounded-2xl border border-dashed p-8 text-center max-w-xl">
        <WifiOff className="size-8 mx-auto text-muted-foreground" />
        <p className="font-medium mt-3">El modo sin conexión no está activado</p>
        <p className="text-sm text-muted-foreground mt-1">Pídelo a soporte de Ristemo si quieres que tus cajas sigan trabajando sin internet.</p>
      </div>
    );
  }

  const review = { status: { in: ["CONFLICT", "REJECTED"] } };
  const [devices, pending, reviewed] = await Promise.all([
    prisma.device.findMany({
      orderBy: [{ revokedAt: "asc" }, { name: "asc" }],
      include: { invoiceBlocks: { where: { status: "ACTIVE" }, orderBy: { fromNumber: "asc" }, include: { range: true } } },
    }),
    prisma.syncOperation.findMany({ where: { ...review, reviewedAt: null }, orderBy: { id: "asc" }, take: 100, include: { device: true } }),
    prisma.syncOperation.findMany({ where: { ...review, reviewedAt: { not: null } }, orderBy: { reviewedAt: "desc" }, take: 10, include: { device: true } }),
  ]);

  // Mesa o pedido de cada operación, para que se entienda de qué cuenta se trata
  const orderIds = [...new Set([...pending, ...reviewed].map((o) => (o.result as OpResult)?.orderId).filter((x): x is number => !!x))];
  const orders = await prisma.order.findMany({ where: { id: { in: orderIds } }, include: { table: true } });
  const whereOf = new Map(
    orders.map((o) => [o.id, o.table.number === 0 ? `Para llevar · ${o.name ?? `#${o.id}`}` : `Mesa ${o.table.number}${o.name ? ` · ${o.name}` : ""}`])
  );

  const row = (o: (typeof pending)[number]): ReviewRow => {
    const r = o.result as OpResult;
    return {
      id: o.id,
      type: o.type,
      status: o.status as ReviewRow["status"],
      device: o.device.name,
      clientAt: o.clientAt.toISOString(),
      syncedAt: o.createdAt.toISOString(),
      reason: r?.reason ?? r?.error ?? "",
      where: r?.orderId ? (whereOf.get(r.orderId) ?? null) : null,
      invoiceNumber: r?.invoiceNumber ?? null,
      amount: typeof r?.amount === "number" ? r.amount : null,
      reviewedBy: o.reviewedBy,
      reviewedAt: o.reviewedAt?.toISOString() ?? null,
    };
  };

  return (
    <>
      <DevicesManager
        isOwner={me.role === "OWNER"}
        devices={devices.map((d) => ({
          id: d.id,
          name: d.name,
          kind: d.kind,
          canInvoice: d.canInvoice,
          paired: !!d.tokenHash,
          pairingExpiresAt: d.pairingExpiresAt?.toISOString() ?? null,
          lastSeenAt: d.lastSeenAt?.toISOString() ?? null,
          revokedAt: d.revokedAt?.toISOString() ?? null,
          blocks: d.invoiceBlocks.map((b) => ({
            id: b.id,
            from: formatInvoiceNumber(b.range.prefix, b.fromNumber),
            to: formatInvoiceNumber(b.range.prefix, b.toNumber),
            lastUsed: b.lastUsed ? formatInvoiceNumber(b.range.prefix, b.lastUsed) : null,
          })),
        }))}
      />
      <SyncReview pending={pending.map(row)} reviewed={reviewed.map(row)} />
    </>
  );
}
