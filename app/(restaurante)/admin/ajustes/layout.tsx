import { PageHeader } from "@/components/admin/AdminNav";
import { SettingsTabs } from "@/components/settings/SettingsTabs";
import { requireAdmin } from "@/lib/session";
import { getRestaurant } from "@/lib/tenant";
import prisma from "@/lib/prisma";

export const dynamic = "force-dynamic";

export default async function AjustesLayout({ children }: { children: React.ReactNode }) {
  const me = await requireAdmin(undefined, { allowTemporary: true });
  const offline = (await getRestaurant())?.offlineMode === true;
  const pendingReview = offline
    ? await prisma.syncOperation.count({ where: { status: { in: ["CONFLICT", "REJECTED"] }, reviewedAt: null } })
    : 0;
  return (
    <>
      <PageHeader title="Ajustes" description="Datos del restaurante y quién puede entrar al panel." />
      <SettingsTabs locked={me.mustChangePassword} offline={offline} pendingReview={pendingReview} />
      {children}
    </>
  );
}
