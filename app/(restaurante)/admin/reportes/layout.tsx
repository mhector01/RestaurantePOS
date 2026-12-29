import { Suspense } from "react";
import prisma from "@/lib/prisma";
import { getRestaurant } from "@/lib/tenant";
import { ReportTabs } from "@/components/reports/ReportTabs";

export default async function ReportesLayout({ children }: { children: React.ReactNode }) {
  // Si apagan el ajuste, lo ya registrado se puede seguir consultando
  const removals = !!(await getRestaurant())?.removalPin || !!(await prisma.orderRemoval.findFirst({ select: { id: true } }));
  return (
    <>
      <Suspense>
        <ReportTabs removals={removals} />
      </Suspense>
      {children}
    </>
  );
}
