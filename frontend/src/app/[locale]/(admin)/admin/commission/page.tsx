import { adminConfigured, getAdminSession } from "@/lib/admin-auth";
import { AdminLogin } from "@/features/admin/components/AdminLogin";
import { getT, resolveLocale } from "@/i18n/server";
import type { AdminCommissionDTO } from "@vendelia/shared";
import { serverApi } from "@/lib/server-api";
import { CommissionForm } from "@/features/admin/components/CommissionForm";

export default async function AdminCommissionPage({ params }: { params: Promise<{ locale: string }> }) {
  if (!await getAdminSession()) return <AdminLogin configured={await adminConfigured()} />;
  const t = getT(await resolveLocale(params));
  const data = await serverApi<AdminCommissionDTO>("/api/admin/commission");
  return (
    <div className="adm">
      <header className="adm-head"><div><h1>{t("admin.commission")}</h1></div></header>
      <CommissionForm initial={data} />
    </div>
  );
}
