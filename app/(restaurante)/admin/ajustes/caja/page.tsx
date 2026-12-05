import prisma from "@/lib/prisma";
import { requireAdmin } from "@/lib/session";
import { getRestaurant } from "@/lib/tenant";
import { OwnerOnly } from "@/components/settings/OwnerOnly";
import { CashSettings } from "@/components/settings/CashSettings";

export const dynamic = "force-dynamic";

export default async function CajaPage() {
  const me = await requireAdmin();
  if (me.role !== "OWNER") return <OwnerOnly what="cambiar los ajustes de caja" />;
  const [restaurant, registers, openShifts, cashiers] = await Promise.all([
    getRestaurant(),
    prisma.cashRegister.findMany({ orderBy: [{ position: "asc" }, { id: "asc" }] }),
    prisma.cashShift.findMany({ where: { status: "OPEN" }, select: { registerId: true, openedByName: true } }),
    prisma.user.findMany({ where: { OR: [{ role: "ADMIN" }, { canHandleCash: true }] }, select: { name: true }, orderBy: { name: "asc" } }),
  ]);
  const openBy = new Map(openShifts.map((s) => [s.registerId, s.openedByName]));
  return (
    <CashSettings
      enabled={restaurant?.shiftsEnabled ?? false}
      withdrawalLimit={restaurant?.withdrawalLimit ?? 0}
      blindClose={restaurant?.blindClose ?? true}
      registers={registers.map((r) => ({ id: r.id, name: r.name, active: r.active, openBy: openBy.get(r.id) ?? null }))}
      cashiers={cashiers.map((c) => c.name)}
    />
  );
}
