// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/ops-test.cjs
// Prueba lib/ops contra una base de PRUEBA (TEST_DATABASE_URL) con los datos de ejemplo. Uso: node ops-test.cjs <raíz del proyecto>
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
  const { runOp, OpError } = await jiti.import("@/lib/ops/db");
  const order = await jiti.import("@/lib/ops/order");
  const { charge } = await jiti.import("@/lib/ops/charge");

  // --- Preparación (restaurante 1): facturación activa, insumo con receta, mesa libre
  await db.fiscalSettings.upsert({ where: { id: 1 }, update: { enabled: true }, create: { id: 1, restaurantId: 1, enabled: true, legalName: "Prueba SA", rtn: "08011999123456" } }).catch(async () => {
    const f = await db.fiscalSettings.findFirst({ where: { restaurantId: 1 } });
    if (f) await db.fiscalSettings.update({ where: { id: f.id }, data: { enabled: true } });
    else await db.fiscalSettings.create({ data: { restaurantId: 1, enabled: true, legalName: "Prueba SA", rtn: "08011999123456" } });
  });
  const product = await db.product.findFirst({ where: { restaurantId: 1, name: "Baleada" } });
  let ing = await db.ingredient.findFirst({ where: { restaurantId: 1, name: "Tortilla" } });
  if (!ing) ing = await db.ingredient.create({ data: { restaurantId: 1, name: "Tortilla", stock: 100, cost: 2 } });
  await db.ingredient.update({ where: { id: ing.id }, data: { stock: 100 } });
  await db.recipeItem.upsert({ where: { productId_ingredientId: { productId: product.id, ingredientId: ing.id } }, update: { quantity: 1 }, create: { restaurantId: 1, productId: product.id, ingredientId: ing.id, quantity: 1 } });
  let table = await db.table.findFirst({ where: { restaurantId: 1, number: 7 } });
  if (!table) table = await db.table.create({ data: { restaurantId: 1, number: 7 } });
  const ana = await db.user.findFirst({ where: { restaurantId: 1, name: "Ana" } });
  const ctx = { waiterId: ana.id, waiterName: ana.name };
  const range = () => db.invoiceRange.findFirst({ where: { restaurantId: 1 } });
  const stock = async () => (await db.ingredient.findUnique({ where: { id: ing.id } })).stock;
  const r1 = (fn) => runAsRestaurant(1, fn);
  const tryCharge = (input) => r1(() => runOp((tx) => charge(tx, ctx, input))).catch((e) => (e instanceof OpError ? { error: e.message } : { crash: e.message }));

  // 1. Cinco "agregar" a la vez en una mesa vacía: una sola cuenta con 5 unidades
  await r1(() => Promise.all([1, 2, 3, 4, 5].map(() => runOp((tx) => order.addItem(tx, ctx, { tableId: table.id, productId: product.id })))));
  const open = await db.order.findMany({ where: { tableId: table.id, status: "OPEN" }, include: { items: true, kitchenItems: true } });
  ok(open.length === 1 && open[0].items[0]?.quantity === 5, `5 agregados en paralelo → ${open.length} cuenta(s), ${open[0]?.items[0]?.quantity} unidades`);
  ok(open[0].userId === ana.id && open[0].kitchenItems.reduce((s, k) => s + k.quantity, 0) === 5, "cuenta a nombre del mesero y 5 a cocina");
  const o = open[0];

  // 2. Cobro dividido: 2 unidades
  const n0 = (await range()).nextNumber, s0 = await stock();
  const split = await tryCharge({ orderId: o.id, mesaId: table.id, method: "CASH", items: [{ id: o.items[0].id, quantity: 2 }] });
  ok(!split.error && !split.crash && split.invoice?.number?.endsWith(String(n0).padStart(8, "0")), `cobro dividido con factura ${split.invoice?.number ?? JSON.stringify(split)}`);
  ok(split.remainingItems === 1 && (await db.orderItem.findFirst({ where: { orderId: o.id } })).quantity === 3, "quedan 3 unidades en la cuenta");
  ok((await stock()) === s0 - 2, "inventario descontó 2");
  ok((await db.saleLine.count({ where: { paymentId: split.id } })) === 1, "venta registrada para reportes");

  // 3. Pago mixto inválido: no escribe nada
  const pBefore = await db.payment.count();
  const bad = await tryCharge({ orderId: o.id, mesaId: table.id, method: "MIXED", extra: { cardAmount: 9999 } });
  ok(bad.error?.startsWith("En pago mixto") && (await db.payment.count()) === pBefore, "mixto inválido → error y nada guardado");

  // 4. Falla a mitad del cobro (número de factura repetido): se deshace TODO
  const rg = await range();
  await db.invoiceRange.update({ where: { id: rg.id }, data: { nextNumber: n0 } }); // ya usado por el cobro 2
  const s1 = await stock(), items1 = await db.orderItem.findFirst({ where: { orderId: o.id } });
  const boom = await tryCharge({ orderId: o.id, mesaId: table.id, method: "CASH" });
  const after = await db.order.findUnique({ where: { id: o.id } });
  ok(!!boom.crash, "factura duplicada hace fallar el cobro: " + String(boom.crash).split("\n").pop().slice(0, 70));
  ok((await db.payment.count()) === pBefore && (await stock()) === s1 && after.status === "OPEN"
     && (await db.orderItem.findFirst({ where: { orderId: o.id } })).quantity === items1.quantity
     && (await range()).nextNumber === n0, "nada quedó a medias (sin pago, inventario, cuenta ni contador cambiados)");
  await db.invoiceRange.update({ where: { id: rg.id }, data: { nextNumber: rg.nextNumber } });

  // 5. Dos cajas cobran la cuenta completa a la vez: solo una lo logra
  const both = await Promise.all([1, 2].map(() => tryCharge({ orderId: o.id, mesaId: table.id, method: "CARD", discount: { kind: "PERCENT", scope: "ORDER", value: 5 } })));
  const good = both.filter((b) => !b.error && !b.crash), refused = both.filter((b) => b.error === "Esta cuenta ya fue cobrada.");
  ok(good.length === 1 && refused.length === 1, `cobro doble en paralelo → ${good.length} cobrado, ${refused.length} rechazado ${JSON.stringify(both.map((b) => b.error || b.crash || "ok"))}`);
  const paid = await db.order.findUnique({ where: { id: o.id }, include: { table: true } });
  ok(paid.status === "PAID" && paid.table.status === "FREE", "cuenta pagada y mesa libre");
  const disc = await db.paymentDiscount.findFirst({ where: { paymentId: good[0]?.id } });
  ok(disc?.appliedBy === "Ana" && Math.abs(good[0].amount - 3 * 35 * 0.95) < 0.01, `descuento 5% registrado por Ana, cobrado ${good[0]?.amount}`);
  ok((await stock()) === s1 - 3, "inventario descontó las 3 restantes (una sola vez)");
  ok((await range()).nextNumber === rg.nextNumber + 1, "el contador de facturas avanzó una sola vez");

  // 6. Para llevar: crear, agregar y cancelar
  const tk = await r1(() => runOp((tx) => order.createTakeout(tx, ctx, { name: "Juan", phone: "9999-0000" })));
  await r1(() => runOp((tx) => order.addItem(tx, ctx, { tableId: tk.tableId, productId: product.id, orderId: tk.orderId })));
  const c = await r1(() => runOp((tx) => order.cancelTakeout(tx, tk.orderId)));
  ok(tk.success && c.success && !(await db.order.findUnique({ where: { id: tk.orderId } })), "para llevar: crear, agregar y cancelar");

  // 7. Otro restaurante no puede cobrar esta cuenta
  const foreign = await runAsRestaurant(2, () => runOp((tx) => charge(tx, { waiterId: null }, { orderId: o.id, mesaId: table.id, method: "CASH" }))).catch((e) => ({ error: e.message }));
  ok(foreign.error === "La cuenta no existe.", "restaurante 2 no ve la cuenta del 1");

  await db.$disconnect();
  console.log(fails ? `\n${fails} FALLAS` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
