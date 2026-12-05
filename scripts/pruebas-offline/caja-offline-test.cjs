// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/caja-offline-test.cjs
// Turnos de caja sin conexión: un aparato abre el turno, cobra, anota movimientos y cierra sin internet;
// al volver sube todo (shift.open, payment.charge, shift.movement, shift.close) y el servidor lo aplica.
// También: reglas locales (lib/offline/local-cash.ts). Usa el restaurante 1 de una base de PRUEBA.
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
  const { applyOperations } = await jiti.import("@/lib/sync/apply");
  const { shiftSummary } = await jiti.import("@/lib/shift-summary");
  const C = await jiti.import("@/lib/offline/local-cash");
  const r1 = (fn) => runAsRestaurant(1, fn);

  // --- Reglas en el aparato (sin servidor)
  const users = {
    cajera: { id: 1, name: "Cajera", role: "WAITER", canHandleCash: true },
    mesero: { id: 2, name: "Mesero", role: "WAITER", canHandleCash: false },
    jefe: { id: 3, name: "Jefe", role: "ADMIN", canHandleCash: false },
  };
  const ctx = { catalog: { rules: { shiftsEnabled: true, withdrawalLimit: 100, blindClose: true } }, waiterId: null };
  let st = { orders: [], cash: { register: { id: 9, name: "Caja" }, shift: null } };
  ok(C.openShiftLocal(st, ctx, { openingCash: 500, by: users.mesero }).error === "Mesero no es cajero ni encargado", "un mesero no abre el turno");
  ok(!!C.openShiftLocal({ orders: [], cash: { register: null, shift: null } }, ctx, { openingCash: 500, by: users.cajera }).error, "sin caja asignada no se abre");
  let out = C.openShiftLocal(st, ctx, { openingCash: 500, by: users.cajera });
  ok(!out.error && out.state.cash.shift.uid && out.ops[0].type === "shift.open", "la cajera abre el turno sin conexión");
  st = out.state;
  ok(!!C.openShiftLocal(st, ctx, { openingCash: 1, by: users.cajera }).error, "no se abren dos turnos");
  ok(C.addMovementLocal(st, ctx, { type: "WITHDRAWAL", amount: 150, reason: "Al banco", by: users.cajera }).error === "Hace falta el PIN de un encargado", "retiro arriba del límite pide encargado");
  ok(C.addMovementLocal(st, ctx, { type: "WITHDRAWAL", amount: 150, reason: "Al banco", by: users.cajera, manager: users.mesero }).error === "Mesero no es encargado", "el PIN de un mesero no autoriza");
  out = C.addMovementLocal(st, ctx, { type: "WITHDRAWAL", amount: 150, reason: "Al banco", by: users.cajera, manager: users.jefe });
  ok(!out.error && out.ops[0].payload.authorizedById === 3 && out.ops[0].payload.shiftUid === st.cash.shift.uid, "con el PIN del encargado se anota (lleva el uid del turno)");
  ok(out.state.cash.shift.movements[0].id < 0, "el movimiento local tiene id negativo");
  out = C.closeShiftLocal(out.state, ctx, { countedCash: 350, by: users.cajera });
  ok(!out.error && out.state.cash.shift === null && out.state.cash.lastClose.counted === 350 && out.ops[0].type === "shift.close", "cerrar deja la caja sin turno");

  // --- Contra el servidor
  const prev = await db.restaurant.findUnique({ where: { id: 1 } });
  const register = await db.cashRegister.create({ data: { restaurantId: 1, name: `Caja offline ${Date.now()}` } });
  const device = await db.device.create({ data: { restaurantId: 1, name: "Aparato caja offline", registerId: register.id } });
  let cat = await db.category.findFirst({ where: { restaurantId: 1 } });
  const product = await db.product.create({ data: { restaurantId: 1, name: `Prueba caja offline ${Date.now()}`, price: 100, categoryId: cat.id } });
  const table = await db.table.create({ data: { restaurantId: 1, number: 700 + Math.floor(Math.random() * 90) } });
  const cajera = await db.user.create({ data: { restaurantId: 1, name: `Cajera ${Date.now()}`, pin: `t${Date.now()}`, role: "WAITER", canHandleCash: true } });
  const jefe = await db.user.findFirst({ where: { restaurantId: 1, role: "ADMIN" } });
  await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: true, withdrawalLimit: 100 } });

  const t0 = Date.now() - 3 * 3600_000; // el aparato trabajó hace tres horas
  const op = (type, payload, minutes) => ({ opId: randomUUID(), type, clientAt: new Date(t0 + minutes * 60_000).toISOString(), payload });
  const push = (ops) => r1(() => applyOperations(device, ops));
  const sale = (shiftRef, minutes) => {
    const orderUid = randomUUID();
    return [
      op("order.open", { orderUid, tableId: table.id }, minutes),
      op("order.addItem", { orderUid, productId: product.id, price: 100, quantity: 1 }, minutes),
      op("payment.charge", { orderUid, paymentUid: randomUUID(), method: "CASH", ...shiftRef, lines: [{ productId: product.id, variant: "", price: 100, quantity: 1, parts: [] }], expectedAmount: 100 }, minutes + 1),
    ];
  };

  try {
    // 1. Abrir, cobrar, retirar y cerrar sin conexión; se sube todo junto
    const shiftUid = randomUUID();
    const ops = [
      op("shift.open", { shiftUid, openingCash: 500, userId: cajera.id, userName: cajera.name }, 0),
      ...sale({ shiftId: null, shiftUid }, 10),
      ...sale({ shiftId: null, shiftUid }, 20),
      op("shift.movement", { shiftUid, type: "WITHDRAWAL", amount: 150, reason: "Al banco", userId: cajera.id, userName: cajera.name, authorizedById: jefe.id, authorizedByName: jefe.name }, 30),
      op("shift.movement", { shiftUid, type: "EXPENSE", amount: 40, reason: "Hielo", category: "OTHER", userId: cajera.id, userName: cajera.name }, 35),
      op("shift.close", { shiftUid, countedCash: 500, note: "", userId: cajera.id, userName: cajera.name }, 60),
    ];
    let res = await push(ops);
    const statuses = res.results.map((r) => r.status);
    ok(statuses.every((s) => s === "APPLIED"), "todo se aplica: " + statuses.join(","));
    const shiftId = res.results[0].result.shiftId;
    const shift = await db.cashShift.findUnique({ where: { id: shiftId } });
    ok(shift.registerId === register.id && shift.openingCash === 500 && Math.abs(shift.openedAt.getTime() - t0) < 1000, "el turno queda en la caja del aparato, con la hora del aparato");
    ok((await db.payment.count({ where: { shiftId } })) === 2, "los dos cobros quedan en el turno abierto sin conexión");
    ok((await db.cashMovement.count({ where: { shiftId, status: "ACTIVE" } })) === 2, "los movimientos quedan en el turno");
    ok((await db.expense.count({ where: { shiftId, method: "REGISTER" } })) === 1, "el gasto también queda en Gastos");
    // 500 + 200 − 150 − 40 = 510; contado 500 → faltan 10
    ok(shift.status === "CLOSED" && shift.expectedCash === 510 && shift.difference === -10, `cierre: esperado ${shift.expectedCash}, diferencia ${shift.difference}`);
    ok(shift.closedAt.getTime() === t0 + 60 * 60_000 && shift.closeRecordedAt > shift.closedAt, "cerró a la hora del aparato; se registró al subir");
    const sum = await r1(() => shiftSummary(shiftId));
    ok(sum.latePayments.count === 0 && sum.sales.cash === 200, "los cobros subidos antes del cierre cuentan en el arqueo");

    // 2. Repetir el envío no duplica nada
    res = await push(ops);
    ok((await db.payment.count({ where: { shiftId } })) === 2 && (await db.cashMovement.count({ where: { shiftId } })) === 2, "reenviar no duplica");

    // 3. La caja ya tenía turno abierto en línea: lo del aparato se junta con ese turno
    const online = await db.cashShift.create({ data: { restaurantId: 1, registerId: register.id, openingCash: 300, openedByName: "En línea", openedAt: new Date(t0 + 65 * 60_000) } });
    const uid2 = randomUUID();
    res = await push([op("shift.open", { shiftUid: uid2, openingCash: 250, userId: cajera.id, userName: cajera.name }, 70), ...sale({ shiftId: null, shiftUid: uid2 }, 75)]);
    ok(res.results[0].status === "CONFLICT" && res.results[0].result.shiftId === online.id, "abrir con turno ya abierto: conflicto y se usa ese turno");
    ok((await db.payment.count({ where: { shiftId: online.id } })) === 1, "el cobro va al turno que ya estaba abierto");

    // 4. Salida arriba del límite sin autorización: se anota, pero queda para revisión
    res = await push([op("shift.movement", { shiftId: online.id, type: "WITHDRAWAL", amount: 500, reason: "Sin permiso", userId: cajera.id, userName: cajera.name }, 80)]);
    ok(res.results[0].status === "CONFLICT" && /sin autorización/.test(res.results[0].result.reason), "retiro sin autorización queda para revisión");

    // 5. Cerrar un turno que ya se cerró en línea: no se aplica
    await db.cashShift.update({ where: { id: online.id }, data: { status: "CLOSED", closedAt: new Date(), closeRecordedAt: new Date(), expectedCash: 0, countedCash: 0, difference: 0 } });
    res = await push([op("shift.close", { shiftId: online.id, countedCash: 999, userId: cajera.id, userName: cajera.name }, 90)]);
    ok(res.results[0].status === "CONFLICT" && (await db.cashShift.findUnique({ where: { id: online.id } })).countedCash === 0, "un segundo cierre no cambia el turno");

    // 6. Movimiento de un turno de otra caja: se rechaza
    const other = await db.cashRegister.create({ data: { restaurantId: 1, name: `Otra caja offline ${Date.now()}` } });
    const foreign = await db.cashShift.create({ data: { restaurantId: 1, registerId: other.id, openingCash: 0, openedByName: "Otra" } });
    res = await push([op("shift.movement", { shiftId: foreign.id, type: "DEPOSIT", amount: 10, reason: "Cambio", userId: cajera.id, userName: cajera.name }, 95)]);
    ok(res.results[0].status === "REJECTED" && /otra caja/.test(res.results[0].error), "no se anota en el turno de otra caja");
    await db.cashShift.update({ where: { id: foreign.id }, data: { status: "CLOSED", closedAt: new Date() } });
    await db.cashRegister.update({ where: { id: other.id }, data: { active: false } });
  } finally {
    await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: prev.shiftsEnabled, withdrawalLimit: prev.withdrawalLimit } });
    await db.cashRegister.update({ where: { id: register.id }, data: { active: false } });
    await db.$disconnect();
  }
  console.log(fails ? `\n${fails} FALLA(S)` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})();
