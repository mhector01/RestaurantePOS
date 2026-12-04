import Link from "next/link";
import { notFound } from "next/navigation";
import { cookies } from "next/headers";
import { ArrowLeft } from "lucide-react";
import prisma from "@/lib/prisma";
import { WAITER_COOKIE, verifiedWaiterId } from "@/lib/waiter-session";
import { getBusiness } from "@/lib/tenant";
import { canHandleCash } from "@/lib/cash";
import { shiftSummary } from "@/lib/shift-summary";
import { PinPad } from "@/components/PinPad";
import { ShiftReport } from "@/components/cash/ShiftReport";
import { PrintTicketButton } from "@/components/cash/PrintTicketButton";

export const dynamic = "force-dynamic";

/** Reporte de un turno cerrado, en el punto de venta (lo ve un cajero o encargado). */
export default async function TurnoPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ imprimir?: string }> }) {
  const id = Number((await params).id);
  if (!Number.isInteger(id)) notFound();
  const waiterId = verifiedWaiterId((await cookies()).get(WAITER_COOKIE)?.value);
  const user = waiterId ? await prisma.user.findUnique({ where: { id: Number(waiterId) } }) : null;
  if (!user) return <PinPad />;
  if (!canHandleCash(user)) {
    return <p className="p-8 text-center text-muted-foreground">Solo un cajero o encargado puede ver el reporte del turno.</p>;
  }
  const s = await shiftSummary(id);
  // Un turno abierto no se muestra aquí: con cierre ciego, el cajero no debe ver el esperado antes de contar
  if (!s || s.status !== "CLOSED") notFound();
  const business = (await getBusiness()).name;

  return (
    <div className="min-h-dvh">
      <header className="print:hidden sticky top-0 z-20 bg-background/85 backdrop-blur border-b">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 h-16 flex items-center gap-3">
          <Link href="/" className="size-11 rounded-full border grid place-items-center hover:bg-muted" aria-label="Volver al punto de venta">
            <ArrowLeft className="size-5" />
          </Link>
          <div className="flex-1 min-w-0">
            <p className="font-semibold truncate">Cierre de turno · {s.registerName}</p>
            <p className="text-xs text-muted-foreground truncate">
              {s.openedByName} · {s.openedAt.toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" })}
            </p>
          </div>
          <PrintTicketButton auto={(await searchParams).imprimir === "1"} />
        </div>
      </header>
      <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6">
        <ShiftReport s={s} business={business} />
      </main>
    </div>
  );
}
