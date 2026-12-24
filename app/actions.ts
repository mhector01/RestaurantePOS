"use server";
import { paymentSplit } from "@/lib/payments";

import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { normalizeShape } from "@/lib/floor";
import { requireAdmin } from "@/lib/session";
import { planLimitProblem } from "@/lib/subscription";
import { deleteImage } from "@/lib/uploads";
import { currentRestaurantId, getRestaurant } from "@/lib/tenant";
import { managerFromPin, posUser } from "@/lib/pos-auth";
import type { RemovalLog } from "@/lib/ops/removals";
import { WAITER_COOKIE, signWaiterId, verifiedWaiterId } from "@/lib/waiter-session";
import { PIN_LIMIT, blockedMinutes, clearFailures, registerFailure } from "@/lib/rate-limit";
import { currentPinHash, pinWhere } from "@/lib/pin";
import type { ComboSelection } from "@/lib/combos";
import { normalizeTaxRate } from "@/lib/fiscal";
import type { TipInput } from "@/lib/tips";
import type { DiscountInput } from "@/lib/discounts";
import { OpError, runOp, type OpContext } from "@/lib/ops/db";
import * as kitchen from "@/lib/ops/kitchen";
import * as order from "@/lib/ops/order";
import { currentRegister } from "@/lib/cash-server";
import { charge, type ChargeInput, type InvoiceCustomer, type PayExtra } from "@/lib/ops/charge";

/** Las acciones del panel se pueden invocar directo por HTTP, así que validamos la sesión aquí también. */
/** Cookie "Secure" solo si la petición llegó por HTTPS (detrás del proxy de Coolify se ve en x-forwarded-proto). */
async function isHttps() {
  const h = await headers();
  const proto = h.get("x-forwarded-proto")?.split(",")[0]?.trim();
  return proto === "https";
}


function refreshTable(mesaId: number) {
  revalidatePath(`/mesa/${mesaId}`);
  revalidatePath("/");
  revalidatePath("/cocina");
  revalidatePath("/llevar", "layout");
}

// ---------------------------------------------------------------------------
// La lógica de comanda, cocina y cobro vive en lib/ops y corre en una transacción por operación.
// Aquí solo se lee la sesión del mesero, se llama a la operación y se refrescan las pantallas.
// ---------------------------------------------------------------------------

/** Mesero de esta sesión (cookie firmada). */
async function waiterContext(withName = false): Promise<OpContext> {
  const id = verifiedWaiterId((await cookies()).get(WAITER_COOKIE)?.value);
  const waiterId = id ? Number(id) : null;
  if (!withName || !waiterId) return { waiterId, waiterName: null };
  const user = await prisma.user.findUnique({ where: { id: waiterId }, select: { name: true } });
  return { waiterId, waiterName: user?.name ?? null };
}

function refreshKitchen() {
  revalidatePath("/cocina");
  revalidatePath("/");
  revalidatePath("/mesa/[id]", "page");
}

// ---------------------------------------------------------------------------
// COCINA
// ---------------------------------------------------------------------------

/** La cocina marca un plato como listo. */
export async function markKitchenItemReady(id: number) {
  await runOp((tx) => kitchen.markItemReady(tx, id));
  refreshKitchen();
}

/** La cocina marca todo lo pendiente de una comanda como listo. */
export async function markKitchenOrderReady(orderId: number) {
  await runOp((tx) => kitchen.markOrderReady(tx, orderId));
  refreshKitchen();
}

/** Deshace un "listo" marcado por error. */
export async function undoKitchenItem(id: number) {
  await runOp((tx) => kitchen.undoItem(tx, id));
  refreshKitchen();
}

/** El mesero confirma que ya llevó a la mesa lo que estaba listo. */
export async function markTableServed(tableId: number) {
  await runOp((tx) => kitchen.markTableServed(tx, tableId));
  refreshKitchen();
}

// ---------------------------------------------------------------------------
// COMANDA
// ---------------------------------------------------------------------------

/**
 * Agrega una unidad de un producto a la comanda de la mesa.
 * Si el producto ya está en la comanda, suma la cantidad en lugar de crear otra línea.
 */
export async function addProductToOrder(
  tableId: number,
  productId: number,
  orderId?: number,
  selection?: ComboSelection
) {
  const ctx = await waiterContext();
  const res = await runOp((tx) => order.addItem(tx, ctx, { tableId, productId, orderId, selection }));
  if ("error" in res) return { error: res.error };
  refreshTable(tableId);
  return { success: true };
}

/** Suma una unidad a una línea existente de la comanda. */
export async function incrementOrderItem(orderItemId: number, mesaId: number) {
  await runOp((tx) => order.incrementItem(tx, orderItemId, mesaId));
  refreshTable(mesaId);
}

/**
 * Permiso para quitar productos de una cuenta. Con el ajuste apagado cualquiera puede y no se registra.
 * Encendido, lo autoriza un encargado: con su propia sesión o poniendo su PIN.
 */
async function removalPermission(pin?: string): Promise<{ error: string } | { log?: RemovalLog }> {
  if (!(await getRestaurant())?.removalPin) return {};
  const session = await posUser();
  if (!session) return { error: "Entra con tu PIN primero" };
  if (session.role === "ADMIN") return { log: { userName: session.name, authorizedByName: session.name } };
  const m = await managerFromPin(pin);
  if ("error" in m) return { error: m.error ?? "PIN incorrecto" };
  return { log: { userName: session.name, authorizedByName: m.user.name } };
}

/** Resta una unidad de un producto. Si llega a cero, quita la línea. */
export async function removeProductFromOrder(orderItemId: number, mesaId: number, pin?: string) {
  const p = await removalPermission(pin);
  if ("error" in p) return { success: false, error: p.error };
  await runOp((tx) => order.removeOne(tx, orderItemId, mesaId, p.log));
  refreshTable(mesaId);
  return { success: true };
}

/** Quita una línea completa de la comanda (todas sus unidades). */
export async function deleteOrderItem(orderItemId: number, mesaId: number, pin?: string) {
  const p = await removalPermission(pin);
  if ("error" in p) return { success: false, error: p.error };
  await runOp((tx) => order.deleteLine(tx, orderItemId, mesaId, p.log));
  refreshTable(mesaId);
  return { success: true };
}

/** Vacía la comanda completa y libera la mesa. */
export async function clearOrder(orderId: number, mesaId: number, pin?: string) {
  const p = await removalPermission(pin);
  if ("error" in p) return { success: false, error: p.error };
  await runOp((tx) => order.clearOrder(tx, orderId, mesaId, p.log));
  refreshTable(mesaId);
  return { success: true };
}

// ---------------------------------------------------------------------------
// NOMBRE DE REFERENCIA Y PEDIDOS PARA LLEVAR
// ---------------------------------------------------------------------------

/**
 * Pone o cambia el nombre de referencia de la cuenta de una mesa.
 * Si la mesa aún no tiene cuenta abierta, la crea (vacía) para guardar el nombre.
 */
export async function setOrderName(tableId: number, orderId: number | null, name: string, phone?: string | null) {
  const ctx = await waiterContext();
  const res = await runOp((tx) => order.setName(tx, ctx, { tableId, orderId, name, phone }));
  if (!res.success) return { success: false, error: res.error };
  refreshTable(tableId);
  return { success: true, orderId: res.orderId };
}

/** Abre un pedido para llevar. El nombre del cliente es obligatorio para poder entregarlo. */
export async function createTakeoutOrder(name: string, phone?: string | null) {
  const ctx = await waiterContext();
  const res = await runOp((tx) => order.createTakeout(tx, ctx, { name, phone }));
  if (!res.success) return { success: false, error: res.error };
  refreshTable(res.tableId);
  return { success: true, orderId: res.orderId };
}

/** Cancela un pedido para llevar que aún no se ha cobrado. */
export async function cancelTakeoutOrder(orderId: number, pin?: string) {
  const p = await removalPermission(pin);
  if ("error" in p) return { success: false, error: p.error };
  const res = await runOp((tx) => order.cancelTakeout(tx, orderId, p.log));
  if (!res.success) return { success: false, error: res.error };
  if (res.tableId) refreshTable(res.tableId);
  return { success: true };
}

/** Marca como entregado (servido) lo que estaba listo de un pedido concreto. */
export async function markOrderServed(orderId: number) {
  await runOp((tx) => kitchen.markOrderServed(tx, orderId));
  refreshKitchen();
  revalidatePath("/llevar", "layout");
}

// ---------------------------------------------------------------------------
// COBROS
// ---------------------------------------------------------------------------

/** Corre el cobro completo en una transacción. Un error de validación vuelve como { error }. */
async function chargeAndRefresh(input: ChargeInput) {
  const ctx = { ...(await waiterContext(true)), registerId: (await currentRegister())?.id ?? null };
  try {
    const res = await runOp((tx) => charge(tx, ctx, input));
    refreshTable(input.mesaId);
    revalidatePath("/admin", "layout");
    return res;
  } catch (e) {
    if (e instanceof OpError) return { error: e.message };
    throw e;
  }
}

/**
 * Cobra solo las unidades seleccionadas (cuenta dividida).
 */
export async function processProductPayment(
  orderId: number,
  mesaId: number,
  itemsToPay: { id: number; quantity: number }[],
  method: string,
  customer?: InvoiceCustomer,
  discount?: DiscountInput | null,
  tip?: TipInput | null,
  extra?: PayExtra | null
) {
  return chargeAndRefresh({ orderId, mesaId, items: itemsToPay, method, customer, discount, tip, extra });
}

/**
 * Cobra todo lo pendiente de la cuenta y libera la mesa.
 */
export async function processFullPayment(
  orderId: number,
  mesaId: number,
  method: string,
  customer?: InvoiceCustomer,
  discount?: DiscountInput | null,
  tip?: TipInput | null,
  extra?: PayExtra | null
) {
  return chargeAndRefresh({ orderId, mesaId, items: null, method, customer, discount, tip, extra });
}

export async function getPaymentTicket(paymentId: number) {
  return await prisma.payment.findUnique({
    where: { id: paymentId },
    include: {
      order: { include: { items: { include: { product: true } }, table: true } },
    },
  });
}

export async function getDailySales() {
  await requireAdmin();
  const hoy = new Date();
  hoy.setHours(0, 0, 0, 0);

  const pagos = await prisma.payment.findMany({ where: { createdAt: { gte: hoy } } });

  const efectivo = pagos.reduce((s, p) => s + paymentSplit(p).cash, 0);
  const tarjeta = pagos.reduce((s, p) => s + paymentSplit(p).card, 0);
  const transferencia = pagos.reduce((s, p) => s + paymentSplit(p).transfer, 0);

  return {
    total: efectivo + tarjeta + transferencia,
    efectivo,
    tarjeta,
    transferencia,
    transacciones: pagos.length,
  };
}

// ---------------------------------------------------------------------------
// MENÚ (PRODUCTOS Y CATEGORÍAS)
// ---------------------------------------------------------------------------

export async function deleteProduct(id: number) {
  await requireAdmin();
  const inCombos = await prisma.comboOption.findMany({
    where: { productId: id },
    select: { slot: { select: { combo: { select: { name: true } } } } },
  });
  if (inCombos.length > 0) {
    const names = [...new Set(inCombos.map((o) => o.slot.combo.name))].join(", ");
    return { success: false, error: `Es parte de: ${names}. Quítalo de esos combos primero.` };
  }
  try {
    const deleted = await prisma.product.delete({ where: { id } });
    await deleteImage(await currentRestaurantId(), deleted.image);
    revalidatePath("/admin/productos");
    revalidatePath("/");
    return { success: true };
  } catch (error) {
    console.error("Error al borrar producto:", error);
    return {
      success: false,
      error: "No se puede eliminar porque ya aparece en ventas registradas.",
    };
  }
}

export async function createCategory(name: string) {
  await requireAdmin();
  const clean = name.trim();
  const existing = await prisma.category.findFirst({ where: { name: clean } });
  if (existing) return existing;
  const created = await prisma.category.create({ data: { name: clean } });
  revalidatePath("/admin/productos");
  return created;
}

export async function setCategoryKitchen(id: number, kitchen: boolean) {
  await requireAdmin();
  await prisma.category.update({ where: { id }, data: { kitchen } });
  revalidatePath("/admin/productos");
}

export async function deleteCategory(id: number) {
  await requireAdmin();
  const count = await prisma.product.count({ where: { categoryId: id } });
  if (count > 0) {
    return { success: false, error: "La categoría tiene productos. Muévelos o elimínalos primero." };
  }
  await prisma.category.delete({ where: { id } });
  revalidatePath("/admin/productos");
  return { success: true };
}

export async function saveProduct(
  id: number | null,
  name: string,
  price: number,
  categoryId: number,
  taxRate?: string
) {
  await requireAdmin();
  const data = {
    name: name.trim(),
    price,
    category: { connect: { id: categoryId } },
    ...(taxRate ? { taxRate: normalizeTaxRate(taxRate) } : {}),
  };
  const saved = id ? await prisma.product.update({ where: { id }, data }) : await prisma.product.create({ data });
  revalidatePath("/admin/productos");
  revalidatePath("/");
  return { id: saved.id };
}

// ---------------------------------------------------------------------------
// MESAS
// ---------------------------------------------------------------------------

/** Agrega N mesas nuevas, numeradas a continuación de la última. */
export async function addTables(count: number) {
  await requireAdmin();
  const n = Math.max(1, Math.min(50, Math.floor(count)));
  const last = await prisma.table.findFirst({ orderBy: { number: "desc" } });
  const start = Math.max(1, (last?.number ?? 0) + 1);
  const area = await prisma.area.findFirst({ orderBy: { position: "asc" } });
  for (let i = 0; i < n; i++) {
    await prisma.table.create({ data: { number: start + i, areaId: area?.id ?? null } });
  }
  revalidatePath("/admin/mesas");
  revalidatePath("/");
}

export async function deleteTable(id: number) {
  await requireAdmin();
  const table = await prisma.table.findUnique({ where: { id } });
  if (!table) return { success: false, error: "La mesa no existe." };
  if (table.status !== "FREE") {
    return { success: false, error: "La mesa tiene una cuenta abierta." };
  }
  const orders = await prisma.order.count({ where: { tableId: id } });
  if (orders > 0) {
    return { success: false, error: "La mesa ya tiene ventas registradas y no se puede eliminar." };
  }
  await prisma.table.delete({ where: { id } });
  revalidatePath("/admin/mesas");
  revalidatePath("/");
  return { success: true };
}

// ---------------------------------------------------------------------------
// PLANO DEL LOCAL (SALAS Y POSICIÓN DE MESAS)
// ---------------------------------------------------------------------------

function refreshFloor() {
  revalidatePath("/admin/mesas");
  revalidatePath("/");
}

export async function createArea(name: string) {
  await requireAdmin();
  const clean = name.trim().slice(0, 40);
  if (!clean) return { success: false, error: "Escribe un nombre para la sala." };
  const last = await prisma.area.findFirst({ orderBy: { position: "desc" } });
  const area = await prisma.area.create({ data: { name: clean, position: (last?.position ?? 0) + 1 } });
  refreshFloor();
  return { success: true, id: area.id };
}

export async function renameArea(id: number, name: string) {
  await requireAdmin();
  const clean = name.trim().slice(0, 40);
  if (!clean) return { success: false, error: "Escribe un nombre para la sala." };
  await prisma.area.update({ where: { id }, data: { name: clean } });
  refreshFloor();
  return { success: true };
}

export async function deleteArea(id: number) {
  await requireAdmin();
  const count = await prisma.table.count({ where: { areaId: id } });
  if (count > 0) return { success: false, error: "La sala tiene mesas. Elimínalas o muévelas primero." };
  await prisma.area.delete({ where: { id } });
  refreshFloor();
  return { success: true };
}

/** Crea una mesa en una sala con la forma elegida, numerada a continuación de la última. */
export async function addTableToArea(areaId: number, shape: string, seats: number, x: number, y: number) {
  await requireAdmin();
  const last = await prisma.table.findFirst({ orderBy: { number: "desc" } });
  const table = await prisma.table.create({
    data: {
      number: Math.max(1, (last?.number ?? 0) + 1),
      areaId,
      shape: normalizeShape(shape),
      seats: Math.max(1, Math.min(20, Math.round(seats))),
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y)),
    },
  });
  refreshFloor();
  return { success: true, id: table.id, number: table.number };
}

/** Guarda de una vez las posiciones de varias mesas (p. ej. las acomodadas automáticamente). */
export async function saveLayout(items: { id: number; x: number; y: number }[]) {
  await requireAdmin();
  await prisma.$transaction(
    items.map((i) =>
      prisma.table.update({
        where: { id: i.id },
        data: { x: Math.max(0, Math.round(i.x)), y: Math.max(0, Math.round(i.y)) },
      })
    )
  );
  refreshFloor();
}

export async function moveTable(id: number, x: number, y: number) {
  await requireAdmin();
  await prisma.table.update({ where: { id }, data: { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) } });
  refreshFloor();
}

export async function updateTable(
  id: number,
  data: { number?: number; shape?: string; seats?: number; areaId?: number }
) {
  await requireAdmin();
  if (data.number !== undefined) {
    const n = Math.round(data.number);
    if (!(n >= 1)) return { success: false, error: "El número de mesa debe ser 1 o más." };
    const clash = await prisma.table.findFirst({ where: { number: n } });
    if (clash && clash.id !== id) return { success: false, error: `Ya existe la mesa ${n}.` };
  }
  await prisma.table.update({
    where: { id },
    data: {
      number: data.number !== undefined ? Math.round(data.number) : undefined,
      shape: data.shape !== undefined ? normalizeShape(data.shape) : undefined,
      seats: data.seats !== undefined ? Math.max(1, Math.min(20, Math.round(data.seats))) : undefined,
      areaId: data.areaId,
    },
  });
  refreshFloor();
  return { success: true };
}

/** Habilita la venta de mostrador / para llevar (mesa virtual número 0). */
export async function enableCounter() {
  const exists = await prisma.table.findFirst({ where: { number: 0 } });
  if (!exists) await prisma.table.create({ data: { number: 0 } });
  revalidatePath("/");
  revalidatePath("/admin/mesas");
}

// ---------------------------------------------------------------------------
// ACCESO ADMINISTRADOR
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// PERSONAL (MESEROS)
// ---------------------------------------------------------------------------

/**
 * Mesero o encargado. El encargado (rol ADMIN) autoriza descuentos y cortesías con su PIN.
 * cashier: abre y cierra turnos de caja (undefined = no se cambia).
 */
export async function saveUser(id: number | null, name: string, pin: string, manager = false, cashier?: boolean) {
  await requireAdmin();
  if (!/^\d{4}$/.test(pin)) return { success: false, error: "El PIN debe tener 4 números" };
  const role = manager ? "ADMIN" : "WAITER";
  const clash = await prisma.user.findFirst({ where: await pinWhere(pin) });
  if (clash && clash.id !== id) {
    return { success: false, error: "Ese PIN ya lo usa otra persona." };
  }
  const pinHash = await currentPinHash(pin);
  if (id) {
    await prisma.user.update({ where: { id }, data: { name: name.trim(), pin, pinHash, role, canHandleCash: cashier } });
  } else {
    const limit = await planLimitProblem("waiters");
    if (limit) return { success: false, error: limit };
    await prisma.user.create({ data: { name: name.trim(), pin, pinHash, role, canHandleCash: cashier ?? false } });
  }
  revalidatePath("/admin/usuarios");
  return { success: true };
}

export async function deleteUser(id: number) {
  await requireAdmin();
  try {
    await prisma.user.delete({ where: { id } });
    revalidatePath("/admin/usuarios");
    return { success: true };
  } catch (error) {
    console.error("Error al borrar usuario:", error);
    return {
      success: false,
      error: "No se puede eliminar porque ya tiene ventas registradas.",
    };
  }
}

// --- LOGIN DE MESEROS (PIN PAD) ---
export async function loginWaiter(pin: string) {
  const h = await headers();
  const key = `pin:${h.get("host")}:${h.get("x-forwarded-for")?.split(",")[0]?.trim() || "local"}`;
  const wait = blockedMinutes(key);
  if (wait) return { error: `Demasiados intentos. Espera ${wait} min.` };
  const user = /^\d{4}$/.test(pin) ? await prisma.user.findFirst({ where: await pinWhere(pin) }) : null;
  if (!user) {
    registerFailure(key, PIN_LIMIT);
    return { error: "PIN incorrecto" };
  }
  clearFailures(key);

  const cookieStore = await cookies();
  cookieStore.set(WAITER_COOKIE, signWaiterId(user.id), {
    httpOnly: true,
    secure: await isHttps(),
    maxAge: 60 * 60 * 12,
  });

  revalidatePath("/");
  return { success: true, name: user.name };
}

export async function logoutWaiter() {
  const cookieStore = await cookies();
  cookieStore.delete(WAITER_COOKIE);
  revalidatePath("/");
}

// --- CIERRE DE CAJA ---
export async function closeRegister() {
  await requireAdmin();
  await prisma.$transaction([
    prisma.order.updateMany({ where: { status: "PAID" }, data: { status: "CLOSED" } }),
    // Los gastos pagados con efectivo de la caja quedan incluidos en este cierre
    prisma.expense.updateMany({ where: { method: "REGISTER", paid: true, registerClosed: false }, data: { registerClosed: true } }),
  ]);
  revalidatePath("/admin/reportes", "layout");
  revalidatePath("/admin/gastos");
  revalidatePath("/admin");
}
