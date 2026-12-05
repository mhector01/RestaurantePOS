import prisma from "@/lib/prisma";
import type { Period } from "@/lib/period";
import { cashFlow, productSales, profitSummary, salesSummary, taxSummary } from "@/lib/reports";
import { EXPENSE_CATEGORY_LABEL, EXPENSE_METHOD_LABEL, expenseCost } from "@/lib/expenses";
import type { Cell, Section, Sheet } from "@/lib/xlsx";
import { MOVEMENT_LABEL, movementSign } from "@/lib/cash";
import { cashFilter, movementHistory, shiftHistory, type CashFilter } from "@/lib/cash-history";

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
      ["En mesa", s.channel.MESA ?? 0],
      ["Para llevar", s.channel.LLEVAR ?? 0],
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
