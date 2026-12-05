import { notFound } from "next/navigation";
import { PageHeader } from "@/components/admin/AdminNav";
import { getBusiness } from "@/lib/tenant";
import { shiftSummary } from "@/lib/shift-summary";
import { ShiftReport } from "@/components/cash/ShiftReport";
import { PrintTicketButton } from "@/components/cash/PrintTicketButton";
import { Download } from "lucide-react";
import { Button } from "@/components/ui/button";

export const dynamic = "force-dynamic";

/** Reporte de un turno de caja en el panel (abierto: lo que va hasta ahora; cerrado: el cierre). */
export default async function TurnoAdminPage({ params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) notFound();
  const s = await shiftSummary(id);
  if (!s) notFound();
  const fmt = (d: Date) => d.toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });
  return (
    <>
      <PageHeader
        title={`Turno #${s.id} · ${s.registerName}`}
        description={
          s.status === "CLOSED"
            ? `Abrió ${s.openedByName} (${fmt(s.openedAt)}) · cerró ${s.closedByName} (${s.closedAt ? fmt(s.closedAt) : ""})`
            : `Abierto por ${s.openedByName} desde ${fmt(s.openedAt)}`
        }
      >
        <Button asChild variant="outline" className="h-11 rounded-xl">
          <a href={`/admin/reportes/csv?tipo=turno&id=${s.id}`}>
            <Download /> Excel
          </a>
        </Button>
        <PrintTicketButton />
      </PageHeader>
      <ShiftReport s={s} business={(await getBusiness()).name} />
    </>
  );
}
