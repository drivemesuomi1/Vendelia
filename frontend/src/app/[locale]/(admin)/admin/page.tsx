import type { AdminDealDTO, AdminMerchantDTO, AdminRefundRequestListDTO } from "@vendelia/shared";
import { serverApi } from "@/lib/server-api";
import { adminConfigured, getAdminSession } from "@/lib/admin-auth";
import { AdminLogin } from "@/features/admin/components/AdminLogin";
import { AdminOverview } from "@/features/admin/components/AdminOverview";

/** Admin home: businesses, deal review progress and recent activity. */
export default async function AdminOverviewPage() {
  if (!await getAdminSession()) return <AdminLogin configured={await adminConfigured()} />;
  const [{ merchants }, { deals }, { total: refundRequestsPending }] = await Promise.all([
    serverApi<{ merchants: AdminMerchantDTO[] }>("/api/admin/merchants"),
    serverApi<{ deals: AdminDealDTO[] }>("/api/admin/deals?status=all"),
    serverApi<AdminRefundRequestListDTO>("/api/admin/refund-requests"),
  ]);
  return <AdminOverview businesses={merchants} deals={deals} refundRequestsPending={refundRequestsPending} />;
}
