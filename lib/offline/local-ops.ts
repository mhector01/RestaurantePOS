// Las reglas de la comanda (lib/ops/order.ts y lib/ops/kitchen.ts), en versión pura para el aparato
// sin conexión. Cada función recibe el estado local, lo cambia y devuelve las operaciones que hay que
// subir después (formato de docs/api-sync.md). No toca IndexedDB ni el DOM: así se puede probar en Node
// contra el servidor (scripts/pruebas-offline/local-ops-test.cjs).
import type { Catalog, SnapshotResponse } from "./device";

export type KitchenStatus = "PENDING" | "READY" | "SERVED";

export interface LocalPart {
  productId: number;
  quantity: number;
  slotName: string;
}
export interface LocalLine {
  /** Id local (positivo, único en el aparato). El servidor tiene los suyos. */
  id: number;
  productId: number;
  variant: string;
  price: number;
  quantity: number;
  parts: LocalPart[];
}
export interface LocalKitchen {
  productId: number;
  quantity: number;
  status: KitchenStatus;
}
export interface LocalOrder {
  /** El mismo uid que en el servidor (las cuentas nuevas lo generan aquí). */
  uid: string;
  /** Id del servidor, o uno local (≥ LOCAL_ORDER_BASE) si se abrió sin conexión. */
  id: number;
  tableId: number;
  takeout: boolean;
  name: string | null;
  phone: string | null;
  userId: number | null;
  createdAt: string;
  /** Lo ya abonado en pagos anteriores (cuenta dividida), sin propina. */
  paid: number;
  lines: LocalLine[];
  kitchen: LocalKitchen[];
}
export interface LocalState {
  orders: LocalOrder[];
}

export interface QueuedOp {
  opId: string;
  type: string;
  clientAt: string;
  payload: Record<string, unknown>;
}

export interface OpCtx {
  /** Turno de caja de la última copia recibida por el aparato. */
  shiftId?: number | null;
  catalog: Catalog;
  waiterId: number | null;
  now?: Date;
  uuid?: () => string;
}

/** Las cuentas abiertas sin conexión llevan ids desde aquí (nunca chocan con los del servidor en la práctica). */
export const LOCAL_ORDER_BASE = 1_000_000_000;

type Snapshot = Pick<SnapshotResponse, "openOrders">;

/** Estado local a partir de lo que mandó el servidor. */
export function stateFromSnapshot(s: Snapshot, catalog: Catalog): LocalState {
  const counterId = counterTableId(catalog);
  let lineId = 1;
  return {
    orders: s.openOrders
      .filter((o) => o.uid)
      .map((o) => ({
        uid: o.uid,
        id: o.id,
        tableId: o.tableId,
        takeout: o.tableId === counterId,
        name: o.name,
        phone: o.phone,
        userId: o.userId,
        createdAt: o.createdAt,
        paid: Math.round((o.payments ?? []).reduce((s, p) => s + p.amount, 0) * 100) / 100,
        lines: o.items.map((i) => ({
          id: lineId++,
          productId: i.productId,
          variant: i.variant,
          price: i.price,
          quantity: i.quantity,
          parts: i.parts.map((p) => ({ productId: p.productId, quantity: p.quantity, slotName: p.slotName })),
        })),
        kitchen: mergeKitchen(o.kitchenItems.map((k) => ({ productId: k.productId, quantity: k.quantity, status: k.status as KitchenStatus }))),
      })),
  };
}

function mergeKitchen(rows: LocalKitchen[]) {
  const out: LocalKitchen[] = [];
  for (const r of rows) {
    const same = out.find((k) => k.productId === r.productId && k.status === r.status);
    if (same) same.quantity += r.quantity;
    else out.push({ ...r });
  }
  return out;
}

export function counterTableId(catalog: Catalog) {
  return catalog.tables.find((t) => t.number === 0)?.id ?? null;
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const clone = (s: LocalState): LocalState => structuredClone(s);

function nextLineId(s: LocalState) {
  let max = 0;
  for (const o of s.orders) for (const l of o.lines) max = Math.max(max, l.id);
  return max + 1;
}

function nextOrderId(s: LocalState) {
  return Math.max(LOCAL_ORDER_BASE, ...s.orders.map((o) => o.id)) + 1;
}

export function cleanName(name: string) {
  return name.replace(/\s+/g, " ").trim().slice(0, 40);
}
export function cleanPhone(phone?: string | null) {
  const p = (phone ?? "").replace(/[^\d+\-\s]/g, "").trim().slice(0, 20);
  return p || null;
}

function makeOp(ctx: OpCtx, type: string, payload: Record<string, unknown>): QueuedOp {
  return {
    opId: (ctx.uuid ?? (() => crypto.randomUUID()))(),
    type,
    clientAt: (ctx.now ?? new Date()).toISOString(),
    payload: ctx.waiterId ? { ...payload, waiterId: ctx.waiterId } : payload,
  };
}

function newOrder(s: LocalState, ctx: OpCtx, data: Pick<LocalOrder, "tableId" | "takeout" | "name" | "phone">): LocalOrder {
  const order: LocalOrder = {
    ...data,
    uid: (ctx.uuid ?? (() => crypto.randomUUID()))(),
    id: nextOrderId(s),
    userId: ctx.waiterId,
    createdAt: (ctx.now ?? new Date()).toISOString(),
    paid: 0,
    lines: [],
    kitchen: [],
  };
  s.orders.push(order);
  return order;
}

function openOp(ctx: OpCtx, o: LocalOrder) {
  return makeOp(
    ctx,
    "order.open",
    o.takeout
      ? { orderUid: o.uid, takeout: true, name: o.name, phone: o.phone }
      : { orderUid: o.uid, tableId: o.tableId, ...(o.name ? { name: o.name } : {}) }
  );
}

/** "3:7,4:9" → { 3: 7, 4: 9 } (la combinación elegida de un combo). */
export function selectionFromVariant(variant: string): Record<number, number> | undefined {
  if (!variant) return undefined;
  const sel: Record<number, number> = {};
  for (const pair of variant.split(",")) {
    const [slot, option] = pair.split(":").map(Number);
    if (Number.isInteger(slot) && Number.isInteger(option)) sel[slot] = option;
  }
  return sel;
}

type CatalogProduct = Catalog["products"][number];

/** Igual que resolveCombo de lib/combos.ts, con el catálogo del aparato. */
export function resolveCombo(product: CatalogProduct, selection: Record<number, number> = {}) {
  const parts: LocalPart[] = [];
  let extra = 0;
  const keys: string[] = [];
  for (const slot of product.comboSlots) {
    if (slot.options.length === 0) continue;
    const chosen = slot.options.length === 1 ? slot.options[0] : slot.options.find((o) => o.id === selection[slot.id]);
    if (!chosen) return { error: `Elige ${slot.name.toLowerCase()}` } as const;
    parts.push({ productId: chosen.productId, quantity: slot.quantity, slotName: slot.name });
    extra += chosen.extraPrice;
    keys.push(`${slot.id}:${chosen.id}`);
  }
  if (parts.length === 0) return { error: "Este combo aún no tiene productos configurados" } as const;
  return { parts, extra, variant: keys.join(",") } as const;
}

function goesToKitchen(catalog: Catalog, productId: number) {
  const p = catalog.products.find((x) => x.id === productId);
  return !!p && !!catalog.categories.find((c) => c.id === p.categoryId)?.kitchen;
}

function kitchenAdd(catalog: Catalog, o: LocalOrder, productId: number, qty: number) {
  if (!goesToKitchen(catalog, productId)) return;
  const pending = o.kitchen.find((k) => k.productId === productId && k.status === "PENDING");
  if (pending) pending.quantity += qty;
  else o.kitchen.push({ productId, quantity: qty, status: "PENDING" });
}

function kitchenRemove(o: LocalOrder, productId: number, qty: number) {
  const pending = o.kitchen.find((k) => k.productId === productId && k.status === "PENDING");
  if (!pending) return;
  if (pending.quantity > qty) pending.quantity -= qty;
  else o.kitchen = o.kitchen.filter((k) => k !== pending);
}

function kitchenAddLine(catalog: Catalog, o: LocalOrder, line: Pick<LocalLine, "productId" | "parts">, qty = 1) {
  if (line.parts.length > 0) for (const p of line.parts) kitchenAdd(catalog, o, p.productId, p.quantity * qty);
  else kitchenAdd(catalog, o, line.productId, qty);
}

function kitchenRemoveLine(o: LocalOrder, line: Pick<LocalLine, "productId" | "parts">, qty = 1) {
  if (line.parts.length > 0) for (const p of line.parts) kitchenRemove(o, p.productId, p.quantity * qty);
  else kitchenRemove(o, line.productId, qty);
}

/**
 * Cuenta sin productos: la de mesa se cierra; la de para llevar se conserva (tiene el nombre del cliente)
 * salvo que ya tenga abonos, que entonces queda pagada (como settleEmptyOrder del servidor).
 */
function settleEmpty(s: LocalState, o: LocalOrder) {
  if (o.lines.length > 0 || (o.takeout && o.paid === 0)) return;
  s.orders = s.orders.filter((x) => x !== o);
}

function findLine(s: LocalState, lineId: number) {
  for (const o of s.orders) {
    const line = o.lines.find((l) => l.id === lineId);
    if (line) return { order: o, line };
  }
  return null;
}

export const openOrderOfTable = (s: LocalState, tableId: number) => s.orders.find((o) => o.tableId === tableId && !o.takeout);

// ---------------------------------------------------------------------------
// Operaciones (mismos nombres y reglas que lib/ops/order.ts)
// ---------------------------------------------------------------------------

export type Outcome<R extends object = object> = { error: string } | ({ state: LocalState; ops: QueuedOp[] } & R);

export function addItem(
  state: LocalState,
  ctx: OpCtx,
  input: { tableId: number; productId: number; orderId?: number; selection?: Record<number, number> }
): Outcome<{ orderId: number }> {
  const product = ctx.catalog.products.find((p) => p.id === input.productId);
  if (!product) return { error: "Producto no encontrado" };
  let parts: LocalPart[] = [];
  let price = product.price;
  let variant = "";
  if (product.isCombo) {
    const resolved = resolveCombo(product, input.selection);
    if ("error" in resolved) return { error: resolved.error ?? "Combo no válido" };
    parts = resolved.parts;
    price = product.price + resolved.extra;
    variant = resolved.variant;
  }
  if (!ctx.catalog.tables.some((t) => t.id === input.tableId)) return { error: "La mesa no existe." };

  const s = clone(state);
  const ops: QueuedOp[] = [];
  let order = input.orderId
    ? s.orders.find((o) => o.id === input.orderId && o.tableId === input.tableId)
    : openOrderOfTable(s, input.tableId);
  if (input.orderId && !order) return { error: "Este pedido ya fue cerrado." };
  if (!order) {
    order = newOrder(s, ctx, { tableId: input.tableId, takeout: false, name: null, phone: null });
    ops.push(openOp(ctx, order));
  }

  const existing = order.lines.find((l) => l.productId === product.id && l.price === price && l.variant === variant);
  if (existing) existing.quantity += 1;
  else order.lines.push({ id: nextLineId(s), productId: product.id, variant, price, quantity: 1, parts });
  kitchenAddLine(ctx.catalog, order, { productId: product.id, parts });

  ops.push(
    makeOp(ctx, "order.addItem", {
      orderUid: order.uid,
      productId: product.id,
      price,
      quantity: 1,
      ...(variant ? { selection: selectionFromVariant(variant) } : {}),
    })
  );
  return { state: s, ops, orderId: order.id };
}

export function incrementItem(state: LocalState, ctx: OpCtx, lineId: number): Outcome {
  const s = clone(state);
  const found = findLine(s, lineId);
  if (!found) return { state, ops: [] };
  found.line.quantity += 1;
  kitchenAddLine(ctx.catalog, found.order, found.line);
  const op = makeOp(ctx, "order.addItem", {
    orderUid: found.order.uid,
    productId: found.line.productId,
    price: found.line.price,
    quantity: 1,
    ...(found.line.variant ? { selection: selectionFromVariant(found.line.variant) } : {}),
  });
  return { state: s, ops: [op] };
}

export function removeOne(state: LocalState, ctx: OpCtx, lineId: number): Outcome {
  const s = clone(state);
  const found = findLine(s, lineId);
  if (!found) return { state, ops: [] };
  const { order, line } = found;
  if (line.quantity > 1) line.quantity -= 1;
  else order.lines = order.lines.filter((l) => l !== line);
  kitchenRemoveLine(order, line);
  settleEmpty(s, order);
  const op = makeOp(ctx, "order.removeItem", {
    orderUid: order.uid,
    productId: line.productId,
    variant: line.variant,
    price: line.price,
    quantity: 1,
  });
  return { state: s, ops: [op] };
}

export function clearOrder(state: LocalState, ctx: OpCtx, orderId: number): Outcome {
  const s = clone(state);
  const order = s.orders.find((o) => o.id === orderId);
  if (!order) return { state, ops: [] };
  order.lines = [];
  order.kitchen = order.kitchen.filter((k) => k.status !== "PENDING");
  settleEmpty(s, order);
  return { state: s, ops: [makeOp(ctx, "order.clear", { orderUid: order.uid })] };
}

export function setName(
  state: LocalState,
  ctx: OpCtx,
  input: { tableId: number; orderId: number | null; name: string; phone?: string | null }
): Outcome<{ orderId: number | null }> {
  const table = ctx.catalog.tables.find((t) => t.id === input.tableId);
  if (!table) return { error: "La mesa no existe." };
  const clean = cleanName(input.name);
  if (table.number === 0 && clean.length < 2) return { error: "Los pedidos para llevar necesitan el nombre del cliente." };

  const s = clone(state);
  const order = input.orderId ? s.orders.find((o) => o.id === input.orderId) : openOrderOfTable(s, input.tableId);
  if (order) {
    order.name = clean || null;
    if (input.phone !== undefined) order.phone = cleanPhone(input.phone);
    const payload: Record<string, unknown> = { orderUid: order.uid, name: clean };
    if (input.phone !== undefined) payload.phone = input.phone;
    return { state: s, ops: [makeOp(ctx, "order.setName", payload)], orderId: order.id };
  }
  if (!clean) return { state, ops: [], orderId: null };
  const created = newOrder(s, ctx, { tableId: input.tableId, takeout: false, name: clean, phone: null });
  return { state: s, ops: [openOp(ctx, created)], orderId: created.id };
}

export function createTakeout(
  state: LocalState,
  ctx: OpCtx,
  input: { name: string; phone?: string | null }
): Outcome<{ orderId: number; tableId: number }> {
  const clean = cleanName(input.name);
  if (clean.length < 2) return { error: "Escribe el nombre del cliente." };
  const counter = counterTableId(ctx.catalog);
  if (counter === null) return { error: "Este restaurante aún no tiene mostrador para llevar. Ábrelo con internet." };
  const s = clone(state);
  const order = newOrder(s, ctx, { tableId: counter, takeout: true, name: clean, phone: cleanPhone(input.phone) });
  return { state: s, ops: [openOp(ctx, order)], orderId: order.id, tableId: counter };
}

export function cancelTakeout(state: LocalState, ctx: OpCtx, orderId: number): Outcome {
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return { state, ops: [] };
  if (order.paid > 0) return { error: "El pedido ya tiene pagos registrados; no se puede cancelar." };
  const s = clone(state);
  s.orders = s.orders.filter((o) => o.id !== orderId);
  return { state: s, ops: [makeOp(ctx, "order.cancelTakeout", { orderUid: order.uid })] };
}

/** Lo que estaba listo de una cuenta se marca como entregado. */
export function markOrderServed(state: LocalState, ctx: OpCtx, orderId: number): Outcome {
  const s = clone(state);
  const order = s.orders.find((o) => o.id === orderId);
  if (!order || !order.kitchen.some((k) => k.status === "READY")) return { state, ops: [] };
  order.kitchen = mergeKitchen(order.kitchen.map((k) => (k.status === "READY" ? { ...k, status: "SERVED" as const } : k)));
  return { state: s, ops: [makeOp(ctx, "kitchen.orderServed", { orderUid: order.uid })] };
}

/** Todo lo listo de la mesa (puede ser de varias cuentas). */
export function markTableServed(state: LocalState, ctx: OpCtx, tableId: number): Outcome {
  let s = state;
  const ops: QueuedOp[] = [];
  for (const o of state.orders.filter((x) => x.tableId === tableId)) {
    const r = markOrderServed(s, ctx, o.id);
    if ("error" in r) return r;
    s = r.state;
    ops.push(...r.ops);
  }
  return { state: s, ops };
}

// ---------------------------------------------------------------------------
// Lecturas para armar las pantallas
// ---------------------------------------------------------------------------

export const orderTotal = (o: LocalOrder) => Math.round(o.lines.reduce((s, l) => s + l.price * l.quantity, 0) * 100) / 100;
export const orderUnits = (o: LocalOrder) => o.lines.reduce((s, l) => s + l.quantity, 0);

export function kitchenUnits(o: LocalOrder, status: KitchenStatus) {
  return o.kitchen.filter((k) => k.status === status).reduce((s, k) => s + k.quantity, 0);
}
