// Cobro sin conexión (fase 2, despliegue 4): el mismo cálculo que charge() de lib/ops/charge.ts,
// en versión pura para el aparato. Devuelve el estado nuevo, la operación payment.charge para subir
// y lo que imprime la caja (ticket o factura con un número de su bloque).
// Se prueba contra el servidor en scripts/pruebas-offline/local-ops-test.cjs.
import { allocateDiscount, discountLabel, needsAuthorization, normalizeDni, type DiscountInput } from "@/lib/discounts";
import { shiftRef } from "./local-cash";
import {
  applyDiscountToLines,
  computeTotals,
  formatInvoiceNumber,
  normalizeRtn,
  normalizeTaxRate,
  splitComboAmount,
  type InvoiceLine,
  type InvoiceView,
} from "@/lib/fiscal";
import { computeTip, type TipInput } from "@/lib/tips";
import type { Catalog, InvoiceBlockView } from "./device";
import type { LocalLine, LocalOrder, LocalState, OpCtx, Outcome, QueuedOp } from "./local-ops";

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface ChargeRequest {
  orderId: number;
  /** Cuenta dividida: id de línea local y unidades. null = la cuenta completa. */
  items: { id: number; quantity: number }[] | null;
  method: string;
  customer?: { name?: string; rtn?: string };
  discount?: DiscountInput | null;
  tip?: TipInput | null;
  extra?: { cardAmount?: number | null; mixedWith?: string | null; reference?: string | null } | null;
}

export interface FiscalContext {
  canInvoice: boolean;
  blocks: InvoiceBlockView[];
  /** Último número usado en este aparato por bloque (lo cobrado sin conexión que el servidor aún no sabe). */
  usedByBlock: Record<number, number>;
  /** Hash de PIN → para validar el PIN del encargado sin conexión. */
  hashPin: (pin: string) => Promise<string>;
}

/** Lo que muestra e imprime la pantalla de cobro (mismo formato que TicketPayment). */
export interface LocalPayment {
  id: number;
  uid: string;
  amount: number;
  method: string;
  cardAmount?: number;
  mixedWith?: string;
  reference?: string;
  createdAt: string;
  order: {
    id: number;
    name: string | null;
    table: { number: number };
    items: { id: number; quantity: number; price: number; product: { name: string }; detail?: string | null }[];
  };
  invoice: InvoiceView | null;
  tip: number;
  discountInfo: { label: string; amount: number; subtotal: number } | null;
  remainingItems: number;
  invoiceWarning?: string;
  /** Número de factura usado (para que el aparato no lo repita). */
  usedInvoice?: { blockId: number; sequence: number } | null;
}

function startOfDay(d: Date) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/** Siguiente número libre de los bloques del aparato (el bloque más antiguo primero). */
export function nextInvoiceNumber(blocks: InvoiceBlockView[], usedByBlock: Record<number, number>, now = new Date()) {
  const usable = blocks
    .filter((b) => b.status === "ACTIVE" && new Date(b.deadline) >= startOfDay(now))
    .sort((a, b) => a.fromNumber - b.fromNumber);
  for (const b of usable) {
    const last = Math.max(b.lastUsed ?? b.fromNumber - 1, usedByBlock[b.id] ?? 0);
    if (last + 1 <= b.toNumber) return { block: b, sequence: last + 1 };
  }
  return null;
}

/** Números que le quedan al aparato contando lo usado sin conexión. */
export function invoiceNumbersLeftLocal(blocks: InvoiceBlockView[], usedByBlock: Record<number, number>, now = new Date()) {
  return blocks
    .filter((b) => b.status === "ACTIVE" && new Date(b.deadline) >= startOfDay(now))
    .reduce((s, b) => s + Math.max(0, b.toNumber - Math.max(b.lastUsed ?? b.fromNumber - 1, usedByBlock[b.id] ?? 0)), 0);
}

function productName(catalog: Catalog, id: number) {
  return catalog.products.find((p) => p.id === id)?.name ?? `Producto ${id}`;
}

function partsDetail(catalog: Catalog, line: LocalLine) {
  return line.parts.map((p) => (p.quantity > 1 ? `${p.quantity}× ${productName(catalog, p.productId)}` : productName(catalog, p.productId))).join(" · ");
}

/** Igual que buildInvoiceLines de lib/invoicing.ts, con los precios y tasas del catálogo del aparato. */
function invoiceLines(catalog: Catalog, charged: { line: LocalLine; quantity: number }[]): InvoiceLine[] {
  const byId = new Map(catalog.products.map((p) => [p.id, p]));
  return charged.map(({ line, quantity }) => {
    const total = round2(line.price * quantity);
    const name = productName(catalog, line.productId);
    const detail = partsDetail(catalog, line) || null;
    if (line.parts.length > 0) {
      const split = splitComboAmount(
        total,
        line.parts.map((p) => ({ price: byId.get(p.productId)?.price ?? 0, quantity: p.quantity, tax: normalizeTaxRate(byId.get(p.productId)?.taxRate) }))
      );
      const rates = Object.keys(split);
      return { name, detail, quantity, unitPrice: line.price, total, tax: rates.length === 1 ? (rates[0] as InvoiceLine["tax"]) : "MIXTO", split };
    }
    return { name, detail, quantity, unitPrice: line.price, total, tax: normalizeTaxRate(byId.get(line.productId)?.taxRate) };
  });
}

const cleanText = (v: string | null | undefined, max = 200) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export async function chargeLocal(
  state: LocalState,
  ctx: OpCtx,
  fiscal: FiscalContext,
  req: ChargeRequest
): Promise<Outcome<{ payment: LocalPayment }>> {
  const { catalog } = ctx;
  const now = ctx.now ?? new Date();
  const uuid = ctx.uuid ?? (() => crypto.randomUUID());
  const order = state.orders.find((o) => o.id === req.orderId);
  if (!order) return { error: "La cuenta no existe." };
  // Turnos de caja: como en línea, no se cobra sin turno abierto en la caja del aparato
  const cash = state.cash;
  if (catalog.rules.shiftsEnabled && cash?.register && !cash.shift) {
    return { error: "Esta caja no tiene turno abierto. Ábrelo con el botón de la caja antes de cobrar." };
  }

  // Lo que se cobra
  let charged: { line: LocalLine; quantity: number }[];
  if (!req.items) charged = order.lines.map((line) => ({ line, quantity: line.quantity }));
  else {
    charged = [];
    for (const r of req.items) {
      if (!(r.quantity > 0)) continue;
      const line = order.lines.find((l) => l.id === r.id);
      if (line) charged.push({ line, quantity: Math.min(r.quantity, line.quantity) });
    }
  }
  if (charged.length === 0) return { error: req.items ? "Selecciona lo que se va a cobrar" : "La cuenta no tiene productos por cobrar" };

  // Cliente de la factura
  let customer: { name?: string; rtn: string | null } | undefined;
  if (req.customer) {
    const rtnRaw = (req.customer.rtn ?? "").trim();
    const rtn = rtnRaw ? normalizeRtn(rtnRaw) : null;
    if (rtnRaw && !rtn) return { error: "RTN inválido" };
    customer = { rtn, name: cleanText(req.customer.name, 100) || undefined };
  }

  const lines = invoiceLines(catalog, charged);
  const gross = lines.reduce((s, l) => s + l.total, 0);

  // Descuento (mismas reglas que resolveDiscount; el PIN del encargado se valida aquí)
  const rules = { limit: catalog.rules.discountLimit, seniorPercent: catalog.rules.seniorPercent };
  let discount: { perLine: number[]; label: string; payload: DiscountInput; authorizedBy: string | null } | null = null;
  if (req.discount) {
    const d = req.discount;
    if (!["PERCENT", "AMOUNT", "COURTESY", "SENIOR"].includes(d.kind) || !["ORDER", "ITEM"].includes(d.scope)) return { error: "Descuento no válido" };
    const keyed = lines.map((l, i) => ({ key: charged[i].line.id, name: l.name, total: l.total }));
    const alloc = allocateDiscount(keyed, d, rules);
    if (alloc.error) return { error: alloc.error };
    const reason = cleanText(d.reason);
    if (d.kind === "COURTESY" && reason.length < 3) return { error: "Escribe el motivo de la cortesía" };
    let beneficiaryName: string | undefined;
    if (d.kind === "SENIOR") {
      beneficiaryName = cleanText(d.beneficiaryName, 100);
      if (beneficiaryName.length < 3) return { error: "Escribe el nombre del beneficiario" };
      if (!normalizeDni(d.beneficiaryId ?? "")) return { error: "El número de identidad debe tener 13 dígitos" };
    }
    let authorizedBy: string | null = null;
    if (needsAuthorization(d.kind, alloc.effectivePercent, rules)) {
      const pin = d.managerPin ?? "";
      const hash = /^\d{4}$/.test(pin) ? await fiscal.hashPin(pin) : null;
      const manager = hash ? catalog.users.find((u) => u.role === "ADMIN" && u.pinHash === hash) : undefined;
      if (!manager) return { error: pin ? "PIN de encargado incorrecto" : "Este descuento necesita el PIN de un encargado" };
      authorizedBy = manager.name;
    }
    const index = d.scope === "ITEM" ? keyed.findIndex((k) => k.key === d.itemId) : -1;
    const label = discountLabel({ ...d, reason, beneficiaryName }, alloc, index >= 0 ? keyed[index].name : undefined);
    // Al servidor: itemId es la posición en `lines` y nunca viaja el PIN
    const payload: DiscountInput = { ...d, ...(d.scope === "ITEM" ? { itemId: index } : {}) };
    delete payload.managerPin;
    discount = { perLine: alloc.perLine, label, payload, authorizedBy };
  }
  const applied = discount ? applyDiscountToLines(lines, discount.perLine, discount.label) : { discounted: lines, invoiceLines: lines, net: 0, gross: 0 };
  const amount = round2(gross - applied.gross);
  const tip = catalog.rules.tipEnabled ? computeTip(amount, req.tip) : 0;

  // Forma de pago
  const method = ["CARD", "TRANSFER", "MIXED"].includes(req.method) ? req.method : "CASH";
  const mixedWith = method === "MIXED" && req.extra?.mixedWith === "TRANSFER" ? "TRANSFER" : "CARD";
  let cardAmount = 0;
  if (method === "MIXED") {
    const paid = round2(amount + tip);
    cardAmount = round2(Number(req.extra?.cardAmount ?? 0));
    if (!(cardAmount > 0) || cardAmount >= paid) {
      return { error: `En pago mixto, lo de ${mixedWith === "TRANSFER" ? "transferencia" : "tarjeta"} debe ser más de 0 y menos de ${paid.toFixed(2)}` };
    }
  }
  const usesTransfer = method === "TRANSFER" || (method === "MIXED" && mixedWith === "TRANSFER");
  const reference = usesTransfer ? cleanText(req.extra?.reference, 60) : "";

  // Factura con el siguiente número del bloque del aparato
  let invoice: InvoiceView | null = null;
  let usedInvoice: { blockId: number; sequence: number } | null = null;
  let invoiceWarning: string | undefined;
  if (catalog.fiscal.enabled) {
    const next = fiscal.canInvoice ? nextInvoiceNumber(fiscal.blocks, fiscal.usedByBlock, now) : null;
    if (!next) {
      invoiceWarning = fiscal.canInvoice
        ? "Este aparato no tiene números de factura apartados. Se registró el pago; la factura se emite al volver el internet."
        : "Este aparato no factura. Se registró el pago; la factura se emite al volver el internet.";
    } else {
      usedInvoice = { blockId: next.block.id, sequence: next.sequence };
      const totals = { ...computeTotals(applied.invoiceLines), discount: round2(applied.net) };
      const f = catalog.fiscal;
      invoice = {
        ...totals,
        subtotal: round2(totals.taxable15 + totals.taxable18 + totals.exempt + totals.exonerated + totals.discount),
        id: -next.sequence,
        number: formatInvoiceNumber(next.block.prefix, next.sequence),
        // Como issueInvoice: el cliente con RTN, o (tercera edad sin RTN) el beneficiario
        customerName:
          (customer ? customer.name : req.discount?.kind === "SENIOR" ? cleanText(req.discount.beneficiaryName, 100) : "") || "Consumidor final",
        customerRtn: customer?.rtn ?? null,
        method,
        lines: applied.invoiceLines,
        issuer: {
          legalName: f.legalName,
          tradeName: f.tradeName,
          rtn: f.rtn,
          address: f.address,
          phone: f.phone,
          email: f.email,
          footer: f.footer,
          cai: next.block.cai,
          rangeFrom: next.block.rangeFrom,
          rangeTo: next.block.rangeTo,
          deadline: next.block.deadline,
        },
        status: "ISSUED",
        createdAt: now.toISOString(),
        tip: round2(tip),
      };
    }
  }

  // Cuenta: completa → se cierra; dividida → se descuenta lo cobrado
  const s: LocalState = structuredClone(state);
  const o = s.orders.find((x) => x.id === order.id) as LocalOrder;
  for (const c of charged) {
    const line = o.lines.find((l) => l.id === c.line.id)!;
    line.quantity -= c.quantity;
  }
  o.lines = o.lines.filter((l) => l.quantity > 0);
  o.paid = round2(o.paid + amount);
  const remainingItems = o.lines.length;
  if (remainingItems === 0) s.orders = s.orders.filter((x) => x !== o);

  const paymentUid = uuid();
  const op: QueuedOp = {
    opId: uuid(),
    type: "payment.charge",
    clientAt: now.toISOString(),
    payload: {
      orderUid: order.uid,
      paymentUid,
      // Turno del aparato: su id, o el uid si se abrió sin conexión (copias viejas: el id de ctx)
      ...(cash ? shiftRef(state) : { shiftId: ctx.shiftId ?? null }),
      method,
      lines: charged.map(({ line, quantity }) => ({
        productId: line.productId,
        variant: line.variant,
        price: line.price,
        quantity,
        parts: line.parts,
      })),
      ...(method === "MIXED" || usesTransfer ? { extra: { cardAmount: method === "MIXED" ? cardAmount : null, mixedWith: method === "MIXED" ? mixedWith : null, reference } } : {}),
      ...(req.customer ? { customer: req.customer } : {}),
      ...(req.tip ? { tip: req.tip } : {}),
      ...(discount ? { discount: discount.payload, authorizedBy: discount.authorizedBy } : {}),
      ...(usedInvoice ? { invoice: usedInvoice } : {}),
      expectedAmount: amount,
      ...(ctx.waiterId ? { waiterId: ctx.waiterId } : {}),
    },
  };

  const table = catalog.tables.find((t) => t.id === order.tableId);
  const payment: LocalPayment = {
    id: -now.getTime(),
    uid: paymentUid,
    amount,
    method,
    cardAmount,
    mixedWith,
    reference,
    createdAt: now.toISOString(),
    order: {
      id: order.id,
      name: order.name,
      table: { number: table?.number ?? 0 },
      items: charged.map(({ line, quantity }) => ({
        id: line.id,
        quantity,
        price: line.price,
        product: { name: productName(catalog, line.productId) },
        detail: partsDetail(catalog, line) || null,
      })),
    },
    invoice,
    tip,
    discountInfo: discount ? { label: discount.label, amount: applied.gross, subtotal: round2(gross) } : null,
    remainingItems,
    invoiceWarning,
    usedInvoice,
  };
  return { state: s, ops: [op], payment };
}
