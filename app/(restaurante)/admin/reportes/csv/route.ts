import { getAdmin } from "@/lib/session";
import { getBusiness } from "@/lib/tenant";
import { isoDay, resolvePeriod } from "@/lib/period";
import { isReportKind, reportExport, shiftExport } from "@/lib/report-export";
import { toCsv, toXlsx, type Doc } from "@/lib/xlsx";

export const dynamic = "force-dynamic";

const date = (d: Date) => d.toLocaleDateString("es-HN", { day: "2-digit", month: "2-digit", year: "numeric" });

/**
 * Descargas de los reportes: Excel (.xlsx, con formato) por defecto, o CSV con formato=csv.
 * tipo=completo arma un solo libro con varias hojas (resumen, ventas, productos, ganancias y gastos).
 * tipo=turno&id=N: el reporte de un turno de caja (arqueo, movimientos y cobros).
 */
export async function GET(request: Request) {
  if (!(await getAdmin())) return new Response("No autorizado", { status: 401 });
  const url = new URL(request.url);
  const tipo = url.searchParams.get("tipo") ?? "ventas";
  const csv = url.searchParams.get("formato") === "csv";

  // Un turno de caja: su arqueo, movimientos y cobros (el periodo es el del turno)
  if (tipo === "turno") {
    const id = Number(url.searchParams.get("id"));
    const shift = Number.isSafeInteger(id) && id > 0 ? await shiftExport(id) : null;
    if (!shift) return new Response("Turno no encontrado", { status: 404 });
    return download({ business: (await getBusiness()).name, title: shift.title, period: shift.period, sheets: shift.sheets }, shift.file, csv);
  }

  if (!isReportKind(tipo)) return new Response("Reporte desconocido", { status: 400 });
  const sp = Object.fromEntries(url.searchParams) as Record<string, string | undefined>;
  const period = resolvePeriod(sp, tipo.startsWith("libro") || tipo === "impuestos" ? "mesant" : "mes");
  const last = new Date(period.end.getTime() - 86_400_000);

  const report = reportExport(tipo);
  const doc: Doc = {
    business: (await getBusiness()).name,
    title: `Reporte: ${report.title}`,
    period: `${date(period.start)} al ${date(last)}`,
    sheets: await report.sheets(period, sp),
  };
  return download(doc, `${tipo}-${isoDay(period.start)}_${isoDay(last)}`, csv);
}

async function download(doc: Doc, name: string, csv: boolean) {
  if (csv) {
    return new Response(toCsv(doc), {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}.csv"` },
    });
  }
  return new Response(new Uint8Array(await toXlsx(doc)), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="${name}.xlsx"`,
    },
  });
}
