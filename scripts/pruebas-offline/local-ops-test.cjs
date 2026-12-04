// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/local-ops-test.cjs
// Comprueba que la versión del aparato (lib/offline/local-ops.ts) deja las cuentas igual que el servidor:
// se hace una secuencia sin conexión en el aparato, se suben sus operaciones a /api/sync/push y el
// snapshot que manda el servidor después debe coincidir con el estado local.
// Corre contra una base de PRUEBA con los datos de ejemplo (nunca la de producción).
const path = require("path");
const root = process.argv[2] || path.resolve(__dirname, "../..");
if (!process.env.TEST_DATABASE_URL) { console.error("Falta TEST_DATABASE_URL (una base de PRUEBA, nunca la de producción)"); process.exit(1); }
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { createJiti } = require(require.resolve("jiti", { paths: [root] }));
const jiti = createJiti(path.join(root, "x.js"), {
  alias: { "@": root, "next/headers": path.join(__dirname, "mocks/next-headers.cjs") },
});
let fails = 0;
const ok = (c, m) => { console.log((c ? "OK   " : "FALLA") + " " + m); if (!c) fails++; };

(async () => {
  const { runAsRestaurant } = await jiti.import("@/lib/tenant");
  const { rootPrisma: db } = await jiti.import("@/lib/prisma-base");
  const { startPairing, revokeDevice } = await jiti.import("@/lib/sync/device");
  const L = await jiti.import("@/lib/offline/local-ops");
  const C = await jiti.import("@/lib/offline/local-charge");
  const blockRoute = await jiti.import("@/app/api/sync/invoice-block/route");
  const { hashPin } = await jiti.import("@/lib/pin");
  const pairRoute = await jiti.import("@/app/api/sync/pair/route");
  const snapRoute = await jiti.import("@/app/api/sync/snapshot/route");
  const pushRoute = await jiti.import("@/app/api/sync/push/route");
  const call = async (route, method, url, body, token) => {
    const req = new Request("http://pos.test" + url, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = await runAsRestaurant(1, () => route[method](req));
    return { status: res.status, body: await res.json() };
  };
  const RID = 1;

  // --- Preparación: modo encendido, mostrador, un combo de prueba y tres mesas libres
  await db.restaurant.update({ where: { id: RID }, data: { offlineMode: true } });
  const cat = await db.category.findFirst({ where: { restaurantId: RID, kitchen: true } });
  const baleada = await db.product.findFirst({ where: { restaurantId: RID, name: "Baleada" } });
  const pupusa =
    (await db.product.findFirst({ where: { restaurantId: RID, name: "Pupusa" } })) ??
    (await db.product.create({ data: { restaurantId: RID, name: "Pupusa", price: 25, categoryId: cat.id } }));
  if (!(await db.table.findFirst({ where: { restaurantId: RID, number: 0 } }))) await db.table.create({ data: { restaurantId: RID, number: 0 } });
  let combo = await db.product.findFirst({ where: { restaurantId: RID, name: "Combo prueba offline" } });
  if (!combo) {
    combo = await db.product.create({ data: { restaurantId: RID, name: "Combo prueba offline", price: 50, categoryId: cat.id, isCombo: true } });
    const slot = await db.comboSlot.create({ data: { restaurantId: RID, comboId: combo.id, name: "Plato", quantity: 2 } });
    await db.comboOption.create({ data: { restaurantId: RID, slotId: slot.id, productId: baleada.id, extraPrice: 0, position: 0 } });
    await db.comboOption.create({ data: { restaurantId: RID, slotId: slot.id, productId: pupusa.id, extraPrice: 5, position: 1 } });
  }
  const slots = await db.comboSlot.findMany({ where: { comboId: combo.id }, include: { options: { orderBy: { position: "asc" } } } });
  const tableNumbers = [41, 42, 43];
  const tables = [];
  for (const n of tableNumbers) {
    const t = (await db.table.findFirst({ where: { restaurantId: RID, number: n } })) ?? (await db.table.create({ data: { restaurantId: RID, number: n } }));
    await db.order.updateMany({ where: { tableId: t.id, status: "OPEN" }, data: { status: "PAID" } });
    tables.push(t);
  }
  const [T, U, V] = tables;
  const ana = await db.user.findFirst({ where: { restaurantId: RID, name: "Ana" } });

  // Una cuenta abierta en línea en U (2 baleadas, una ya lista en cocina)
  const uOrder = await db.order.create({ data: { restaurantId: RID, tableId: U.id, userId: ana.id } });
  await db.orderItem.create({ data: { restaurantId: RID, orderId: uOrder.id, productId: baleada.id, price: baleada.price, quantity: 2 } });
  await db.kitchenItem.create({ data: { restaurantId: RID, orderId: uOrder.id, productId: baleada.id, quantity: 1, status: "READY", readyAt: new Date() } });
  await db.kitchenItem.create({ data: { restaurantId: RID, orderId: uOrder.id, productId: baleada.id, quantity: 1 } });

  // --- Emparejar y bajar el snapshot
  const pairing = await runAsRestaurant(RID, () => startPairing({ name: "Caja prueba local-ops", canInvoice: true }));
  const paired = await call(pairRoute, "POST", "/api/sync/pair", { code: pairing.code, uid: crypto.randomUUID() });
  const token = paired.body.token;
  ok(!!token, "aparato emparejado");
  // Facturación encendida con un rango vigente (de los datos de ejemplo) y un bloque para el aparato
  const fiscalOn = (await db.fiscalSettings.findFirst({ where: { restaurantId: RID } }))?.enabled;
  const blk = await call(blockRoute, "POST", "/api/sync/invoice-block", { size: 20 }, token);
  ok(!fiscalOn || blk.status === 200, "bloque de facturas para el aparato" + (fiscalOn ? "" : " (facturación apagada: sin factura)"));
  const snap = (await call(snapRoute, "GET", "/api/sync/snapshot", null, token)).body;
  const catalog = snap.catalog;
  let state = L.stateFromSnapshot(snap, catalog);
  const ops = [];
  const ctx = { catalog, waiterId: ana.id };
  const step = (r, label) => {
    if ("error" in r) { ok(false, label + ": " + r.error); return r; }
    state = r.state;
    ops.push(...r.ops);
    return r;
  };
  const lineOf = (orderId, productId, variant = "") =>
    state.orders.find((o) => o.id === orderId).lines.find((l) => l.productId === productId && l.variant === variant);

  // --- Secuencia sin conexión
  // Mesa T: dos baleadas, un combo con pupusas (recargo), sumar un combo, quitar una baleada, nombre
  const a1 = step(L.addItem(state, ctx, { tableId: T.id, productId: baleada.id }), "agregar baleada");
  step(L.addItem(state, ctx, { tableId: T.id, productId: baleada.id }), "agregar otra baleada");
  const comboSel = { [slots[0].id]: slots[0].options[1].id };
  const noSel = L.addItem(state, ctx, { tableId: T.id, productId: combo.id });
  ok("error" in noSel, "combo sin elegir: " + noSel.error);
  step(L.addItem(state, ctx, { tableId: T.id, productId: combo.id, selection: comboSel }), "agregar combo");
  const comboLine = lineOf(a1.orderId, combo.id, `${slots[0].id}:${slots[0].options[1].id}`);
  ok(comboLine && comboLine.price === combo.price + 5, "precio del combo con recargo: " + comboLine?.price);
  step(L.incrementItem(state, ctx, comboLine.id), "sumar combo");
  step(L.removeOne(state, ctx, lineOf(a1.orderId, baleada.id).id), "quitar baleada");
  step(L.setName(state, ctx, { tableId: T.id, orderId: a1.orderId, name: "  Familia   López " }), "nombre");

  // Mesa U (abierta en línea): una pupusa, quitar una baleada y marcar servido lo listo
  const uLocal = state.orders.find((o) => o.uid === uOrder.uid);
  ok(!!uLocal && L.kitchenUnits(uLocal, "READY") === 1, "la cuenta en línea llega al aparato con lo listo de cocina");
  step(L.addItem(state, ctx, { tableId: U.id, productId: pupusa.id }), "pupusa en U");
  step(L.removeOne(state, ctx, lineOf(uOrder.id, baleada.id).id), "quitar baleada en U");
  step(L.markTableServed(state, ctx, U.id), "servido en U");

  // Mesa V: pedir y vaciar (la mesa queda libre)
  const v1 = step(L.addItem(state, ctx, { tableId: V.id, productId: pupusa.id }), "pupusa en V");
  step(L.clearOrder(state, ctx, v1.orderId), "vaciar V");
  ok(!L.openOrderOfTable(state, V.id), "V queda libre");

  // Para llevar: uno con pedido y teléfono, otro cancelado, uno sin nombre (rechazado)
  ok("error" in L.createTakeout(state, ctx, { name: "x" }), "para llevar sin nombre: rechazado");
  const tk = step(L.createTakeout(state, ctx, { name: "Carlos", phone: "9999-0000" }), "para llevar");
  step(L.addItem(state, ctx, { tableId: tk.tableId, productId: baleada.id, orderId: tk.orderId }), "baleada para llevar");
  step(L.setName(state, ctx, { tableId: tk.tableId, orderId: tk.orderId, name: "Carlos M", phone: "3333-1111" }), "cambiar nombre y teléfono");
  const tk2 = step(L.createTakeout(state, ctx, { name: "Se arrepintió" }), "otro para llevar");
  step(L.cancelTakeout(state, ctx, tk2.orderId), "cancelar para llevar");
  // --- Cobros sin conexión
  const restaurant = await db.restaurant.findUnique({ where: { id: RID } });
  const enc = await db.user.findFirst({ where: { restaurantId: RID, role: "ADMIN" } });
  const encPin = enc.pin; // datos de prueba: el PIN todavía está en la columna vieja
  const payments = [];
  const fiscalCtx = () => ({
    canInvoice: true,
    blocks: snap.invoiceBlocks,
    usedByBlock: payments.reduce((m, p) => (p.usedInvoice ? { ...m, [p.usedInvoice.blockId]: Math.max(m[p.usedInvoice.blockId] ?? 0, p.usedInvoice.sequence) } : m), {}),
    hashPin: async (pin) => hashPin(restaurant.pinKey, pin),
  });
  const pay = async (req, label) => {
    const r = await C.chargeLocal(state, ctx, fiscalCtx(), req);
    if ("error" in r) { ok(false, label + ": " + r.error); return null; }
    state = r.state; ops.push(...r.ops); payments.push(r.payment);
    return r.payment;
  };
  // Mesa U: dividida, una pupusa con 5 % (sin PIN) en efectivo
  const uO = () => state.orders.find((o) => o.uid === uOrder.uid);
  const pupLine = uO().lines.find((l) => l.productId === pupusa.id);
  const p1 = await pay({ orderId: uOrder.id, items: [{ id: pupLine.id, quantity: 1 }], method: "CASH", discount: { kind: "PERCENT", scope: "ORDER", value: 5 } }, "cobro dividido");
  ok(p1 && p1.remainingItems === 1 && uO().paid === p1.amount, "cobro dividido: queda una línea y se anota lo abonado");
  // Cortesía sin PIN: rechazada; con PIN equivocado: rechazada
  const bad1 = await C.chargeLocal(state, ctx, fiscalCtx(), { orderId: uOrder.id, items: null, method: "CASH", discount: { kind: "COURTESY", scope: "ORDER", reason: "Cumpleaños" } });
  const bad2 = await C.chargeLocal(state, ctx, fiscalCtx(), { orderId: uOrder.id, items: null, method: "CASH", discount: { kind: "COURTESY", scope: "ORDER", reason: "Cumpleaños", managerPin: "0000" } });
  ok("error" in bad1 && "error" in bad2, "cortesía sin PIN o con PIN equivocado: rechazada (" + bad2.error + ")");
  // Resto de U: 20 % por producto con PIN del encargado, propina 10 %, tarjeta, con RTN
  const p2 = await pay({
    orderId: uOrder.id, items: null, method: "CARD",
    customer: { rtn: "08011999123456", name: "Empresa de Prueba" },
    discount: { kind: "PERCENT", scope: "ITEM", itemId: uO().lines[0].id, value: 20, managerPin: encPin, reason: "Cliente frecuente" },
    tip: { percent: 10 },
  }, "cobro con descuento autorizado");
  ok(p2 && p2.remainingItems === 0 && !uO(), "cuenta U saldada en el aparato");
  // Mesa T: mixto (tarjeta + efectivo), sin descuento
  const tTotal = L.orderTotal(state.orders.find((o) => o.id === a1.orderId));
  const p3 = await pay({ orderId: a1.orderId, items: null, method: "MIXED", extra: { cardAmount: 50, mixedWith: "CARD" } }, "cobro mixto");
  ok(p3 && p3.amount === tTotal, "cobro mixto por el total de la mesa");
  if (fiscalOn) {
    const seqs = payments.map((p) => p.usedInvoice?.sequence);
    ok(seqs.every((x, i) => x && (i === 0 || x === seqs[i - 1] + 1)), "facturas con números seguidos del bloque: " + payments.map((p) => p.invoice?.number).join(", "));
  }

  ok(ops.every((o) => o.payload.waiterId === ana.id), "todas las operaciones llevan al mesero");
  ok(!JSON.stringify(ops).includes('"managerPin"'), "el PIN del encargado no viaja al servidor");

  // --- Subir
  const pushed = await call(pushRoute, "POST", "/api/sync/push", { ops }, token);
  const statuses = pushed.body.results.map((r) => r.status);
  ok(pushed.status === 200 && statuses.length === ops.length && statuses.every((s) => s === "APPLIED"),
    `${ops.length} operaciones aplicadas` + (statuses.every((s) => s === "APPLIED") ? "" : ": " + JSON.stringify(pushed.body.results.filter((r) => r.status !== "APPLIED"))));

  // --- Comparar con el servidor
  const after = (await call(snapRoute, "GET", "/api/sync/snapshot?version=" + snap.version, null, token)).body;
  const server = L.stateFromSnapshot(after, catalog);
  const norm = (s) =>
    s.orders
      .map((o) => ({
        uid: o.uid,
        tableId: o.tableId,
        takeout: o.takeout,
        name: o.name,
        phone: o.phone,
        userId: o.userId,
        paid: o.paid,
        lines: o.lines.map((l) => `${l.productId}|${l.variant}|${l.price}|${l.quantity}|${l.parts.map((p) => p.productId + "x" + p.quantity).join("+")}`).sort(),
        kitchen: o.kitchen.map((k) => `${k.productId}|${k.status}|${k.quantity}`).sort(),
      }))
      .sort((a, b) => a.uid.localeCompare(b.uid));
  const mine = norm(state), theirs = norm(server);
  ok(mine.length === theirs.length, `mismas cuentas abiertas (${mine.length} / ${theirs.length})`);
  for (const m of mine) {
    const t = theirs.find((x) => x.uid === m.uid);
    const same = t && JSON.stringify(m) === JSON.stringify(t);
    const label = m.takeout ? `para llevar ${m.name}` : `mesa ${tables.find((x) => x.id === m.tableId)?.number ?? m.tableId}`;
    if (!same && t) { console.log("  aparato:", JSON.stringify(m)); console.log("  servidor:", JSON.stringify(t)); }
    if (!tables.some((x) => x.id === m.tableId) && !m.takeout) { if (!same) ok(false, label + " igual en los dos"); continue; }
    ok(!!same, label + " igual en el aparato y en el servidor");
  }
  ok(!theirs.some((o) => o.tableId === V.id), "V también quedó libre en el servidor");
  ok(!theirs.some((o) => o.uid === uOrder.uid || o.tableId === T.id), "U y T quedaron cobradas en el servidor");
  // Cada cobro: mismo monto, propina, descuento y factura que calculó el aparato
  for (const [i, p] of payments.entries()) {
    const sp = await db.payment.findFirst({ where: { uid: p.uid }, include: { invoices: true } });
    const inv = sp?.invoices?.[0];
    const same = sp && Math.abs(sp.amount - p.amount) < 0.005 && Math.abs(sp.tip - p.tip) < 0.005 && sp.method === p.method &&
      Math.abs(sp.discount - (p.discountInfo?.amount ?? 0)) < 0.005 && Math.abs((sp.cardAmount ?? 0) - (p.cardAmount ?? 0)) < 0.005;
    ok(!!same, `cobro ${i + 1}: ${p.amount} + propina ${p.tip} igual en el servidor` + (same ? "" : " → " + JSON.stringify({ amount: sp?.amount, tip: sp?.tip, discount: sp?.discount, method: sp?.method })));
    if (p.invoice) {
      const keys = ["number", "total", "taxable15", "isv15", "taxable18", "isv18", "exempt", "discount", "customerName", "customerRtn"];
      const diff = keys.filter((k) => (typeof p.invoice[k] === "number" ? Math.abs(p.invoice[k] - inv?.[k]) >= 0.005 : p.invoice[k] !== inv?.[k]));
      ok(inv && diff.length === 0, `factura ${p.invoice.number} igual en el servidor` + (diff.length ? " → difiere: " + diff.map((k) => `${k} ${p.invoice[k]}/${inv?.[k]}`).join(", ") : ""));
      ok(inv?.offline === true, "la factura queda marcada como emitida sin conexión");
    }
  }
  const disc = await db.paymentDiscount.findFirst({ where: { payment: { uid: payments[1]?.uid } } });
  ok(disc?.authorizedBy === enc.name, "el descuento queda autorizado por " + enc.name);
  const tkServer = await db.order.findFirst({ where: { uid: state.orders.find((o) => o.id === tk.orderId).uid } });
  ok(tkServer?.name === "Carlos M" && tkServer.phone === "3333-1111", "para llevar con nombre y teléfono nuevos");

  // Reenviar el mismo lote no duplica nada
  const again = await call(pushRoute, "POST", "/api/sync/push", { ops }, token);
  const after2 = (await call(snapRoute, "GET", "/api/sync/snapshot?version=" + snap.version, null, token)).body;
  ok(again.body.results.every((r) => r.status === "APPLIED") && JSON.stringify(norm(L.stateFromSnapshot(after2, catalog))) === JSON.stringify(theirs),
    "reenviar el lote no cambia nada");

  // --- Limpieza
  await runAsRestaurant(RID, () => revokeDevice(paired.body.device.id));
  for (const t of tables) await db.order.updateMany({ where: { tableId: t.id, status: "OPEN" }, data: { status: "PAID" } });
  await db.order.updateMany({ where: { uid: tkServer.uid }, data: { status: "PAID" } });

  await db.$disconnect();
  console.log(fails ? `\n${fails} FALLAS` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
