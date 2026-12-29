"use client";

import { useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ChefHat, ChevronRight, Clock, FileText, Loader2, Phone, Printer, ReceiptText, ShoppingBag } from "lucide-react";
import { PAYMENT_LABEL, formatElapsed, formatMoney } from "@/lib/config";
import { paymentText } from "@/lib/payments";
import { normalizeShape } from "@/lib/floor";
import { printWhenReady } from "@/lib/print";
import type { Catalog, StoredSnapshot } from "@/lib/offline/device";
import type { LocalPayment } from "@/lib/offline/local-charge";
import { TicketPrint } from "@/components/TicketPrint";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import * as L from "@/lib/offline/local-ops";
import { FloorPlan, type FloorTable } from "@/components/pos/FloorPlan";
import { KitchenReadyBanner } from "@/components/pos/KitchenReadyBanner";
import { NewTakeoutButton } from "@/components/pos/NewTakeoutButton";
import { OrderNameEditor } from "@/components/pos/OrderNameEditor";
import { OrderWorkspace, type KitchenStatus, type OrderLine } from "@/components/pos/OrderWorkspace";
import { PosLink } from "@/components/pos/PosActions";
import { WaiterChip } from "@/components/pos/WaiterChip";
import { CashChip } from "@/components/pos/CashChip";
import type { CashState } from "@/lib/cash-server";
import { canHandleCash } from "@/lib/cash";
import { cn } from "@/lib/utils";

export interface Waiter {
  id: number;
  name: string;
}

const productName = (catalog: Catalog, id: number) => catalog.products.find((p) => p.id === id)?.name ?? `Producto ${id}`;
const userName = (catalog: Catalog, id: number | null) => (id ? (catalog.users.find((u) => u.id === id)?.name ?? null) : null);

function partsDetail(catalog: Catalog, parts: L.LocalPart[]) {
  return parts.map((p) => (p.quantity > 1 ? `${p.quantity}× ${productName(catalog, p.productId)}` : productName(catalog, p.productId))).join(" · ");
}

// ---------------------------------------------------------------------------
// Caja (turnos de caja sin conexión: lib/offline/local-cash.ts)
// ---------------------------------------------------------------------------

/** El botón de la caja con el turno del aparato. Sin conexión el cierre es siempre ciego. */
function OfflineCash({ catalog, state, waiter }: { catalog: Catalog; state: L.LocalState; waiter: Waiter }) {
  const cash = state.cash;
  if (!catalog.rules.shiftsEnabled || !cash) return null;
  const shift = cash.shift;
  const cashState: CashState = {
    enabled: true,
    registers: cash.register ? [cash.register] : [],
    register: cash.register,
    shift: shift ? { id: shift.id ?? -1, openedByName: shift.openedByName, openedAt: shift.openedAt, openingCash: shift.openingCash } : null,
    withdrawalLimit: catalog.rules.withdrawalLimit,
    movements: shift ? [...shift.movements].reverse() : [],
    blindClose: true,
    expectedCash: null,
    openAccounts: state.orders.filter((o) => o.lines.length > 0).length,
    offline: true,
  };
  const user = catalog.users.find((u) => u.id === waiter.id);
  const person = user ? { role: user.role, canHandleCash: !!user.canHandleCash } : { role: "WAITER", canHandleCash: false };
  return <CashChip state={cashState} canOpen={canHandleCash(person)} isManager={person.role === "ADMIN"} />;
}

// ---------------------------------------------------------------------------
// Mesas
// ---------------------------------------------------------------------------

export function OfflineFloor({
  catalog,
  state,
  waiter,
  payments,
}: {
  catalog: Catalog;
  state: L.LocalState;
  waiter: Waiter;
  payments: LocalPayment[];
}) {
  const tables: FloorTable[] = catalog.tables.map((t) => {
    const order = L.openOrderOfTable(state, t.id);
    const items = order ? L.orderUnits(order) : 0;
    return {
      id: t.id,
      number: t.number,
      occupied: items > 0,
      total: order ? L.orderTotal(order) : 0,
      items,
      openedAt: order?.createdAt ?? null,
      waiter: order ? userName(catalog, order.userId) : null,
      label: order?.name ?? null,
      ready: state.orders.filter((o) => o.tableId === t.id).reduce((s, o) => s + L.kitchenUnits(o, "READY"), 0),
      shape: normalizeShape(t.shape),
      seats: t.seats,
      x: t.x,
      y: t.y,
      areaId: t.areaId,
    };
  });
  const counterRow = tables.find((t) => t.number === 0) ?? null;
  const takeouts = state.orders.filter((o) => o.takeout);
  const counter: FloorTable | null = counterRow
    ? {
        ...counterRow,
        items: takeouts.length,
        occupied: takeouts.length > 0,
        total: takeouts.reduce((s, o) => s + L.orderTotal(o), 0),
        ready: takeouts.filter((o) => L.kitchenUnits(o, "READY") > 0).length,
      }
    : null;

  return (
    <div className="min-h-dvh flex flex-col">
      <header className="sticky top-0 z-20 bg-background/85 backdrop-blur border-b">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center gap-3">
          <div className="flex-1 min-w-0">
            <p className="font-semibold leading-tight truncate">{catalog.business.name}</p>
            <p className="text-xs text-muted-foreground">Punto de venta · sin conexión</p>
          </div>
          <OfflineCash catalog={catalog} state={state} waiter={waiter} />
          <OfflinePayments payments={payments} />
          <WaiterChip name={waiter.name} dark />
        </div>
      </header>
      <main className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 py-5 sm:py-8">
        <FloorPlan tables={tables.filter((t) => t.number > 0)} counter={counter} areas={catalog.areas} />
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Para llevar
// ---------------------------------------------------------------------------

export function OfflineTakeouts({ state, waiter }: { state: L.LocalState; waiter: Waiter }) {
  const list = state.orders.filter((o) => o.takeout).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <div className="min-h-dvh flex flex-col">
      <header className="sticky top-0 z-20 h-16 bg-background/85 backdrop-blur border-b">
        <div className="h-full max-w-5xl mx-auto px-3 sm:px-6 flex items-center gap-2 sm:gap-3">
          <PosLink href="/" aria-label="Volver a mesas" className="size-11 rounded-full grid place-items-center hover:bg-muted transition-colors shrink-0">
            <ArrowLeft className="size-5" />
          </PosLink>
          <div className="min-w-0 flex-1">
            <h1 className="font-semibold text-lg leading-tight flex items-center gap-2">
              <ShoppingBag className="size-5 text-primary" /> Para llevar
            </h1>
            <p className="text-xs text-muted-foreground">{list.length} en curso</p>
          </div>
          <WaiterChip name={waiter.name} />
        </div>
      </header>

      <main className="flex-1 w-full max-w-5xl mx-auto px-4 sm:px-6 py-5 space-y-5">
        <div className="flex flex-wrap items-center gap-3 rounded-2xl border bg-card p-4">
          <div className="flex-1 min-w-48">
            <p className="font-semibold">¿Un cliente nuevo?</p>
            <p className="text-sm text-muted-foreground">Anota su nombre y toma el pedido.</p>
          </div>
          <NewTakeoutButton />
        </div>

        {list.length === 0 ? (
          <p className="text-sm text-muted-foreground py-6 text-center rounded-2xl border border-dashed">No hay pedidos en curso.</p>
        ) : (
          <div className="space-y-2">
            {list.map((o) => {
              const total = L.orderTotal(o);
              const pendingKitchen = L.kitchenUnits(o, "PENDING");
              const ready = L.kitchenUnits(o, "READY");
              return (
                <PosLink
                  key={o.uid}
                  href={`/llevar/${o.id}`}
                  className={cn("rounded-2xl border bg-card flex items-center gap-3 p-3 sm:p-4", ready > 0 && "border-success/60 bg-success/10")}
                >
                  <span className="size-12 rounded-xl grid place-items-center shrink-0 bg-primary/15 text-primary">
                    <ShoppingBag className="size-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-base truncate">{o.name ?? "Para llevar"}</p>
                    <p className="text-xs text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 mt-0.5">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="size-3" /> {formatElapsed(o.createdAt)}
                      </span>
                      {o.phone && (
                        <span className="inline-flex items-center gap-1">
                          <Phone className="size-3" /> {o.phone}
                        </span>
                      )}
                      <span>{total > 0 ? `Por cobrar ${formatMoney(total)}` : "Tomando pedido"}</span>
                      {pendingKitchen > 0 && <span className="text-amber-200">{pendingKitchen} en cocina</span>}
                      {ready > 0 && <span className="text-success">{ready} listos</span>}
                    </p>
                  </div>
                  <ChevronRight className="size-5 text-muted-foreground shrink-0" />
                </PosLink>
              );
            })}
          </div>
        )}
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pedido (mesa o para llevar)
// ---------------------------------------------------------------------------

export function OfflineOrder({
  snapshot,
  state,
  waiter,
  tableId: viewTableId,
  orderId: viewOrderId,
}: {
  snapshot: StoredSnapshot;
  state: L.LocalState;
  waiter: Waiter;
  tableId: number;
  orderId?: number;
}) {
  const { catalog } = snapshot;
  const takeout = viewOrderId !== undefined;
  const order = takeout ? state.orders.find((o) => o.id === viewOrderId) : L.openOrderOfTable(state, viewTableId);
  // Para llevar recién cobrado: deja de estar abierto, pero la pantalla se queda (como en línea) para que
  // el diálogo de cobro siga a la vista con el cambio y el botón de imprimir la factura.
  const [lastTakeout, setLastTakeout] = useState(order);
  if (takeout && order && order !== lastTakeout) setLastTakeout(order);
  const paidTakeout = takeout && !order && lastTakeout?.id === viewOrderId ? lastTakeout : undefined;
  const shown = order ?? paidTakeout;
  const tableId = takeout ? (shown?.tableId ?? L.counterTableId(catalog) ?? -1) : viewTableId;
  const table = catalog.tables.find((t) => t.id === tableId);
  const [printing, setPrinting] = useState(false);

  if (!table || (takeout && !shown)) {
    return (
      <div className="min-h-[60dvh] grid place-items-center p-6 text-center">
        <div>
          <p className="text-lg font-semibold">{takeout ? "Este pedido ya no está abierto." : "Esta mesa no existe."}</p>
          <PosLink href={takeout ? "/llevar" : "/"} className="mt-4 inline-flex h-11 px-5 rounded-xl bg-primary text-primary-foreground font-medium items-center">
            {takeout ? "Ver pedidos para llevar" : "Volver a mesas"}
          </PosLink>
        </div>
      </div>
    );
  }

  const tableOrders = takeout ? (order ? [order] : []) : state.orders.filter((o) => o.tableId === tableId);
  const kitchenRows = tableOrders.flatMap((o) => o.kitchen);
  const kitchen: KitchenStatus = {};
  for (const k of order?.kitchen ?? []) {
    if (k.status === "SERVED") continue;
    const e = (kitchen[k.productId] ??= { pending: 0, ready: 0 });
    if (k.status === "PENDING") e.pending += k.quantity;
    else e.ready += k.quantity;
  }

  const items: OrderLine[] = (order?.lines ?? []).map((l) => ({
    id: l.id,
    productId: l.productId,
    name: productName(catalog, l.productId),
    price: l.price,
    quantity: l.quantity,
    detail: partsDetail(catalog, l.parts) || null,
  }));
  const hasItems = items.length > 0;
  const title = takeout ? `Para llevar · ${shown?.name ?? ""}` : `Mesa ${table.number}`;
  const opener = order ? userName(catalog, order.userId) : null;

  const printKitchen = async () => {
    setPrinting(true);
    await printWhenReady();
    setPrinting(false);
  };

  return (
    <div className="min-h-dvh flex flex-col lg:h-[calc(100dvh-2.25rem)] lg:min-h-0 lg:overflow-hidden">
      <header className="sticky top-0 z-20 h-16 bg-background/85 backdrop-blur border-b">
        <div className="h-full px-3 sm:px-6 flex items-center gap-2 sm:gap-3">
          <PosLink
            href={takeout ? "/llevar" : "/"}
            aria-label={takeout ? "Volver a pedidos para llevar" : "Volver a mesas"}
            className="size-11 rounded-full grid place-items-center hover:bg-muted transition-colors shrink-0"
          >
            <ArrowLeft className="size-5" />
          </PosLink>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              {takeout && <ShoppingBag className="size-4 text-primary shrink-0" />}
              <h1 className="font-semibold text-lg leading-tight truncate">{takeout ? "Para llevar" : title}</h1>
              {paidTakeout ? (
                <span className="text-sm text-muted-foreground truncate">{paidTakeout.name}</span>
              ) : (
                <OrderNameEditor
                  tableId={tableId}
                  orderId={order?.id ?? null}
                  name={order?.name ?? null}
                  phone={order?.phone ?? null}
                  takeout={takeout}
                  className="min-w-0"
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground flex items-center gap-2 truncate mt-0.5">
              <span className={cn("size-2 rounded-full", paidTakeout ? "bg-success" : hasItems ? "bg-primary" : "bg-ink-500")} />
              {paidTakeout ? "Pagado" : hasItems ? "Cuenta abierta" : takeout ? "Sin productos" : "Libre"}
              {order && hasItems && (
                <span className="inline-flex items-center gap-1">
                  · <Clock className="size-3" /> {formatElapsed(order.createdAt)}
                </span>
              )}
              {opener && order?.userId !== waiter.id && <span className="truncate">· Abrió {opener.split(" ")[0]}</span>}
            </p>
          </div>
          {hasItems && (
            <button
              type="button"
              onClick={printKitchen}
              disabled={printing}
              className="h-10 px-3 rounded-xl border text-sm font-medium inline-flex items-center gap-1.5 hover:bg-muted disabled:opacity-60 shrink-0"
              title="Imprime lo pedido para que cocina lo prepare"
            >
              {printing ? <Loader2 className="size-4 animate-spin" /> : <ChefHat className="size-4" />}
              <span className="hidden sm:inline">Imprimir para cocina</span>
            </button>
          )}
          <WaiterChip name={waiter.name} />
        </div>
      </header>

      <KitchenReadyBanner
        tableId={tableId}
        orderId={takeout ? order?.id : undefined}
        ready={kitchenRows.filter((k) => k.status === "READY").map((k) => ({ name: productName(catalog, k.productId), quantity: k.quantity }))}
        pendingUnits={kitchenRows.filter((k) => k.status === "PENDING").reduce((s, k) => s + k.quantity, 0)}
      />

      <OrderWorkspace
        mesaId={tableId}
        label={takeout ? (shown?.name ?? "Para llevar") : `Mesa ${table.number}`}
        closed={
          paidTakeout ? (
            <div className="flex-1 grid place-items-center p-6">
              <div className="max-w-sm text-center">
                <span className="size-16 rounded-full bg-success/15 text-success grid place-items-center mx-auto mb-4">
                  <ShoppingBag className="size-8" />
                </span>
                <p className="text-xl font-semibold">Pedido pagado</p>
                <p className="text-muted-foreground mt-1">Entrégalo al cliente cuando esté listo.</p>
                <PosLink
                  href="/llevar"
                  className="mt-6 inline-flex h-12 px-5 rounded-xl bg-primary text-primary-foreground font-medium items-center"
                >
                  Ver pedidos para llevar
                </PosLink>
              </div>
            </div>
          ) : undefined
        }
        takeout={takeout}
        kitchen={kitchen}
        orderId={order?.id ?? null}
        products={catalog.products.map((p) => ({
          id: p.id,
          name: p.name,
          price: p.price,
          categoryId: p.categoryId,
          image: null, // las fotos no se guardan en el aparato
          combo: p.isCombo
            ? p.comboSlots.map((s) => ({
                id: s.id,
                name: s.name,
                quantity: s.quantity,
                mixed: s.mixed,
                options: s.options.map((o) => ({ id: o.id, productId: o.productId, name: productName(catalog, o.productId), extraPrice: o.extraPrice })),
              }))
            : null,
        }))}
        categories={catalog.categories.map((c) => ({ id: c.id, name: c.name }))}
        items={items}
        paid={order?.paid ?? 0}
        soldOut={snapshot.outOfStock}
        invoicing={catalog.fiscal.enabled}
        removalPin={catalog.rules.removalPin && catalog.users.find((u) => u.id === waiter.id)?.role !== "ADMIN"}
        discountRules={{ limit: catalog.rules.discountLimit, seniorPercent: catalog.rules.seniorPercent }}
        tipRules={{ enabled: catalog.rules.tipEnabled, percent: catalog.rules.tipPercent }}
        waiterName={opener ?? waiter.name}
      />

      {printing && <KitchenTicket title={title} waiter={opener ?? waiter.name} lines={order?.lines ?? []} catalog={catalog} />}
    </div>
  );
}

/** Comanda de 80 mm para cocina (sin precios): mientras no hay internet, cocina trabaja con papel. */
function KitchenTicket({ title, waiter, lines, catalog }: { title: string; waiter: string; lines: L.LocalLine[]; catalog: Catalog }) {
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="print-area hidden print:block bg-white text-black font-mono text-[12px] leading-snug">
      <p className="text-center text-sm font-bold uppercase">Comanda</p>
      <p className="text-center text-base font-bold">{title}</p>
      <p className="text-center">
        {new Date().toLocaleString("es-HN", { dateStyle: "short", timeStyle: "short" })} · {waiter}
      </p>
      <div className="border-t border-dashed border-black my-2" />
      {lines.map((l) => (
        <div key={l.id} className="mb-1">
          <p className="font-bold">
            {l.quantity} × {productName(catalog, l.productId)}
          </p>
          {l.parts.length > 0 && <p className="pl-4">{partsDetail(catalog, l.parts)}</p>}
        </div>
      ))}
      <div className="border-t border-dashed border-black mt-2 pt-1 text-center">Sin conexión · cobrar en caja</div>
    </div>,
    document.body
  );
}

// ---------------------------------------------------------------------------
// Cobros hechos sin conexión (reimprimir)
// ---------------------------------------------------------------------------

function OfflinePayments({ payments }: { payments: LocalPayment[] }) {
  const [open, setOpen] = useState(false);
  const [printing, setPrinting] = useState<LocalPayment | null>(null);
  if (payments.length === 0) return null;

  const reprint = async (p: LocalPayment) => {
    setPrinting(p);
    await printWhenReady();
    setPrinting(null);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="h-11 px-3 rounded-full border border-white/10 bg-white/5 text-sm font-medium inline-flex items-center gap-1.5 text-ink-300 hover:text-white hover:bg-white/10"
        title="Cobros hechos sin conexión"
      >
        <ReceiptText className="size-4" /> <span className="hidden sm:inline">Cobros</span> {payments.length}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg rounded-2xl max-h-[85dvh] flex flex-col">
          <DialogHeader>
            <DialogTitle>Cobros sin conexión</DialogTitle>
            <DialogDescription>Los de los últimos días en esta caja. Se pueden reimprimir como copia.</DialogDescription>
          </DialogHeader>
          <ul className="divide-y rounded-xl border overflow-y-auto">
            {payments.map((p) => (
              <li key={p.uid} className="flex items-center gap-3 px-3 py-2.5">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">
                    {p.order.table.number === 0 ? `Para llevar · ${p.order.name ?? ""}` : `Mesa ${p.order.table.number}`} ·{" "}
                    {formatMoney(p.amount + (p.tip ?? 0))}
                  </p>
                  <p className="text-xs text-muted-foreground truncate">
                    {new Date(p.createdAt).toLocaleTimeString("es-HN", { hour: "numeric", minute: "2-digit" })} ·{" "}
                    {paymentText(p, formatMoney, PAYMENT_LABEL)}
                    {p.invoice && (
                      <span className="inline-flex items-center gap-1">
                        {" "}
                        · <FileText className="size-3" /> {p.invoice.number}
                      </span>
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => reprint(p)}
                  disabled={!!printing}
                  className="h-9 px-3 rounded-lg border text-sm inline-flex items-center gap-1.5 hover:bg-muted disabled:opacity-60"
                >
                  <Printer className="size-4" /> Copia
                </button>
              </li>
            ))}
          </ul>
        </DialogContent>
      </Dialog>
      {printing && <TicketPrint payment={printing} copy />}
    </>
  );
}
