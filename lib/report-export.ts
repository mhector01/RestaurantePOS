import prisma from "@/lib/prisma";
import type { Period } from "@/lib/period";
import { cashFlow, productSales, profitSummary, salesSummary, taxSummary } from "@/lib/reports";
import { EXPENSE_CATEGORY_LABEL, EXPENSE_METHOD_LABEL, expenseCost } from "@/lib/expenses";
import type { Cell, Section, Sheet } from "@/lib/xlsx";
import { MOVEMENT_LABEL, movementSign } from "@/lib/cash";
import { cashFilter, movementHistory, shiftHistory, type CashFilter } from "@/lib/cash-history";
import { shiftSummary } from "@/lib/shift-summary";
import { PAYMENT_LABEL } from "@/lib/config";
import { paymentSplit } from "@/lib/payments";
import { EVENT_PAYMENT_METHOD_LABEL } from "@/lib/events";

// Contenido de las descargas de reportes (Excel o CSV). Cada reporte es una o varias hojas.

const cat = (c: string) => EXPENSE_CATEGORY_LABEL[c] ?? c;
const sumOf = <T>(list: T[], f: (x: T) => number) => Math.round(list.reduce((s, x) => s + f(x), 0) * 100) / 100;

async function ventas(period: Period): Promise<Sheet[]> {
  const s = await salesSummary(period);
  const byPeriod: Section = {
    title: period.bucket === "hour" ? "Ventas por hora" : period.bucket === "day" ? "Ventas por día" : "Ventas por mes",
    columns: [{ header: "Periodo" }, { header: "Ventas (con ISV)", type: "money" }, { header: "Cuentas", type: "int" }],
    rows: s.series.map((b) => [b.long, b.value, Number(b.note?.split(" ")[0] ?? 0)]),
    total: ["Total", s.total, s.orders],
  };
  const summary: Section = {
    title: "Resumen",
    columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
    rows: [
      ["Ventas (con ISV)", s.total],
      ["Ticket promedio", s.avg],
      ["Efectivo", s.methods.CASH],
      ["Tarjeta", s.methods.CARD],
      ["Transferencia", s.methods.TRANSFER ?? 0],
      ...(s.methods.PREPAID ? ([["Anticipos de eventos (pagado antes)", s.methods.PREPAID]] as [string, number][]) : []),
      ["En mesa", s.channel.MESA ?? 0],
      ["Para llevar", s.channel.LLEVAR ?? 0],
      ...(s.channel.EVENTO ? ([["Eventos", s.channel.EVENTO]] as [string, number][]) : []),
    ],
  };
  const waiters: Section = {
    title: "Ventas por mesero",
    columns: [{ header: "Mesero" }, { header: "Ventas", type: "money" }, { header: "Cuentas", type: "int" }, { header: "Ticket promedio", type: "money" }],
    rows: s.waiters.map((w) => [w.name, w.total, w.orders, w.orders ? w.total / w.orders : 0]),
  };
  return [{ name: "Ventas", sections: [summary, byPeriod, waiters] }];
}

async function productos(period: Period): Promise<Sheet[]> {
  const r = await productSales(period);
  const list = [...r.products].sort((a, b) => b.total - a.total);
  return [
    {
      name: "Productos",
      sections: [
        {
          columns: [
            { header: "Producto" },
            { header: "Categoría" },
            { header: "Unidades", type: "int" },
            { header: "Ventas (con ISV)", type: "money" },
            { header: "Ventas netas", type: "money" },
            { header: "Costo", type: "money" },
            { header: "Ganancia", type: "money" },
            { header: "Margen", type: "pct" },
            { header: "De las ventas", type: "pct" },
          ],
          rows: list.map((p) => [
            p.name,
            p.category,
            p.units,
            p.total,
            p.net,
            p.costed ? p.cost : "",
            p.costed ? p.profit : "",
            p.margin === null ? "sin receta" : p.margin,
            p.share,
          ]),
          total: ["Total", "", sumOf(list, (p) => p.units), sumOf(list, (p) => p.total), sumOf(list, (p) => p.net), sumOf(list, (p) => (p.costed ? p.cost : 0)), sumOf(list, (p) => (p.costed ? p.profit : 0)), "", 1],
        },
      ],
    },
  ];
}

async function ganancias(period: Period): Promise<Sheet[]> {
  const g = await profitSummary(period);
  return [
    {
      name: "Ganancias",
      sections: [
        {
          title: "Estado de resultados",
          columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
          rows: [
            ["Ventas cobradas (con ISV)", g.gross],
            ["ISV cobrado", -g.tax],
            ["Ventas netas", g.net],
            ["Costo de lo vendido", -g.cost],
            ["Utilidad bruta", g.grossProfit],
            ["Mermas", -g.waste],
            ["Faltantes en conteo físico", Math.min(0, g.countAdj)],
            ["Utilidad bruta real", g.adjusted],
            ["Gastos de operación (sin ISV a favor)", -g.opex],
          ],
          total: ["Utilidad neta", g.netProfit],
        },
        {
          title: "Indicadores",
          columns: [{ header: "Indicador" }, { header: "Valor", type: "pct" }],
          rows: [
            ["Margen bruto", g.margin],
            ["Margen neto", g.netMargin],
            ["Costo de alimentos", g.foodCost ?? ""],
            ["Ventas con costo conocido", g.coverage],
          ],
        },
        {
          title: "Gastos de operación por categoría",
          columns: [{ header: "Categoría" }, { header: "Monto (sin ISV a favor)", type: "money" }],
          rows: g.expensesByCategory.map((e) => [cat(e.category), e.amount]),
          total: ["Total", g.opex],
        },
        {
          title: "Utilidad bruta por periodo",
          columns: [{ header: "Periodo" }, { header: "Utilidad bruta", type: "money" }],
          rows: g.series.map((b) => [b.long, b.value]),
        },
      ],
    },
  ];
}

/** Ingresos contra egresos del periodo (la hoja "Resumen" del reporte completo). */
async function resumen(period: Period): Promise<Sheet[]> {
  const f = await cashFlow(period);
  return [
    {
      name: "Resumen",
      sections: [
        {
          title: "Ingresos y egresos",
          columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
          rows: [
            ["Ventas cobradas (con ISV)", f.income],
            ["Gastos", -f.expenses],
            ["Compras de inventario", -f.purchases],
          ],
          total: [f.result >= 0 ? "Quedó (ingresos − egresos)" : "Faltó (ingresos − egresos)", f.result],
          note: "Es el dinero que entró y salió, con ISV. La utilidad (sin ISV y con el costo de las recetas) está en la hoja Ganancias.",
        },
        {
          title: "Egresos por categoría",
          columns: [{ header: "Categoría" }, { header: "Registros", type: "int" }, { header: "Monto", type: "money" }],
          rows: [
            ...f.expensesByCategory.map((e) => [cat(e.category), e.count, e.amount] as Cell[]),
            ["Compras de inventario", f.purchaseCount, f.purchases],
          ],
          total: ["Total egresos", f.expenseCount + f.purchaseCount, f.out],
          note: f.unpaid > 0 ? `Incluye gastos aún sin pagar por ${f.unpaid.toFixed(2)}.` : undefined,
        },
      ],
    },
  ];
}

async function impuestos(period: Period): Promise<Sheet[]> {
  const t = await taxSummary(period);
  return [
    {
      name: "Impuestos",
      sections: [
        {
          title: "Débito fiscal (ventas facturadas)",
          columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
          rows: [
            ["Ventas exentas", t.exempt],
            ["Ventas exoneradas", t.exonerated],
            ["Ventas gravadas 15%", t.taxable15],
            ["Ventas gravadas 18%", t.taxable18],
            ["ISV 15%", t.isv15],
            ["ISV 18%", t.isv18],
            ["Total facturado", t.total],
          ],
          total: ["Débito fiscal", t.debit],
        },
        {
          title: "Crédito fiscal (compras y gastos)",
          columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
          rows: [
            ["Compras de inventario", t.purchasesTotal],
            ["ISV en compras", t.purchasesCredit],
            ["Gastos", t.expensesTotal],
            ["ISV en gastos con factura", t.expensesCredit],
          ],
          total: ["Crédito fiscal", t.credit],
        },
        {
          title: "Resultado",
          columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
          rows: [],
          total: [t.payable >= 0 ? "ISV a pagar" : "Saldo a favor", Math.abs(t.payable)],
        },
        {
          title: "Facturas",
          columns: [{ header: "Concepto" }, { header: "Valor" }],
          rows: [
            ["Facturas emitidas", t.count],
            ["Facturas anuladas", t.voided],
            ["Primera factura", t.first ?? ""],
            ["Última factura", t.last ?? ""],
            ["Cobros sin factura", t.unbilledCount],
            ["Monto de cobros sin factura", t.unbilledTotal.toFixed(2)],
          ],
        },
      ],
    },
  ];
}

async function libroVentas(period: Period): Promise<Sheet[]> {
  const invoices = await prisma.invoice.findMany({
    where: { createdAt: { gte: period.start, lt: period.end } },
    include: { range: { select: { cai: true } } },
    orderBy: { sequence: "asc" },
  });
  const valid = invoices.filter((i) => i.status === "ISSUED");
  const sum = (k: "exempt" | "exonerated" | "taxable15" | "taxable18" | "isv15" | "isv18" | "total") => sumOf(valid, (i) => i[k]);
  return [
    {
      name: "Libro de ventas",
      sections: [
        {
          columns: [
            { header: "Fecha", type: "date" },
            { header: "Número de factura" },
            { header: "CAI" },
            { header: "RTN cliente" },
            { header: "Nombre cliente" },
            { header: "Exento", type: "money" },
            { header: "Exonerado", type: "money" },
            { header: "Gravado 15%", type: "money" },
            { header: "Gravado 18%", type: "money" },
            { header: "ISV 15%", type: "money" },
            { header: "ISV 18%", type: "money" },
            { header: "Total", type: "money" },
            { header: "Estado" },
          ],
          rows: invoices.map((i) => {
            const v = i.status === "VOID";
            const z = (n: number) => (v ? 0 : n);
            return [i.createdAt, i.number, i.range.cai, i.customerRtn ?? "", i.customerName, z(i.exempt), z(i.exonerated), z(i.taxable15), z(i.taxable18), z(i.isv15), z(i.isv18), z(i.total), v ? `ANULADA: ${i.voidReason ?? ""}` : "EMITIDA"];
          }),
          total: ["TOTALES", `${valid.length} emitidas`, "", "", "", sum("exempt"), sum("exonerated"), sum("taxable15"), sum("taxable18"), sum("isv15"), sum("isv18"), sum("total"), ""],
        },
      ],
    },
  ];
}

async function libroCompras(period: Period): Promise<Sheet[]> {
  const range = { gte: period.start, lt: period.end };
  const [purchases, expenses] = await Promise.all([
    prisma.purchase.findMany({ where: { status: "RECEIVED", date: range }, include: { supplier: true } }),
    // Solo los gastos con factura: los que no tienen no son documentos fiscales
    prisma.expense.findMany({ where: { status: "ACTIVE", hasInvoice: true, date: range } }),
  ]);
  const lines = [
    ...purchases.map((p) => ({
      date: p.date,
      row: [p.date, "Compra (inventario)", p.supplier?.name ?? "Sin proveedor", p.supplier?.taxId ?? "", p.invoice ?? "", "", 0, p.total - p.tax, 0, p.tax, 0, p.total, p.paid ? "Pagada" : "Pendiente"] as Cell[],
      total: p.total,
    })),
    ...expenses.map((e) => ({
      date: e.date,
      row: [e.date, `Gasto: ${cat(e.category)}`, e.supplierName || "Sin proveedor", e.supplierRtn, e.invoiceNumber, e.cai, e.exempt, e.taxable15, e.taxable18, e.isv15, e.isv18, e.total, e.paid ? "Pagada" : "Pendiente"] as Cell[],
      total: e.total,
    })),
  ].sort((a, b) => a.date.getTime() - b.date.getTime());
  const sumE = (k: "exempt" | "taxable15" | "taxable18" | "isv15" | "isv18") => sumOf(expenses, (e) => e[k]);
  return [
    {
      name: "Libro de compras",
      sections: [
        {
          columns: [
            { header: "Fecha", type: "date" },
            { header: "Tipo" },
            { header: "Proveedor" },
            { header: "RTN proveedor" },
            { header: "Número de factura" },
            { header: "CAI" },
            { header: "Exento", type: "money" },
            { header: "Gravado 15%", type: "money" },
            { header: "Gravado 18%", type: "money" },
            { header: "ISV 15%", type: "money" },
            { header: "ISV 18%", type: "money" },
            { header: "Total", type: "money" },
            { header: "Estado de pago" },
          ],
          rows: lines.map((l) => l.row),
          total: [
            "TOTALES",
            `${lines.length} facturas`,
            "",
            "",
            "",
            "",
            sumE("exempt"),
            sumOf(purchases, (p) => p.total - p.tax) + sumE("taxable15"),
            sumE("taxable18"),
            sumOf(purchases, (p) => p.tax) + sumE("isv15"),
            sumE("isv18"),
            sumOf(lines, (l) => l.total),
            "",
          ],
          note: "Las compras de inventario se registran con un solo ISV: se muestran como gravado 15%.",
        },
      ],
    },
  ];
}

async function gastos(period: Period): Promise<Sheet[]> {
  const expenses = await prisma.expense.findMany({ where: { date: { gte: period.start, lt: period.end } }, orderBy: [{ date: "asc" }, { id: "asc" }] });
  const active = expenses.filter((e) => e.status === "ACTIVE");
  const money = ["exempt", "taxable15", "taxable18", "isv15", "isv18", "total"] as const;
  return [
    {
      name: "Gastos",
      sections: [
        {
          columns: [
            { header: "Fecha", type: "date" },
            { header: "Categoría" },
            { header: "Descripción" },
            { header: "Proveedor" },
            { header: "RTN proveedor" },
            { header: "Comprobante" },
            { header: "Número de factura" },
            { header: "CAI" },
            { header: "Exento", type: "money" },
            { header: "Gravado 15%", type: "money" },
            { header: "Gravado 18%", type: "money" },
            { header: "ISV 15%", type: "money" },
            { header: "ISV 18%", type: "money" },
            { header: "Total", type: "money" },
            { header: "Costo (sin ISV a favor)", type: "money" },
            { header: "Forma de pago" },
            { header: "Pagado" },
            { header: "Estado" },
            { header: "Notas" },
            { header: "Registró" },
          ],
          rows: expenses.map((e) => {
            const v = e.status === "VOID";
            const z = (n: number) => (v ? 0 : n);
            return [
              e.date,
              cat(e.category),
              e.description,
              e.supplierName,
              e.supplierRtn,
              e.hasInvoice ? "Factura" : "Sin factura",
              e.invoiceNumber,
              e.cai,
              ...money.map((k) => z(e[k])),
              z(expenseCost(e)),
              EXPENSE_METHOD_LABEL[e.method] ?? e.method,
              e.paid ? "Sí" : "No",
              v ? `ANULADO: ${e.voidReason ?? ""}` : "Activo",
              e.notes,
              e.createdBy ?? "",
            ];
          }),
          total: ["TOTALES", `${active.length} gastos`, "", "", "", "", "", "", ...money.map((k) => sumOf(active, (e) => e[k])), sumOf(active, expenseCost), "", "", "", "", ""],
        },
      ],
    },
  ];
}

/** Los filtros elegidos, como primera tabla de la hoja (si hay alguno). */
async function filterSection(f: CashFilter): Promise<Section[]> {
  const rows: Cell[][] = [];
  if (f.registerId) rows.push(["Caja", (await prisma.cashRegister.findUnique({ where: { id: f.registerId } }))?.name ?? `#${f.registerId}`]);
  if (f.person) rows.push(["Persona", f.person]);
  if (f.type) rows.push(["Tipo", MOVEMENT_LABEL[f.type] ?? f.type]);
  return rows.length ? [{ title: "Filtros", columns: [{ header: "Filtro" }, { header: "Valor" }], rows }] : [];
}

async function turnos(period: Period, params: Params): Promise<Sheet[]> {
  const f = { ...cashFilter(params), type: undefined };
  const h = await shiftHistory(period, f);
  const shifts = [...h.shifts].reverse();
  return [
    {
      name: "Turnos",
      sections: [
        ...(await filterSection(f)),
        {
          title: "Cierres de turno",
          columns: [
            { header: "Turno", type: "int" },
            { header: "Caja" },
            { header: "Abrió" },
            { header: "Apertura", type: "datetime" },
            { header: "Cerró" },
            { header: "Cierre", type: "datetime" },
            { header: "Fondo inicial", type: "money" },
            { header: "Esperado", type: "money" },
            { header: "Contado", type: "money" },
            { header: "Diferencia", type: "money" },
            { header: "Resultado" },
            { header: "Nota" },
          ],
          rows: shifts.map((s) => {
            const d = s.difference ?? 0;
            return [s.id, s.register.name, s.openedByName, s.openedAt, s.closedByName ?? "", s.closedAt, s.openingCash, s.expectedCash ?? 0, s.countedCash ?? 0, d, d === 0 ? "Cuadra" : d < 0 ? "Faltante" : "Sobrante", s.closeNote];
          }),
          total: ["", `${h.count} turnos`, "", null, "", null, "", sumOf(shifts, (s) => s.expectedCash ?? 0), sumOf(shifts, (s) => s.countedCash ?? 0), sumOf(shifts, (s) => s.difference ?? 0), "", ""],
        },
        {
          title: "Por cajero (quien abrió el turno)",
          columns: [{ header: "Cajero" }, { header: "Turnos", type: "int" }, { header: "Faltantes", type: "money" }, { header: "Sobrantes", type: "money" }, { header: "Neto", type: "money" }],
          rows: h.byCashier.map((c) => [c.name, c.shifts, c.short, c.over, c.net]),
          total: ["Total", h.count, h.short, h.over, Math.round((h.over - h.short) * 100) / 100],
        },
      ],
    },
  ];
}

async function movimientos(period: Period, params: Params): Promise<Sheet[]> {
  const f = cashFilter(params);
  const h = await movementHistory(period, f);
  const list = [...h.movements].reverse();
  return [
    {
      name: "Movimientos",
      sections: [
        ...(await filterSection(f)),
        {
          title: "Movimientos de caja",
          columns: [
            { header: "Fecha", type: "datetime" },
            { header: "Caja" },
            { header: "Turno", type: "int" },
            { header: "Tipo" },
            { header: "Monto", type: "money" },
            { header: "Motivo" },
            { header: "Hizo" },
            { header: "Autorizó" },
            { header: "Estado" },
          ],
          rows: list.map((m) => [
            m.createdAt,
            m.shift.register.name,
            m.shift.id,
            MOVEMENT_LABEL[m.type] ?? m.type,
            m.status === "VOID" ? 0 : movementSign(m.type) * m.amount,
            m.reason,
            m.userName,
            m.authorizedByName ?? "",
            m.status === "VOID" ? `ANULADO (${m.amount.toFixed(2)})${m.voidReason ? `: ${m.voidReason}` : ""}` : "Activo",
          ]),
          total: [null, `${h.activeCount} movimientos`, "", "Neto", h.net, "", "", "", ""],
          note: "Salidas en negativo y entradas en positivo. Los anulados no cuentan.",
        },
        {
          title: "Por tipo",
          columns: [{ header: "Tipo" }, { header: "Movimientos", type: "int" }, { header: "Monto", type: "money" }],
          rows: h.byType.map((t) => [t.label, t.count, t.amount]),
        },
      ],
    },
  ];
}

type Params = Record<string, string | undefined>;

const REPORTS = {
  ventas: { title: "Ventas", sheets: ventas },
  productos: { title: "Productos", sheets: productos },
  ganancias: { title: "Ganancias y costos", sheets: ganancias },
  impuestos: { title: "Impuestos (SAR)", sheets: impuestos },
  "libro-ventas": { title: "Libro de ventas", sheets: libroVentas },
  "libro-compras": { title: "Libro de compras", sheets: libroCompras },
  gastos: { title: "Gastos", sheets: gastos },
  turnos: { title: "Turnos de caja", sheets: turnos },
  movimientos: { title: "Movimientos de caja", sheets: movimientos },
  completo: {
    title: "Reporte completo",
    sheets: async (p: Period) => (await Promise.all([resumen, ventas, productos, ganancias, gastos].map((f) => f(p)))).flat(),
  },
} satisfies Record<string, { title: string; sheets: (p: Period, params: Params) => Promise<Sheet[]> }>;

export type ReportKind = keyof typeof REPORTS;
export const isReportKind = (k: string): k is ReportKind => k in REPORTS;
export const reportExport = (kind: ReportKind) => REPORTS[kind];

// ---------------------------------------------------------------------------
// Reporte de UN turno de caja (?tipo=turno&id=N): resumen del arqueo, movimientos y cobros
// ---------------------------------------------------------------------------

const stamp = (d: Date) => d.toLocaleString("es-HN", { dateStyle: "short", timeStyle: "short" });

export async function shiftExport(id: number) {
  const s = await shiftSummary(id);
  if (!s) return null;
  const payments = await prisma.payment.findMany({
    where: { shiftId: id },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      createdAt: true,
      amount: true,
      tip: true,
      discount: true,
      method: true,
      cardAmount: true,
      prepaid: true,
      mixedWith: true,
      reference: true,
      syncedAt: true,
      order: { select: { id: true, name: true, table: { select: { number: true } }, user: { select: { name: true } } } },
      invoices: { select: { number: true, status: true } },
      event: { select: { number: true } },
    },
  });
  const closed = s.status === "CLOSED";
  // Mismo criterio que shiftSummary: llegó al servidor después de que se registró el cierre
  const shiftRow = await prisma.cashShift.findUnique({ where: { id }, select: { closedAt: true, closeRecordedAt: true } });
  const recorded = shiftRow?.closeRecordedAt ?? shiftRow?.closedAt ?? null;
  const late = (p: (typeof payments)[number]) => closed && !!recorded && !!p.syncedAt && p.syncedAt > recorded;
  const diff = s.difference;
  const result = diff === null ? "—" : diff === 0 ? "Cuadra" : diff < 0 ? "Faltante" : "Sobrante";
  const activeMoves = s.movements.filter((m) => m.status === "ACTIVE");

  const summary: Sheet = {
    name: "Resumen",
    sections: [
      {
        title: "Turno",
        columns: [{ header: "Dato" }, { header: "Valor" }],
        rows: [
          ["Caja", s.registerName],
          ["Turno", `#${s.id}`],
          ["Estado", closed ? "Cerrado" : "Abierto (lo que va hasta ahora)"],
          ["Abrió", `${s.openedByName} · ${stamp(s.openedAt)}`],
          ["Cerró", closed ? [s.closedByName, s.closedAt ? stamp(s.closedAt) : null].filter(Boolean).join(" · ") : "—"],
          ...(s.closeNote ? [["Nota del cierre", s.closeNote] as Cell[]] : []),
        ],
      },
      {
        title: "Arqueo de efectivo",
        columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
        rows: [
          ["Fondo inicial", s.openingCash],
          ["+ Ventas en efectivo", s.sales.cash],
          ["+ Propinas en efectivo", s.tips.cash],
          ["+ Entradas", s.moved.DEPOSIT],
          ...(s.moved.EVENT_DEPOSIT ? ([["+ Anticipos de eventos (no son venta)", s.moved.EVENT_DEPOSIT]] as Cell[][]) : []),
          ...(s.moved.EVENT_REFUND ? ([["− Devoluciones de anticipos", -s.moved.EVENT_REFUND]] as Cell[][]) : []),
          ["− Retiros", -s.moved.WITHDRAWAL],
          ["− Gastos", -s.moved.EXPENSE],
          ["− Propinas entregadas", -s.moved.TIP_PAYOUT],
          ["Efectivo esperado", s.expectedCash],
          ...(closed ? ([["Efectivo contado", s.countedCash ?? 0]] as Cell[][]) : []),
        ],
        total: closed ? [`Diferencia (${result})`, diff ?? 0] : undefined,
        note: s.latePayments.count
          ? `${s.latePayments.count} cobro(s) llegaron de un aparato después del cierre (${s.latePayments.sales.toFixed(2)}; efectivo con propina ${s.latePayments.cash.toFixed(2)}): no están en este arqueo.`
          : undefined,
      },
      {
        title: "Ventas por forma de pago",
        columns: [{ header: "Forma de pago" }, { header: "Cobros", type: "int" }, { header: "Monto", type: "money" }],
        rows: [
          ["Efectivo", s.counts.CASH, s.sales.cash],
          ["Tarjeta", s.counts.CARD, s.sales.card],
          ["Transferencia", s.counts.TRANSFER, s.sales.transfer],
          ...(s.sales.prepaid ? ([["Pagado antes con anticipos de eventos", null, s.sales.prepaid]] as Cell[][]) : []),
          ...(s.counts.MIXED ? ([["Mixtos (ya repartidos arriba)", s.counts.MIXED, null]] as Cell[][]) : []),
        ],
        total: ["Total vendido", s.counts.total, s.sales.total],
        note: "Sin propinas. Un pago mixto se reparte entre efectivo y tarjeta o transferencia.",
      },
      {
        title: "Descuentos y propinas",
        columns: [{ header: "Concepto" }, { header: "Monto", type: "money" }],
        rows: [
          ["Descuentos dados", s.discounts],
          ["Propinas en efectivo", s.tips.cash],
          ["Propinas con tarjeta o transferencia", s.tips.other],
        ],
        total: ["Total propinas", s.tips.total],
      },
      ...(s.eventDeposits.items.length
        ? [
            {
              title: "Anticipos de eventos",
              columns: [{ header: "Comprobante" }, { header: "Cotización" }, { header: "Cliente" }, { header: "Forma de pago" }, { header: "Monto", type: "money" }],
              rows: s.eventDeposits.items.map((d) => [
                d.number ? `#${d.number}` : "",
                `#${d.eventNumber}`,
                d.customer,
                (EVENT_PAYMENT_METHOD_LABEL[d.method] ?? d.method) + (d.status === "VOID" ? " (ANULADO)" : ""),
                d.status === "VOID" ? 0 : d.amount,
              ]),
              total: ["Total", "", "", "", s.eventDeposits.cash + s.eventDeposits.other],
              note: "Dinero recibido a cuenta de eventos y encargos: no es venta (se factura al cobrar el evento). Solo el efectivo entra al arqueo.",
            } satisfies Section,
          ]
        : []),
      ...(s.byWaiter.length
        ? [
            {
              title: "Por mesero",
              columns: [{ header: "Mesero" }, { header: "Cuentas", type: "int" }, { header: "Ventas", type: "money" }, { header: "Propinas", type: "money" }],
              rows: s.byWaiter.map((w) => [w.name, w.count, w.total, s.tipsByWaiter.find((t) => t.name === w.name)?.amount ?? 0]),
            } satisfies Section,
          ]
        : []),
    ],
  };

  const movements: Sheet = {
    name: "Movimientos",
    sections: [
      {
        columns: [
          { header: "Hora", type: "datetime" },
          { header: "Tipo" },
          { header: "Monto", type: "money" },
          { header: "Motivo" },
          { header: "Hizo" },
          { header: "Autorizó" },
          { header: "Estado" },
        ],
        rows: s.movements.map((m) => [
          m.createdAt,
          MOVEMENT_LABEL[m.type] ?? m.type,
          m.status === "VOID" ? 0 : movementSign(m.type) * m.amount,
          m.reason,
          m.userName,
          m.authorizedByName ?? "",
          m.status === "VOID" ? `ANULADO (${m.amount.toFixed(2)})${m.voidReason ? `: ${m.voidReason}` : ""}` : "Activo",
        ]),
        total: [null, `${activeMoves.length} movimientos`, sumOf(activeMoves, (m) => movementSign(m.type) * m.amount), "", "", "", ""],
        note: "Salidas en negativo y entradas en positivo. Los anulados no cuentan.",
      },
    ],
  };

  const charges: Sheet = {
    name: "Cobros",
    sections: [
      {
        columns: [
          { header: "Hora", type: "datetime" },
          { header: "Cuenta" },
          { header: "Mesero" },
          { header: "Forma de pago" },
          { header: "Efectivo", type: "money" },
          { header: "Tarjeta", type: "money" },
          { header: "Transferencia", type: "money" },
          { header: "Total", type: "money" },
          { header: "Propina", type: "money" },
          { header: "Descuento", type: "money" },
          { header: "Factura" },
          { header: "Nota" },
        ],
        rows: payments.map((p) => {
          const sp = paymentSplit(p);
          const table = p.order.table?.number;
          const account = p.event ? `Evento: ${p.order.name ?? `cotización #${p.event.number}`}` : table ? `Mesa ${table}` : p.order.name ? `Para llevar: ${p.order.name}` : `Cuenta #${p.order.id}`;
          const invoice = p.invoices.map((i) => (i.status === "VOID" ? `${i.number} (anulada)` : i.number)).join(", ");
          return [
            p.createdAt,
            account,
            p.order.user?.name ?? "",
            PAYMENT_LABEL[p.method] ?? p.method,
            sp.cash,
            sp.card,
            sp.transfer,
            p.amount,
            p.tip,
            p.discount,
            invoice,
            late(p)
              ? "Llegó después del cierre"
              : [sp.prepaid > 0 ? `Pagado antes con anticipos: ${sp.prepaid.toFixed(2)}` : "", p.reference ? `Ref. ${p.reference}` : ""].filter(Boolean).join(" · "),
          ];
        }),
        total: [
          null,
          `${payments.length} cobros`,
          "",
          "",
          sumOf(payments, (p) => paymentSplit(p).cash),
          sumOf(payments, (p) => paymentSplit(p).card),
          sumOf(payments, (p) => paymentSplit(p).transfer),
          sumOf(payments, (p) => p.amount),
          sumOf(payments, (p) => p.tip),
          sumOf(payments, (p) => p.discount),
          "",
          "",
        ],
      },
    ],
  };

  const day = (d: Date) => d.toLocaleDateString("es-HN", { day: "2-digit", month: "2-digit", year: "numeric" });
  return {
    title: `Turno de caja #${s.id} · ${s.registerName}`,
    period: closed && s.closedAt ? `${stamp(s.openedAt)} al ${stamp(s.closedAt)}` : `desde ${stamp(s.openedAt)} (abierto)`,
    file: `turno-${s.id}-${day(s.openedAt).split("/").reverse().join("-")}`,
    sheets: [summary, movements, charges],
  };
}
