// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/sync-test.cjs
// Prueba de punta a punta de /api/sync/* contra una base de PRUEBA (TEST_DATABASE_URL) con los datos de ejemplo.
const path = require("path");
const { randomUUID } = require("crypto");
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
  const { runOp } = await jiti.import("@/lib/ops/db");
  const { charge } = await jiti.import("@/lib/ops/charge");
  const pairRoute = await jiti.import("@/app/api/sync/pair/route");
  const snapRoute = await jiti.import("@/app/api/sync/snapshot/route");
  const pushRoute = await jiti.import("@/app/api/sync/push/route");
  const blockRoute = await jiti.import("@/app/api/sync/invoice-block/route");
  const R = (rid, fn) => runAsRestaurant(rid, fn);
  const req = (method, url, body, token) =>
    new Request("http://pos.test" + url, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  const call = async (rid, route, method, url, body, token) => {
    const res = await R(rid, () => route[method](req(method, url, body, token)));
    return { status: res.status, body: await res.json() };
  };
  const op = (type, payload, extra = {}) => ({ opId: randomUUID(), type, clientAt: new Date(Date.now() - 3600_000).toISOString(), payload, ...extra });
  const push = (token, ops) => call(1, pushRoute, "POST", "/api/sync/push", { ops }, token);

  // --- Preparación
  await db.restaurant.update({ where: { id: 1 }, data: { offlineMode: false } });
  await db.restaurant.update({ where: { id: 2 }, data: { offlineMode: false } });
  const product = await db.product.findFirst({ where: { restaurantId: 1, name: "Baleada" } });
  let table = await db.table.findFirst({ where: { restaurantId: 1, number: 8 } });
  if (!table) table = await db.table.create({ data: { restaurantId: 1, number: 8 } });
  await db.order.updateMany({ where: { tableId: table.id, status: "OPEN" }, data: { status: "PAID" } });
  const ana = await db.user.findFirst({ where: { restaurantId: 1, name: "Ana" } });
  const enc = await db.user.findFirst({ where: { restaurantId: 1, role: "ADMIN" } });

  // 1. Con el modo apagado nada funciona
  const off = await R(1, () => startPairing({ name: "Caja offline", canInvoice: true }));
  ok("error" in off, "modo apagado: no se puede emparejar (" + off.error + ")");
  await db.restaurant.update({ where: { id: 1 }, data: { offlineMode: true } });

  // 2. Emparejar
  const pairing = await R(1, () => startPairing({ name: "Caja offline", canInvoice: true }));
  ok(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(pairing.code), "código de emparejamiento " + pairing.code);
  const bad = await call(1, pairRoute, "POST", "/api/sync/pair", { code: "AAAA-BBBB", uid: randomUUID() });
  ok(bad.status === 400, "código equivocado rechazado");
  const devUid = randomUUID();
  const paired = await call(1, pairRoute, "POST", "/api/sync/pair", { code: pairing.code.toLowerCase(), uid: devUid });
  const token = paired.body.token;
  ok(paired.status === 200 && token?.startsWith("rdv_"), "aparato emparejado, recibe token");
  const again = await call(1, pairRoute, "POST", "/api/sync/pair", { code: pairing.code, uid: randomUUID() });
  ok(again.status === 400, "el código no sirve dos veces");
  const dev = await db.device.findUnique({ where: { id: paired.body.device.id } });
  ok(dev.tokenHash && dev.tokenHash !== token && !dev.pairingCodeHash, "se guarda solo el hash del token");

  // 3. Autenticación
  ok((await call(1, snapRoute, "GET", "/api/sync/snapshot")).status === 401, "sin token → 401");
  ok((await call(1, snapRoute, "GET", "/api/sync/snapshot", null, "rdv_falso")).status === 401, "token falso → 401");
  ok((await call(2, snapRoute, "GET", "/api/sync/snapshot", null, token)).status === 403, "otro restaurante con modo apagado → 403");
  await db.restaurant.update({ where: { id: 2 }, data: { offlineMode: true } });
  ok((await call(2, snapRoute, "GET", "/api/sync/snapshot", null, token)).status === 401, "token del restaurante 1 en el restaurante 2 → 401");
  await db.restaurant.update({ where: { id: 2 }, data: { offlineMode: false } });

  // 4. Snapshot
  const snap = await call(1, snapRoute, "GET", "/api/sync/snapshot", null, token);
  const c = snap.body.catalog;
  ok(snap.status === 200 && c.products.some((p) => p.id === product.id) && c.tables.some((t) => t.id === table.id), "snapshot con menú y mesas");
  ok(c.users.length >= 2 && c.users.every((u) => !("pin" in u) && u.pinHash), "meseros con hash del PIN y sin el PIN");
  ok(c.rules.pinKey?.length === 32, "incluye la llave para validar PIN sin conexión");
  ok(!JSON.stringify(c).includes('"pin":'), "el PIN no aparece en ninguna parte del snapshot");
  const snap2 = await call(1, snapRoute, "GET", "/api/sync/snapshot?version=" + snap.body.version, null, token);
  ok(snap2.body.catalog === null && snap2.body.version === snap.body.version, "misma versión → no reenvía el catálogo");
  await db.product.update({ where: { id: product.id }, data: { price: 36 } });
  const snap3 = await call(1, snapRoute, "GET", "/api/sync/snapshot?version=" + snap.body.version, null, token);
  ok(snap3.body.catalog !== null, "cambió un precio → manda el catálogo de nuevo");
  await db.product.update({ where: { id: product.id }, data: { price: 35 } });

  // 5. Bloque de facturas
  const rangeBefore = await db.invoiceRange.findFirst({ where: { restaurantId: 1 } });
  const blk = await call(1, blockRoute, "POST", "/api/sync/invoice-block", { size: 10 }, token);
  const b = blk.body.block;
  const rangeAfter = await db.invoiceRange.findFirst({ where: { restaurantId: 1 } });
  ok(blk.status === 200 && b.fromNumber === rangeBefore.nextNumber && b.toNumber === b.fromNumber + 9, `bloque ${b.fromNumber}–${b.toNumber}`);
  ok(rangeAfter.nextNumber === b.toNumber + 1, "el contador del servidor saltó el bloque");
  await call(1, blockRoute, "POST", "/api/sync/invoice-block", { size: 10 }, token);
  const third = await call(1, blockRoute, "POST", "/api/sync/invoice-block", { size: 10 }, token);
  ok(third.status === 409, "máximo 2 bloques activos: " + third.body.error);
  // Una factura en línea mientras tanto toma el siguiente número después de los bloques
  const onlineOrder = await db.order.create({ data: { restaurantId: 1, tableId: table.id } });
  await db.orderItem.create({ data: { restaurantId: 1, orderId: onlineOrder.id, productId: product.id, price: 35 } });
  const online = await R(1, () => runOp((tx) => charge(tx, { waiterId: null }, { orderId: onlineOrder.id, mesaId: table.id, method: "CASH" })));
  ok(online.invoice.number.endsWith(String(b.toNumber + 11).padStart(8, "0")), "factura en línea usa el número después de los bloques: " + online.invoice.number);

  // 6. Trabajo sin conexión: abrir cuenta, pedir, quitar, cobrar con factura del bloque
  const orderUid = randomUUID(), paymentUid = randomUUID();
  const batch = [
    op("order.open", { orderUid, tableId: table.id, name: "Familia Pérez", waiterId: ana.id }),
    op("order.addItem", { orderUid, productId: product.id, price: 35, quantity: 3, waiterId: ana.id }),
    op("order.removeItem", { orderUid, productId: product.id, variant: "", price: 35, quantity: 1 }),
    op("kitchen.orderReady", { orderUid }),
    op("payment.charge", {
      orderUid, paymentUid, method: "CASH", waiterId: ana.id,
      lines: [{ productId: product.id, variant: "", price: 35, quantity: 2 }],
      discount: { kind: "PERCENT", scope: "ORDER", value: 20 }, authorizedBy: enc.name,
      invoice: { blockId: b.id, sequence: b.fromNumber }, expectedAmount: 56,
    }),
  ];
  const r1 = await push(token, batch);
  ok(r1.status === 200 && r1.body.results.every((x) => x.status === "APPLIED") && !r1.body.retryFrom,
    "5 operaciones aplicadas: " + JSON.stringify(r1.body.results.map((x) => x.status + (x.error ? ":" + x.error : x.result?.reason ? ":" + x.result.reason : ""))));
  const ord = await db.order.findFirst({ where: { uid: orderUid }, include: { table: true, items: true } });
  ok(ord && ord.status === "PAID" && ord.deviceId === dev.id && ord.table.status === "FREE", "cuenta del aparato cobrada y mesa libre");
  ok(ord.createdAt.getTime() < Date.now() - 3000_000, "la cuenta lleva la hora del aparato, no la de llegada");
  const pay = await db.payment.findFirst({ where: { uid: paymentUid }, include: { invoices: true, discounts: true } });
  ok(pay && pay.amount === 56 && pay.deviceId === dev.id && pay.syncedAt, "pago de 56 (2×35 −20%) registrado con aparato y hora de llegada");
  const inv = pay.invoices[0];
  ok(inv && inv.offline && inv.blockId === b.id && inv.number.endsWith(String(b.fromNumber).padStart(8, "0")), "factura guardada con el número del bloque: " + inv?.number);
  ok(pay.discounts[0]?.authorizedBy === enc.name && pay.discounts[0]?.appliedBy === "Ana", "descuento autorizado por el encargado en el aparato");
  ok((await db.saleLine.findFirst({ where: { paymentId: pay.id } })).createdAt.getTime() < Date.now() - 3000_000, "la venta queda en la hora real del cobro");
  ok((await db.invoiceBlock.findUnique({ where: { id: b.id } })).lastUsed === b.fromNumber, "el bloque registra el último número usado");

  // 7. El mismo lote otra vez (el aparato no recibió la respuesta): nada se duplica
  const pBefore = await db.payment.count();
  const r2 = await push(token, batch);
  ok(r2.body.results.every((x, i) => x.status === r1.body.results[i].status) && (await db.payment.count()) === pBefore, "reenviar el lote no duplica nada");
  const r3 = await push(token, [op("payment.charge", { orderUid, paymentUid, method: "CASH", lines: [] })]);
  ok(r3.body.results[0].result?.duplicate === true && (await db.payment.count()) === pBefore, "mismo pago con otro opId → se reconoce como repetido");

  // 8. Conflicto: el aparato cobra una cuenta que ya se cobró en línea
  const o2 = randomUUID(), p2 = randomUUID();
  await push(token, [op("order.open", { orderUid: o2, tableId: table.id }), op("order.addItem", { orderUid: o2, productId: product.id, price: 35 })]);
  const srv = await db.order.findFirst({ where: { uid: o2 } });
  await R(1, () => runOp((tx) => charge(tx, { waiterId: null }, { orderId: srv.id, mesaId: table.id, method: "CARD" })));
  const r4 = await push(token, [op("payment.charge", { orderUid: o2, paymentUid: p2, method: "CASH", lines: [{ productId: product.id, variant: "", price: 35, quantity: 1 }], invoice: { blockId: b.id, sequence: b.fromNumber + 1 } })]);
  const p2row = await db.payment.findFirst({ where: { uid: p2 }, include: { invoices: true } });
  ok(r4.body.results[0].status === "CONFLICT" && p2row && p2row.invoices[0]?.offline, "cuenta ya cobrada → se guarda igual (con su factura) y queda en conflicto: " + r4.body.results[0].result?.reason);

  // 9. Abrir sin conexión una mesa que ya tiene cuenta en línea: se juntan
  const live = await db.order.create({ data: { restaurantId: 1, tableId: table.id } });
  const o3 = randomUUID();
  const r5 = await push(token, [op("order.open", { orderUid: o3, tableId: table.id }), op("order.addItem", { orderUid: o3, productId: product.id, price: 35 })]);
  const liveItems = await db.orderItem.count({ where: { orderId: live.id } });
  ok(r5.body.results[0].result?.merged && liveItems === 1 && (await db.order.count({ where: { tableId: table.id, status: "OPEN" } })) === 1, "se juntó con la cuenta abierta de la mesa (una sola cuenta)");

  // 10. Precio distinto al del menú: se respeta el del aparato y se marca
  const r6 = await push(token, [op("order.addItem", { orderUid: o3, productId: product.id, price: 30 })]);
  ok(r6.body.results[0].status === "CONFLICT" && (await db.orderItem.findFirst({ where: { orderId: live.id, price: 30 } })), "precio del aparato respetado y marcado para revisión");

  // 11. Rechazos
  const r7 = await push(token, [
    op("payment.charge", { orderUid: o3, paymentUid: randomUUID(), method: "CASH", lines: [{ productId: product.id, variant: "", price: 35, quantity: 1 }], invoice: { blockId: b.id, sequence: b.toNumber + 500 } }),
    op("payment.charge", { orderUid: o3, paymentUid: randomUUID(), method: "CASH", lines: [{ productId: product.id, variant: "", price: 35, quantity: 1 }], invoice: { blockId: b.id, sequence: b.fromNumber } }),
    op("order.fly", {}),
    { opId: "no-es-uuid", type: "order.open", clientAt: new Date().toISOString(), payload: {} },
  ]);
  const st = r7.body.results.map((x) => x.status);
  ok(st.every((s) => s === "REJECTED"), "rechaza: número fuera del bloque, número ya usado, tipo desconocido, opId malo → " + r7.body.results.map((x) => x.error).join(" | "));
  ok((await db.orderItem.count({ where: { orderId: live.id } })) === 2, "los cobros rechazados no tocaron la cuenta");
  ok((await db.syncOperation.count({ where: { deviceId: dev.id, status: "REJECTED" } })) === 3, "los rechazos quedan guardados para revisión");

  // 12. Dar de baja el aparato
  await R(1, () => revokeDevice(dev.id));
  ok((await call(1, snapRoute, "GET", "/api/sync/snapshot", null, token)).status === 401, "aparato dado de baja → 401");
  ok((await db.invoiceBlock.count({ where: { deviceId: dev.id, status: "ACTIVE" } })) === 0, "sus bloques quedan cerrados");

  await db.$disconnect();
  console.log(fails ? `\n${fails} FALLAS` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
