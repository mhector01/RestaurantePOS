// TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/eventos-factura-test.cjs
// Crea restaurantes ficticios en una BD de PRUEBA ya migrada (nunca en producción).
/* eslint-disable @typescript-eslint/no-require-imports -- Harness CommonJS para Jiti. */
const assert = require("node:assert/strict");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const root = path.resolve(__dirname, "../..");
if (!process.env.TEST_DATABASE_URL) throw new Error("Falta TEST_DATABASE_URL (BD de PRUEBA)");
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { createJiti } = require(require.resolve("jiti", { paths: [root] }));
const contextMock = path.join(__dirname, "mocks/event-charge-context.cjs");
const jiti = createJiti(path.join(root, "x.js"), {
  alias: { "@/lib/session": contextMock, "next/cache": contextMock, "next/headers": path.join(__dirname, "mocks/next-headers.cjs"), "@": root },
});
let checks = 0;
const eq = (actual, expected, label) => { assert.deepEqual(actual, expected, label); checks++; };

(async () => {
  const { rootPrisma: db } = await jiti.import("@/lib/prisma-base");
  const { runAsRestaurant } = await jiti.import("@/lib/tenant");
  const { chargeEvent, addEventPayment } = await jiti.import("@/app/event-actions");
  const { shiftSummary } = await jiti.import("@/lib/shift-summary");
  const { issueInvoice } = await jiti.import("@/lib/invoicing");
  const { runOp } = await jiti.import("@/lib/ops/db");
  const { addItem } = await jiti.import("@/lib/ops/order");
  const { charge } = await jiti.import("@/lib/ops/charge");
  const fixture = async ({ enabled = true, prepaid = 500 } = {}) => {
    const r = await db.restaurant.create({ data: { slug: `prueba-eventos-${randomUUID()}`, eventsEnabled: true, shiftsEnabled: true } });
    const restaurantId = r.id;
    await db.fiscalSettings.create({ data: { restaurantId, enabled, legalName: "Prueba", rtn: "00000000000000" } });
    const category = await db.category.create({ data: { restaurantId, name: "Prueba" } });
    const product = await db.product.create({ data: { restaurantId, categoryId: category.id, name: "Menú prueba", price: 1000 } });
    const ingredient = await db.ingredient.create({ data: { restaurantId, name: "Insumo prueba", stock: 20, cost: 10 } });
    await db.recipeItem.create({ data: { restaurantId, productId: product.id, ingredientId: ingredient.id, quantity: 2 } });
    const event = await db.event.create({ data: { restaurantId, number: 1, type: "Encargo", customerName: "Cliente ficticio", date: new Date(), total: 2500, items: { create: { restaurantId, productId: product.id, name: product.name, quantity: 2.5, unitPrice: 1000 } } } });
    const register = await db.cashRegister.create({ data: { restaurantId, name: "Caja prueba" } });
    const a = await db.cashShift.create({ data: { restaurantId, registerId: register.id, openingCash: 500, openedByName: "Prueba A" } });
    const as = fn => runAsRestaurant(restaurantId, fn);
    const deposit = await as(() => addEventPayment(event.id, { amount: prepaid, method: "CASH", reference: "", shiftId: a.id }));
    eq(deposit.success, true, "anticipo registrado");
    const closedCash = 500 + prepaid;
    eq((await as(() => shiftSummary(a.id))).expectedCash, closedCash, "anticipo entra a A");
    await db.cashShift.update({ where: { id: a.id }, data: { status: "CLOSED", closedAt: new Date(), expectedCash: closedCash, countedCash: closedCash, difference: 0 } });
    const b = await db.cashShift.create({ data: { restaurantId, registerId: register.id, openingCash: 500, openedByName: "Prueba B" } });
    const where = { restaurantId };
    const snapshot = async () => ({
      event: await db.event.findUnique({ where: { id: event.id } }),
      deposits: await db.eventPayment.findMany({ where }),
      cashMoves: await db.cashMovement.findMany({ where }),
      orders: await db.order.count({ where }), payments: await db.payment.count({ where }),
      invoices: await db.invoice.findMany({ where }), sales: await db.saleLine.count({ where }),
      stockMoves: await db.stockMovement.count({ where }), stock: (await db.ingredient.findUnique({ where: { id: ingredient.id } })).stock,
      a: await as(() => shiftSummary(a.id)), b: await as(() => shiftSummary(b.id)),
      ranges: await db.invoiceRange.findMany({ where, orderBy: { id: "asc" } }),
    });
    const range = (overrides = {}) => db.invoiceRange.create({ data: { restaurantId, cai: "CAI-FICTICIO-TEST", prefix: "000-001-01", rangeFrom: 1, rangeTo: 10, nextNumber: 1, deadline: new Date(Date.now() + 86400000 * 30), ...overrides } });
    const charge = (method = "CASH") => as(() => chargeEvent(event.id, { method, shiftId: b.id, reference: "TEST" }));
    return { as, where, event, a, b, product, register, deposit, prepaid, closedCash, range, snapshot, charge };
  };
  const blocked = async (f, label) => {
    const before = await f.snapshot();
    const result = await f.charge();
    eq(result.success, false, `${label}: no cobra`);
    assert.match(result.error, /CAI.*vigente/i); checks++;
    eq(await f.snapshot(), before, `${label}: rollback completo, anticipos y cierres intactos`);
  };
  const paid = async (f, method, withInvoice) => {
    const result = await f.charge(method);
    eq(result.success, true, "cobro exitoso");
    eq(result.charge.balance, 2500 - f.prepaid, "solo se cobra el saldo");
    eq(result.charge.prepaid, f.prepaid, "anticipo separado");
    eq(result.charge.method, f.prepaid === 2500 ? "PREPAID" : method, "método de pago correcto");
    eq(result.charge.invoice?.total ?? null, withInvoice ? 2500 : null, "factura por el total o apagada");
    eq(result.charge.invoiceWarning, undefined, "sin advertencia de CAI");
    const after = await f.snapshot();
    eq(after.event.status, "DONE", "evento cerrado");
    eq(after.event.paymentId, result.charge.paymentId, "evento ligado al pago");
    eq(after.event.paid, f.prepaid, "no se altera el anticipo");
    eq([after.orders, after.payments, after.sales, after.stockMoves, after.invoices.length, after.stock], [1, 1, 1, 1, withInvoice ? 1 : 0, 15], "una venta, pago y descuento de inventario");
    eq(after.deposits.length, 1, "un comprobante de anticipo");
    eq(after.deposits[0].id, f.deposit.paymentId, "comprobante original");
    eq(after.a.expectedCash, f.closedCash, "cierre A intacto");
    eq(after.a.eventDeposits.cash, f.prepaid, "anticipo visible solo en A");
    eq(after.b.eventDeposits.cash, 0, "B no repite anticipo");
    eq(after.b.sales.prepaid, f.prepaid, "reporte separa anticipos");
    eq(after.b.sales.total, 2500, "venta completa en reporte");
    eq(after.b.expectedCash, 500 + (method === "CASH" ? 2500 - f.prepaid : 0), "efectivo de B correcto");
    if (withInvoice) {
      const inv = after.invoices[0];
      eq(inv.paymentId, result.charge.paymentId, "factura ligada al pago");
      eq(inv.sequence, 1, "correlativo inicial emitido");
      eq(after.ranges.find(r => r.id === inv.rangeId).nextNumber, 2, "un correlativo consumido");
    }
    eq((await f.charge(method)).success, false, "segundo cobro bloqueado");
    eq(await f.snapshot(), after, "sin duplicados ni cambios en arqueos");
  };
  const noRange = await fixture();
  await blocked(noRange, "rango inexistente");
  await noRange.range({ active: false });
  await blocked(noRange, "rango inactivo");
  await noRange.range({ deadline: new Date(Date.now() - 86400000 * 2) });
  await blocked(noRange, "rango vencido");
  await noRange.range({ nextNumber: 11 });
  await blocked(noRange, "rango agotado");
  // Normal POS conserva el aviso sin bloquear cuando no pide rango obligatorio.
  const legacy = await noRange.as(() => runOp(tx => issueInvoice({ paymentId: -1, orderId: -1, method: "CASH", lines: [] }, tx)));
  eq(legacy.invoice, null, "comportamiento de emisión normal sin rango");
  assert.match(legacy.warning, /Se registró el pago/); checks++;
  await noRange.range();
  await paid(noRange, "CASH", true);
  const full = await fixture({ prepaid: 2500 });
  await blocked(full, "100% anticipado sin rango");
  await full.range();
  await paid(full, "CASH", true);
  await paid(await fixture({ enabled: false }), "CASH", false);
  for (const method of ["CARD", "TRANSFER"]) {
    const f = await fixture(); await f.range(); await paid(f, method, true);
  }
  // Venta normal de mesa: el alcance del arreglo no cambia su política sin CAI.
  const ordinary = await fixture();
  const table = await db.table.create({ data: { ...ordinary.where, number: 1 } });
  await ordinary.as(() => runOp(tx => addItem(tx, { waiterId: null }, { tableId: table.id, productId: ordinary.product.id })));
  const order = await db.order.findFirst({ where: { ...ordinary.where, tableId: table.id, status: "OPEN" } });
  const legacyCharge = await ordinary.as(() => runOp(tx => charge(tx, { waiterId: null, registerId: ordinary.register.id }, { orderId: order.id, mesaId: table.id, method: "CASH" })));
  eq(legacyCharge.invoice, null, "venta de mesa mantiene comportamiento sin rango");
  assert.match(legacyCharge.invoiceWarning, /Se registró el pago/); checks++;
  eq(await db.payment.count({ where: ordinary.where }), 1, "venta normal registrada una vez");
  eq((await ordinary.as(() => shiftSummary(ordinary.b.id))).expectedCash, 1500, "caja ordinaria sin cambios");
  console.log(`${checks} comprobaciones de factura final de eventos OK`);
  await db.$disconnect();
})().catch(e => { console.error(e); process.exit(1); });
