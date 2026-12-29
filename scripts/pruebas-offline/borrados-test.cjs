// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/borrados-test.cjs
// Autorización para quitar productos (Restaurant.removalPin): registro de lo borrado en línea y desde un
// aparato sin conexión. Corre contra una base de PRUEBA con los datos de ejemplo (nunca la de producción).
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
  const { startPairing } = await jiti.import("@/lib/sync/device");
  const { runOp } = await jiti.import("@/lib/ops/db");
  const O = await jiti.import("@/lib/ops/order");
  const L = await jiti.import("@/lib/offline/local-ops");
  const pairRoute = await jiti.import("@/app/api/sync/pair/route");
  const snapRoute = await jiti.import("@/app/api/sync/snapshot/route");
  const pushRoute = await jiti.import("@/app/api/sync/push/route");
  const r1 = (fn) => runAsRestaurant(1, fn);
  const op = (fn) => r1(() => runOp(fn));
  const call = async (route, method, url, body, token) => {
    const res = await r1(() => route[method](new Request("http://pos.test" + url, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })));
    return { status: res.status, body: await res.json() };
  };
  const setPin = (removalPin) => db.restaurant.update({ where: { id: 1 }, data: { removalPin, offlineMode: true } });
  const rows = () => db.orderRemoval.findMany({ where: { restaurantId: 1 }, orderBy: { id: "asc" } });
  const reset = () => db.orderRemoval.deleteMany({ where: { restaurantId: 1 } });

  await setPin(false);
  await reset();
  const product = await db.product.findFirst({ where: { restaurantId: 1, name: "Baleada" } });
  const ana = await db.user.findFirst({ where: { restaurantId: 1, name: "Ana" } });
  const enc = await db.user.findFirst({ where: { restaurantId: 1, role: "ADMIN" } });
  const table = (await db.table.findFirst({ where: { restaurantId: 1, number: 51 } })) ?? (await db.table.create({ data: { restaurantId: 1, number: 51 } }));
  await db.order.updateMany({ where: { tableId: table.id, status: "OPEN" }, data: { status: "PAID" } });
  const ctx = { waiterId: ana.id };
  const log = { userName: ana.name, authorizedByName: enc.name };
  const add = (n) => op(async (tx) => { for (let i = 0; i < n; i++) await O.addItem(tx, ctx, { tableId: table.id, productId: product.id }); });
  const openOrder = () => db.order.findFirst({ where: { tableId: table.id, status: "OPEN" }, include: { items: true } });

  // 1. En línea
  await add(4);
  let o = await openOrder();
  await op((tx) => O.removeOne(tx, o.items[0].id, table.id));
  ok((await rows()).length === 0, "sin registro cuando el ajuste está apagado");
  await op((tx) => O.removeOne(tx, o.items[0].id, table.id, log));
  let r = await rows();
  ok(r.length === 1 && r[0].kind === "ITEM" && r[0].quantity === 1 && r[0].amount === product.price && r[0].place === "Mesa 51", "quitar 1 unidad queda anotado");
  ok(r[0].userName === "Ana" && r[0].authorizedByName === enc.name && !r[0].offline, "con quién lo quitó y quién autorizó");
  await op((tx) => O.clearOrder(tx, o.id, table.id, log));
  r = await rows();
  ok(r.length === 2 && r[1].kind === "CLEAR" && r[1].quantity === 2 && r[1].amount === product.price * 2, "vaciar anota lo que quedaba");
  ok(!(await openOrder()), "la cuenta vacía se borra y el registro queda");
  const tk = await op((tx) => O.createTakeout(tx, ctx, { name: "Rosa" }));
  await op((tx) => O.cancelTakeout(tx, tk.orderId, log));
  r = await rows();
  ok(r[2]?.kind === "CANCEL" && r[2].place === "Para llevar · Rosa" && r[2].quantity === 0, "cancelar un para llevar vacío queda anotado");

  // 2. Sin conexión
  await setPin(true);
  await reset();
  await add(4);
  o = await openOrder();
  const pairing = await r1(() => startPairing({ name: "Caja borrados", canInvoice: false }));
  const token = (await call(pairRoute, "POST", "/api/sync/pair", { code: pairing.code, uid: randomUUID() })).body.token;
  const snap = (await call(snapRoute, "GET", "/api/sync/snapshot", null, token)).body;
  ok(snap.catalog.rules.removalPin === true, "el ajuste llega al aparato");
  const at = new Date(Date.now() - 3600_000);
  const lctx = (waiterId) => ({ catalog: snap.catalog, waiterId, now: at });
  let state = L.stateFromSnapshot(snap, snap.catalog);
  const line = () => state.orders.find((x) => x.uid === o.uid).lines[0].id;
  const ops = [];
  const step = (out) => { state = out.state; ops.push(...out.ops); };
  step(L.removeOne(state, lctx(ana.id), line(), { authorizedById: enc.id, authorizedByName: enc.name }));
  step(L.removeOne(state, lctx(ana.id), line()));
  step(L.removeOne(state, lctx(ana.id), line(), { authorizedById: ana.id, authorizedByName: "Ana" }));
  step(L.clearOrder(state, lctx(enc.id), state.orders.find((x) => x.uid === o.uid).id));
  const send = () => call(pushRoute, "POST", "/api/sync/push", { ops }, token);
  const res = (await send()).body.results;
  ok(res.map((x) => x.status).join() === "APPLIED,CONFLICT,CONFLICT,APPLIED", `autorizado / sin PIN / PIN de mesero / encargado → ${res.map((x) => x.status).join()}`);
  r = await rows();
  ok(r.length === 4 && r.every((x) => x.offline && Math.abs(x.createdAt - at) < 1000), "los 4 quedan anotados con la hora del aparato");
  ok(r.map((x) => x.authorizedByName).join() === `${enc.name},,,${enc.name}`, "sin autorización válida no se inventa quién autorizó");
  await send();
  ok((await rows()).length === 4, "reenviar no duplica el registro");

  await setPin(false);
  console.log(fails ? `\n${fails} fallas` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
