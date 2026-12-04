// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/turnos-test.cjs
// Turnos de caja: el cobro queda en el turno abierto de la caja; sin turno abierto no se cobra en línea;
// un cobro de aparato conserva su turno original o se registra para revisión. Usa una base de PRUEBA.
/* eslint-disable @typescript-eslint/no-require-imports -- Harness CommonJS para Jiti. */
const path = require("path");
const { randomUUID } = require("node:crypto");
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
  const { shiftSummary } = await jiti.import("@/lib/shift-summary");
  const { sha256 } = await jiti.import("@/lib/sync/device");
  const snapshotRoute = await jiti.import("@/app/api/sync/snapshot/route");
  const pushRoute = await jiti.import("@/app/api/sync/push/route");
  const { stateFromSnapshot } = await jiti.import("@/lib/offline/local-ops");
  const { chargeLocal } = await jiti.import("@/lib/offline/local-charge");
  const r1 = (fn) => runAsRestaurant(1, fn);

  // --- Preparación: producto, mesa, caja con turnos encendidos
  const { shiftsEnabled: prevShifts, offlineMode } = await db.restaurant.findUniqueOrThrow({ where: { id: 1 } });
  let cat = await db.category.findFirst({ where: { restaurantId: 1 } });
  if (!cat) cat = await db.category.create({ data: { restaurantId: 1, name: "Pruebas turnos" } });
  const product = await db.product.create({ data: { restaurantId: 1, name: `Prueba turno ${Date.now()}`, price: 100, categoryId: cat.id } });
  const table = await db.table.create({ data: { restaurantId: 1, number: 900 + Math.floor(Math.random() * 90) } });
  const register = await db.cashRegister.create({ data: { restaurantId: 1, name: `Caja prueba ${Date.now()}` } });
  await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: true, offlineMode: true } });

  const newOrder = async () => {
    await r1(() => runOp((tx) => order.addItem(tx, { waiterId: null }, { tableId: table.id, productId: product.id })));
    return db.order.findFirst({ where: { tableId: table.id, status: "OPEN" } });
  };
  const tryCharge = (ctx, input) =>
    r1(() => runOp((tx) => charge(tx, ctx, input))).catch((e) => (e instanceof OpError ? { error: e.message } : { crash: e.message }));

  let openNow = []; // Turnos abiertos que la prueba pausa un momento (se reabren al final)
  try {
    // 1. Sin caja elegida: no se cobra
    let o = await newOrder();
    let r = await tryCharge({ waiterId: null, registerId: null }, { orderId: o.id, mesaId: table.id, method: "CASH" });
    ok(r.error?.startsWith("Elige en qué caja"), "sin caja elegida no se cobra");

    // 2. Caja sin turno abierto: no se cobra y la cuenta sigue abierta
    r = await tryCharge({ waiterId: null, registerId: register.id }, { orderId: o.id, mesaId: table.id, method: "CASH" });
    ok(r.error?.startsWith("Esta caja no tiene turno abierto"), "sin turno abierto no se cobra");
    ok((await db.order.findUnique({ where: { id: o.id } })).status === "OPEN", "la cuenta sigue abierta");

    // 3. Con turno abierto: el pago queda en ese turno
    const shift = await db.cashShift.create({ data: { restaurantId: 1, registerId: register.id, openingCash: 500, openedByName: "Prueba" } });
    r = await tryCharge({ waiterId: null, registerId: register.id }, { orderId: o.id, mesaId: table.id, method: "CASH" });
    ok(!r.error && !r.crash, "con turno abierto se cobra " + JSON.stringify(r.error ?? r.crash ?? ""));
    const pay = await db.payment.findFirst({ where: { orderId: o.id } });
    ok(pay?.shiftId === shift.id, "el pago quedó en el turno abierto");

    // 4. Cobro de aparato sin turno abierto: se registra igual, sin turno
    await db.cashShift.update({ where: { id: shift.id }, data: { status: "CLOSED", closedAt: new Date() } });
    const token = `rdv_${randomUUID()}`;
    const device = await db.device.create({ data: {
      restaurantId: 1, name: "Caja prueba turnos", registerId: register.id, tokenHash: sha256(token),
    } });
    const request = async (handler, url, ops) => {
      const res = await r1(() => handler(new Request(`http://pos.test/api/sync/${url}`, {
        method: ops ? "POST" : "GET",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: ops ? JSON.stringify({ ops }) : undefined,
      })));
      if (!res.ok) throw new Error(`sync/${url}: HTTP ${res.status}`);
      return res.json();
    };
    o = await newOrder();
    const item = await db.orderItem.findFirst({ where: { orderId: o.id } });
    r = await tryCharge(
      { waiterId: null },
      {
        orderId: o.id, mesaId: table.id, method: "CASH",
        device: { deviceId: device.id, at: new Date(), paymentUid: randomUUID(), lines: [{ productId: product.id, variant: "", price: item.price, quantity: item.quantity }] },
      }
    );
    ok(!r.error && !r.crash, "cobro de aparato sin turno se registra " + JSON.stringify(r.error ?? r.crash ?? ""));
    const devPay = await db.payment.findFirst({ where: { orderId: o.id } });
    ok(devPay && devPay.shiftId === null, "cobro de aparato sin turno queda sin turno");

    // 5. Gastos del panel con efectivo de la caja (syncExpenseMovement)
    const { syncExpenseMovement } = await jiti.import("@/lib/cash-movements");
    const sync = (id, by = "Dueño") =>
      r1(() => runOp(async (tx) => syncExpenseMovement(tx, await tx.expense.findUniqueOrThrow({ where: { id } }), by))).catch((e) =>
        e instanceof OpError ? { error: e.message } : { crash: e.message }
      );
    const exp = await db.expense.create({
      data: { restaurantId: 1, date: new Date(), category: "OTHER", description: "Hielo", total: 80, exempt: 80, method: "REGISTER", paid: true },
    });
    // Sin turno abierto en ninguna caja: no se puede
    openNow = await db.cashShift.findMany({ where: { restaurantId: 1, status: "OPEN" } });
    await db.cashShift.updateMany({ where: { id: { in: openNow.map((s) => s.id) } }, data: { status: "PAUSED_TEST" } });
    r = await sync(exp.id);
    ok(r?.error?.startsWith("No hay turno de caja abierto"), "gasto de caja sin turno abierto se rechaza");
    // Con un turno abierto: queda en él con su movimiento
    const shift2 = await db.cashShift.create({ data: { restaurantId: 1, registerId: register.id, openingCash: 0, openedByName: "Prueba" } });
    r = await sync(exp.id);
    let mv = await db.cashMovement.findFirst({ where: { expenseId: exp.id, status: "ACTIVE" } });
    ok(!r?.error && mv?.shiftId === shift2.id && mv.amount === 80, "gasto de caja queda en el turno con su movimiento");
    ok((await db.expense.findUnique({ where: { id: exp.id } })).shiftId === shift2.id, "el gasto guarda su turno");
    // Cambia el monto: el movimiento también
    await db.expense.update({ where: { id: exp.id }, data: { total: 95, exempt: 95 } });
    await sync(exp.id);
    mv = await db.cashMovement.findFirst({ where: { expenseId: exp.id, status: "ACTIVE" } });
    ok(mv?.amount === 95, "editar el monto actualiza el movimiento");
    ok((await db.cashMovement.count({ where: { expenseId: exp.id } })) === 1, "no se duplica el movimiento");
    // Se anula el gasto: el movimiento se anula
    await db.expense.update({ where: { id: exp.id }, data: { status: "VOID" } });
    await sync(exp.id);
    ok((await db.cashMovement.count({ where: { expenseId: exp.id, status: "ACTIVE" } })) === 0, "anular el gasto anula su movimiento");
    await db.cashShift.update({ where: { id: shift2.id }, data: { status: "CLOSED", closedAt: new Date() } });

    // 6. Resumen del turno: efectivo esperado = fondo + ventas y propinas en efectivo + entradas − salidas
    const shift3 = await db.cashShift.create({ data: { restaurantId: 1, registerId: register.id, openingCash: 500, openedByName: "Prueba" } });
    const o3 = await db.order.create({ data: { restaurantId: 1, tableId: table.id, status: "PAID" } });
    const pay3 = (data) => db.payment.create({ data: { restaurantId: 1, orderId: o3.id, shiftId: shift3.id, ...data } });
    await pay3({ amount: 200, tip: 20, method: "CASH" }); // efectivo 200 + propina 20
    await pay3({ amount: 300, tip: 0, method: "CARD" }); // tarjeta
    await pay3({ amount: 100, tip: 0, method: "TRANSFER" }); // transferencia
    await pay3({ amount: 150, tip: 0, method: "MIXED", cardAmount: 50, mixedWith: "CARD" }); // 100 efectivo + 50 tarjeta
    const mv3 = (type, amount, status = "ACTIVE") => db.cashMovement.create({ data: { restaurantId: 1, shiftId: shift3.id, type, amount, reason: "prueba", userName: "Prueba", status } });
    await mv3("WITHDRAWAL", 100);
    await mv3("EXPENSE", 40);
    await mv3("DEPOSIT", 60);
    await mv3("TIP_PAYOUT", 20);
    await mv3("WITHDRAWAL", 999, "VOID"); // anulado: no cuenta
    const sum = await r1(() => shiftSummary(shift3.id));
    ok(sum.sales.cash === 300 && sum.sales.card === 350 && sum.sales.transfer === 100 && sum.sales.total === 750, "ventas por forma de pago " + JSON.stringify(sum.sales));
    ok(sum.counts.MIXED === 1 && sum.counts.total === 4, "cuenta los cobros por forma de pago");
    // 500 + 300 + 20 + 60 − 100 − 40 − 20 = 720
    ok(sum.expectedCash === 720, "efectivo esperado " + sum.expectedCash);
    await db.cashShift.update({ where: { id: shift3.id }, data: { status: "CLOSED", closedAt: new Date(), expectedCash: 720, countedCash: 700, difference: -20 } });
    await db.cashMovement.create({ data: { restaurantId: 1, shiftId: shift3.id, type: "DEPOSIT", amount: 1000, reason: "después", userName: "Prueba" } });
    ok((await r1(() => shiftSummary(shift3.id))).expectedCash === 720, "un turno cerrado conserva su esperado");

    // 7. Flujo real del aparato: snapshot → cobro local → cierre A y apertura B → sincronización.
    const t = Date.now();
    const a = await db.cashShift.create({ data: {
      restaurantId: 1, registerId: register.id, openingCash: 500, openedByName: "Prueba",
      openedAt: new Date(t - 10_000),
    } });
    const pendingOrder = await newOrder();
    const snapshot = await request(snapshotRoute.GET, "snapshot");
    ok(snapshot.shiftId === a.id, "el snapshot lleva el turno A de la caja");
    const catalog = { ...snapshot.catalog, fiscal: { ...snapshot.catalog.fiscal, enabled: false } };
    const fiscal = { canInvoice: false, blocks: [], usedByBlock: {}, hashPin: async () => "" };
    const local = await chargeLocal(stateFromSnapshot(snapshot, catalog),
      { catalog, waiterId: null, shiftId: snapshot.shiftId, now: new Date(t - 8_000) },
      fiscal, { orderId: pendingOrder.id, items: null, method: "CASH" });
    if (local.error) throw new Error(local.error);
    const [op] = local.ops;
    ok(op.payload.shiftId === a.id && local.payment.amount === 100, "el cobro local guarda L 100 y su turno A");

    await db.cashShift.update({ where: { id: a.id }, data: {
      status: "CLOSED", closedAt: new Date(t - 5_000), expectedCash: 500, countedCash: 600, difference: 100,
    } });
    const b = await db.cashShift.create({ data: {
      restaurantId: 1, registerId: register.id, openingCash: 200, openedByName: "Prueba",
      openedAt: new Date(t - 4_000),
    } });
    const push = (op) => request(pushRoute.POST, "push", [op]);
    const first = await push(op);
    const replay = await push(op);
    const duplicate = await push({ ...op, opId: randomUUID() });
    const stored = await db.payment.findMany({ where: { uid: op.payload.paymentUid } });
    ok(first.results[0]?.status === "APPLIED" && replay.results[0]?.result?.paymentId === stored[0]?.id &&
      duplicate.results[0]?.result?.duplicate === true && stored.length === 1, "dos reintentos no duplican el cobro");
    ok(stored[0]?.shiftId === a.id, "el cobro tardío se asigna al turno A, no a B");
    const closed = await r1(() => shiftSummary(a.id));
    const next = await r1(() => shiftSummary(b.id));
    ok(closed.expectedCash === 500 && closed.countedCash === 600 && closed.difference === 100 && closed.sales.cash === 0,
      "el arqueo y los totales originales de A no cambian");
    ok(closed.latePayments.count === 1 && closed.latePayments.cash === 100 && closed.latePayments.sales === 100,
      "el reporte de A muestra L 100 aparte como cobro sincronizado tras el cierre");
    ok(next.sales.cash === 0 && next.expectedCash === 200, "el reporte de B no recibe esos L 100");

    const sendFor = async (shiftId, at) => {
      const target = await newOrder();
      const paymentUid = randomUUID();
      const outcome = (await push({ ...op, opId: randomUUID(), clientAt: at.toISOString(),
        payload: { ...op.payload, paymentUid, orderUid: target.uid, shiftId },
      })).results[0];
      return { outcome, payment: await db.payment.findFirst({ where: { uid: paymentUid } }) };
    };
    const stale = await sendFor(a.id, new Date(t - 1_000));
    ok(stale.outcome?.status === "CONFLICT" && stale.payment?.shiftId === null,
      "snapshot viejo: guarda el cobro sin turno para revisión");
    const legacy = await sendFor(undefined, new Date(t - 1_000));
    ok(legacy.outcome?.status === "CONFLICT" && legacy.payment?.shiftId === null,
      "aparato anterior sin turno en su cola: guarda el cobro sin asignarlo a B");
    const otherRegister = await db.cashRegister.create({ data: { restaurantId: 1, name: `Otra caja prueba ${t}`, active: false } });
    const other = await db.cashShift.create({ data: {
      restaurantId: 1, registerId: otherRegister.id, openingCash: 0, openedByName: "Prueba",
      openedAt: new Date(t - 10_000),
    } });
    const wrong = await sendFor(other.id, new Date(t - 1_000));
    ok(wrong.outcome?.status === "CONFLICT" && wrong.payment?.shiftId === null, "no se acepta el turno de otra caja");
    const inTime = await sendFor(b.id, new Date(t - 1_000));
    ok(inTime.outcome?.status === "APPLIED" && inTime.payment?.shiftId === b.id,
      "un cobro del turno B sí se asigna a B mientras está abierto");
    await db.cashShift.updateMany({ where: { id: { in: [b.id, other.id] } }, data: { status: "CLOSED", closedAt: new Date() } });

    // 8. Turnos apagados: se cobra como siempre, sin turno
    await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: false } });
    o = await newOrder();
    r = await tryCharge({ waiterId: null, registerId: null }, { orderId: o.id, mesaId: table.id, method: "CASH" });
    ok(!r.error && !r.crash, "con turnos apagados se cobra sin caja");
  } finally {
    await db.cashShift.updateMany({ where: { id: { in: openNow.map((s) => s.id) } }, data: { status: "OPEN" } });
    await db.cashRegister.update({ where: { id: register.id }, data: { active: false } });
    await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: prevShifts, offlineMode } });
    await db.$disconnect();
  }
  console.log(fails ? `\n${fails} FALLA(S)` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})();
