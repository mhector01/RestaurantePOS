import ExcelJS from "exceljs";

// Hojas de cálculo de los reportes. Cada hoja tiene secciones (una tabla con su encabezado y, si aplica,
// su fila de totales). Se escriben en Excel (.xlsx) con formato o, para quien lo prefiera, en CSV.

export type Cell = string | number | Date | null | undefined;
/** money: 1,234.56 · int: 1,234 · pct: fracción (0.125 → 12.5%) · date: dd/mm/aaaa · datetime: con la hora · text */
export type ColType = "text" | "money" | "int" | "pct" | "date" | "datetime";

export interface Column {
  header: string;
  type?: ColType;
}
export interface Section {
  title?: string;
  columns: Column[];
  rows: Cell[][];
  /** Fila de totales (en negrita). */
  total?: Cell[];
  /** Aclaración debajo de la tabla. */
  note?: string;
}
export interface Sheet {
  name: string;
  sections: Section[];
}
export interface Doc {
  business: string;
  title: string;
  period: string;
  sheets: Sheet[];
}

const FORMAT: Record<ColType, string | undefined> = {
  text: undefined,
  money: "#,##0.00;[Red]-#,##0.00",
  int: "#,##0",
  pct: "0.0%",
  date: "dd/mm/yyyy",
  datetime: "dd/mm/yyyy hh:mm",
};
const DARK = "FF1F2937";
const LIGHT = "FFF3F4F6";
const GRAY = "FF6B7280";

/** Nombre de hoja válido para Excel (máx. 31 caracteres, sin : \ / ? * [ ]). */
const sheetName = (name: string, used: Set<string>) => {
  const base = name.replace(/[:\\/?*[\]]/g, " ").slice(0, 31).trim() || "Hoja";
  let n = base;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base.slice(0, 28)} ${i}`;
  used.add(n.toLowerCase());
  return n;
};

const textWidth = (v: Cell, type: ColType | undefined) => {
  if (v === null || v === undefined) return 0;
  if (v instanceof Date) return type === "datetime" ? 16 : 10;
  if (typeof v === "number") return type === "pct" ? 7 : Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 2 }).length + 3;
  return v.length;
};

export async function toXlsx(doc: Doc): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Ristemo";
  wb.created = new Date();
  const used = new Set<string>();

  for (const sheet of doc.sheets) {
    const ws = wb.addWorksheet(sheetName(sheet.name, used), { views: [{ showGridLines: false }] });
    const ncols = Math.max(1, ...sheet.sections.map((s) => s.columns.length));

    ws.addRow([doc.business]).font = { bold: true, size: 14 };
    ws.addRow([doc.title]).font = { bold: true, size: 12 };
    ws.addRow([`Periodo: ${doc.period}`]).font = { color: { argb: GRAY } };
    ws.addRow([]);

    // Ancho de cada columna: lo más largo que lleva (entre 8 y 48 caracteres)
    const widths = Array.from({ length: ncols }, () => 8);
    for (const s of sheet.sections) {
      s.columns.forEach((c, i) => (widths[i] = Math.max(widths[i], c.header.length + 2)));
      for (const r of [...s.rows, ...(s.total ? [s.total] : [])])
        r.forEach((v, i) => i < ncols && (widths[i] = Math.max(widths[i], textWidth(v, s.columns[i]?.type) + 2)));
    }
    widths.forEach((w, i) => (ws.getColumn(i + 1).width = Math.min(48, w)));

    let freezeAt = 0;
    sheet.sections.forEach((s, si) => {
      if (s.title) {
        const r = ws.addRow([s.title]);
        r.font = { bold: true, size: 12 };
      }
      const head = ws.addRow(s.columns.map((c) => c.header));
      head.eachCell((cell, col) => {
        cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: DARK } };
        cell.alignment = { vertical: "middle", wrapText: true, horizontal: isNumeric(s.columns[col - 1]?.type) ? "right" : "left" };
      });
      if (si === 0 && sheet.sections.length === 1) freezeAt = head.number;

      const put = (values: Cell[], total: boolean) => {
        const row = ws.addRow(values.map((v) => (v === undefined ? null : v instanceof Date ? localClock(v) : v)));
        s.columns.forEach((c, i) => {
          const cell = row.getCell(i + 1);
          const fmt = FORMAT[c.type ?? "text"];
          if (fmt && (typeof cell.value === "number" || cell.value instanceof Date)) cell.numFmt = fmt;
          if (isNumeric(c.type)) cell.alignment = { horizontal: "right" };
        });
        if (total) {
          row.font = { bold: true };
          row.eachCell({ includeEmpty: true }, (cell, col) => {
            if (col > s.columns.length) return;
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: LIGHT } };
            cell.border = { top: { style: "thin", color: { argb: DARK } } };
          });
        }
      };
      for (const r of s.rows) put(r, false);
      if (s.total) put(s.total, true);
      if (s.note) ws.addRow([s.note]).font = { italic: true, color: { argb: GRAY } };
      ws.addRow([]);
    });
    if (freezeAt) ws.views = [{ state: "frozen", ySplit: freezeAt, showGridLines: false }];
    ws.pageSetup = { orientation: ncols > 6 ? "landscape" : "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 };
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * Excel no tiene zona horaria: guarda la fecha tal como se ve. ExcelJS la escribe en UTC, así que se corre
 * a la hora local del servidor (la misma que usa el resto de la aplicación).
 */
const localClock = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000);

const isNumeric = (t: ColType | undefined) => t === "money" || t === "int" || t === "pct";

/** El mismo documento en CSV (con BOM para que Excel lea los acentos). Las hojas van una tras otra. */
export function toCsv(doc: Doc): string {
  const date = (d: Date) => d.toLocaleDateString("es-HN", { day: "2-digit", month: "2-digit", year: "numeric" });
  const cell = (v: Cell, type?: ColType) => {
    if (v instanceof Date) return type === "datetime" ? `${date(v)} ${v.toLocaleTimeString("es-HN", { hour: "2-digit", minute: "2-digit", hour12: false })}` : date(v);
    if (typeof v === "number") {
      if (type === "pct") return String(Math.round(v * 1000) / 10);
      return Number.isInteger(v) ? String(v) : v.toFixed(2);
    }
    const s = v ?? "";
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines: string[] = [cell(doc.business), cell(doc.title), cell(`Periodo: ${doc.period}`), ""];
  for (const sheet of doc.sheets) {
    if (doc.sheets.length > 1) lines.push(cell(sheet.name.toUpperCase()), "");
    for (const s of sheet.sections) {
      if (s.title) lines.push(cell(s.title));
      lines.push(s.columns.map((c) => cell(c.header + (c.type === "pct" ? " %" : ""))).join(","));
      for (const r of [...s.rows, ...(s.total ? [s.total] : [])]) lines.push(r.map((v, i) => cell(v, s.columns[i]?.type)).join(","));
      if (s.note) lines.push(cell(s.note));
      lines.push("");
    }
  }
  return "﻿" + lines.join("\r\n");
}
