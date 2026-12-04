// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/turnos-test.cjs
// Turnos de caja: el cobro queda en el turno abierto de la caja; sin turno abierto no se cobra en línea;
// un cobro de aparato sin turno se registra igual. Usa el restaurante 1 de una base de PRUEBA.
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
  const r1 = (fn) => runAsRestaurant(1, fn);

  // --- Preparación: producto, mesa, caja con turnos encendidos
  const prevShifts = (await db.restaurant.findUnique({ where: { id: 1 } })).shiftsEnabled;
  let cat = await db.category.findFirst({ where: { restaurantId: 1 } });
  if (!cat) cat = await db.category.create({ data: { restaurantId: 1, name: "Pruebas turnos" } });
  const product = await db.product.create({ data: { restaurantId: 1, name: `Prueba turno ${Date.now()}`, price: 50, categoryId: cat.id } });
  const table = await db.table.create({ data: { restaurantId: 1, number: 900 + Math.floor(Math.random() * 90) } });
  const register = await db.cashRegister.create({ data: { restaurantId: 1, name: `Caja prueba ${Date.now()}` } });
  await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: true } });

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
    const device = await db.device.create({ data: { restaurantId: 1, name: "Caja prueba turnos", registerId: register.id } });
    o = await newOrder();
    const item = await db.orderItem.findFirst({ where: { orderId: o.id } });
    r = await tryCharge(
      { waiterId: null },
      {
        orderId: o.id, mesaId: table.id, method: "CASH",
        device: { deviceId: device.id, at: new Date(), paymentUid: require("crypto").randomUUID(), lines: [{ productId: product.id, variant: "", price: item.price, quantity: item.quantity }] },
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
    const { shiftSummary } = await jiti.import("@/lib/shift-summary");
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

    // 7. Turnos apagados: se cobra como siempre, sin turno
    await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: false } });
    o = await newOrder();
    r = await tryCharge({ waiterId: null, registerId: null }, { orderId: o.id, mesaId: table.id, method: "CASH" });
    ok(!r.error && !r.crash, "con turnos apagados se cobra sin caja");
  } finally {
    await db.cashShift.updateMany({ where: { id: { in: openNow.map((s) => s.id) } }, data: { status: "OPEN" } });
    await db.cashRegister.update({ where: { id: register.id }, data: { active: false } });
    await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: prevShifts } });
    await db.$disconnect();
  }
  console.log(fails ? `\n${fails} FALLA(S)` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})();
