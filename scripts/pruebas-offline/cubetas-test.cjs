// Uso: TEST_DATABASE_URL=postgresql://... node scripts/pruebas-offline/cubetas-test.cjs
// Cubetas (partes de combo que se mezclan): el mesero reparte las unidades entre marcas, la línea guarda
// cuántas van de cada una, y al cobrar se descuenta del inventario cada marca. Usa el restaurante 1 de una
// base de PRUEBA.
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
  const { resolveSlots, selectionFromVariant } = await jiti.import("@/lib/combo-select");
  const local = await jiti.import("@/lib/offline/local-ops");
  const r1 = (fn) => runAsRestaurant(1, fn);

  // --- Lógica pura
  const slots = [
    { id: 1, name: "Cervezas", quantity: 6, mixed: true, options: [{ id: 10, productId: 100, extraPrice: 0 }, { id: 11, productId: 101, extraPrice: 5 }, { id: 12, productId: 102, extraPrice: 0 }] },
    { id: 2, name: "Boca", quantity: 1, options: [{ id: 20, productId: 200, extraPrice: 0 }] },
  ];
  let r = resolveSlots(slots, { 1: { 10: 3, 11: 3 } });
  ok(!r.error && r.parts.length === 3 && r.parts[0].quantity === 3 && r.parts[1].productId === 101, "reparte las unidades en partes por marca");
  ok(r.extra === 15, "el recargo se cobra por unidad: " + r.extra);
  ok(r.variant === "1:10x3+11x3,2:20", "clave de la combinación: " + r.variant);
  ok(JSON.stringify(selectionFromVariant(r.variant)) === JSON.stringify({ 1: { 10: 3, 11: 3 }, 2: 20 }), "la clave se vuelve a leer igual");
  ok(resolveSlots(slots, { 1: { 11: 3, 10: 3 } }).variant === r.variant, "el orden de lo elegido no cambia la clave (se juntan líneas iguales)");
  ok(resolveSlots(slots, { 1: { 10: 2 } }).error === "Cervezas: van 2 de 6", "no deja pedir menos unidades");
  ok(resolveSlots(slots, { 1: { 10: 7 } }).error === "Cervezas: van 7 de 6", "no deja pedir más unidades");
  ok(resolveSlots(slots, {}).error === "Elige cervezas", "pide repartir si no se eligió nada");
  ok(!!resolveSlots(slots, { 1: { 10: -1, 11: 7 } }).error, "no acepta unidades negativas");
  r = resolveSlots(slots, { 1: 12 });
  ok(!r.error && r.parts.length === 2 && r.parts[0].quantity === 6, "un número solo (aparato viejo) pone todas en esa marca");
  ok(resolveSlots([{ ...slots[0], mixed: false }], { 1: 11 }).extra === 5, "sin mezclar, el recargo es uno solo");

  // --- Contra la base: pedido, cobro e inventario
  let cat = await db.category.findFirst({ where: { restaurantId: 1 } });
  if (!cat) cat = await db.category.create({ data: { restaurantId: 1, name: "Pruebas cubetas" } });
  const tag = Date.now();
  const mk = async (name, stock) => {
    const product = await db.product.create({ data: { restaurantId: 1, name: `${name} ${tag}`, price: 40, categoryId: cat.id } });
    const ing = await db.ingredient.create({ data: { restaurantId: 1, name: `${name} botella ${tag}`, stock, cost: 20 } });
    await db.recipeItem.create({ data: { restaurantId: 1, productId: product.id, ingredientId: ing.id, quantity: 1 } });
    return { product, ing };
  };
  const salva = await mk("Salva Vida", 24);
  const imperial = await mk("Imperial", 24);
  const port = await mk("Port Royal", 24);
  const bucket = await db.product.create({ data: { restaurantId: 1, name: `Cubeta ${tag}`, price: 200, categoryId: cat.id, isCombo: true } });
  const slot = await db.comboSlot.create({
    data: {
      restaurantId: 1, comboId: bucket.id, name: "Cervezas", quantity: 6, mixed: true,
      options: { create: [salva, imperial, port].map((b, i) => ({ restaurantId: 1, productId: b.product.id, extraPrice: i === 2 ? 10 : 0, position: i })) },
    },
    include: { options: true },
  });
  const [oS, oI, oP] = slot.options;
  const table = await db.table.create({ data: { restaurantId: 1, number: 800 + Math.floor(Math.random() * 90) } });
  const add = (selection) =>
    r1(() => runOp((tx) => order.addItem(tx, { waiterId: null }, { tableId: table.id, productId: bucket.id, selection }))).catch((e) =>
      e instanceof OpError ? { error: e.message } : { crash: e.message }
    );

  // Sin turnos de caja, para cobrar sin elegir caja (se restaura al final)
  const prevShifts = (await db.restaurant.findUnique({ where: { id: 1 } })).shiftsEnabled;
  await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: false } });
  try {
    r = await add({ [slot.id]: { [oS.id]: 4, [oP.id]: 2 } });
    ok(r.success && r.price === 220, "pedir cubeta 4 Salva Vida + 2 Port Royal cuesta 200 + 2×10 = " + (r.price ?? r.error));
    r = await add({ [slot.id]: { [oP.id]: 2, [oS.id]: 4 } });
    const o = await db.order.findFirst({ where: { tableId: table.id, status: "OPEN" }, include: { items: { include: { parts: true } } } });
    ok(o.items.length === 1 && o.items[0].quantity === 2, "la misma mezcla se junta en una línea ×2");
    ok(o.items[0].parts.length === 2 && o.items[0].parts.some((p) => p.productId === salva.product.id && p.quantity === 4), "la línea guarda cuántas van de cada marca");
    r = await add({ [slot.id]: { [oI.id]: 6 } });
    r = await add({ [slot.id]: { [oI.id]: 5 } });
    ok(r.error === "Cervezas: van 5 de 6", "el servidor rechaza una cubeta incompleta");

    // Cobro: se descuenta del inventario cada marca
    const res = await r1(() => runOp((tx) => charge(tx, { waiterId: null }, { orderId: o.id, mesaId: table.id, method: "CASH" }))).catch((e) => ({ crash: e.message }));
    ok(!res?.crash && !res?.error, "se cobra " + JSON.stringify(res?.crash ?? res?.error ?? ""));
    const stock = async (b) => (await db.ingredient.findUnique({ where: { id: b.ing.id } })).stock;
    ok((await stock(salva)) === 24 - 8, "Salva Vida: 2 cubetas × 4 = 8 menos → " + (await stock(salva)));
    ok((await stock(port)) === 24 - 4, "Port Royal: 2 cubetas × 2 = 4 menos → " + (await stock(port)));
    ok((await stock(imperial)) === 24 - 6, "Imperial: 1 cubeta × 6 = 6 menos → " + (await stock(imperial)));

    // Aparato sin conexión: el catálogo trae "mixed" y resuelve igual que el servidor
    const product = { comboSlots: [{ id: slot.id, name: "Cervezas", quantity: 6, mixed: true, options: slot.options }] };
    const lr = local.resolveCombo(product, { [slot.id]: { [oS.id]: 3, [oI.id]: 3 } });
    ok(!lr.error && lr.variant === `${slot.id}:${oS.id}x3+${oI.id}x3`, "el aparato sin conexión arma la misma clave");
    ok(JSON.stringify(local.selectionFromVariant(lr.variant)) === JSON.stringify({ [slot.id]: { [oS.id]: 3, [oI.id]: 3 } }), "el aparato manda la mezcla al subir");
  } finally {
    await db.restaurant.update({ where: { id: 1 }, data: { shiftsEnabled: prevShifts } });
    await db.$disconnect();
  }
  console.log(fails ? `\n${fails} FALLA(S)` : "\nTodo bien");
  process.exit(fails ? 1 : 0);
})();
