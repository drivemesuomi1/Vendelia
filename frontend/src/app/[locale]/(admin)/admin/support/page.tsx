import { adminConfigured, getAdminSession } from "@/lib/admin-auth";
import { AdminLogin } from "@/features/admin/components/AdminLogin";
import { getT, resolveLocale } from "@/i18n/server";
import { serverApi } from "@/lib/server-api";
import { SupportTools } from "@/features/admin/components/SupportTools";
import type { AdminOrderDTO, AdminRefundListDTO, AdminRefundRequestListDTO } from "@vendelia/shared";

export default async function AdminSupportPage({ params }: { params: Promise<{ locale: string }> }) {
  if (!await getAdminSession()) return <AdminLogin configured={await adminConfigured()} />;
  const t = getT(await resolveLocale(params));
  const [ordersResult, refundsResult, requestsResult] = await Promise.allSettled([
    serverApi<{ orders: AdminOrderDTO[] }>("/api/admin/orders"),
    serverApi<AdminRefundListDTO>("/api/admin/refunds"),
    serverApi<AdminRefundRequestListDTO>("/api/admin/refund-requests"),
  ]);
  const orders = ordersResult.status === "fulfilled" ? ordersResult.value.orders : [];
  const refunds = refundsResult.status === "fulfilled" ? refundsResult.value.refunds : [];
  const requests = requestsResult.status === "fulfilled" ? requestsResult.value.requests : [];
  const failed = {
    orders: ordersResult.status === "rejected",
    refunds: refundsResult.status === "rejected",
    requests: requestsResult.status === "rejected",
  };
  return (
    <div className="adm">
      <header className="adm-head"><div><h1>{t("admin.support")}</h1></div></header>
      <SupportTools orders={orders} refunds={refunds} requests={requests} failed={failed} />
    </div>
  );
}
