"use client";

import type { AdminOrderDTO, AdminRefundRequestDTO, AdminVoucherDTO } from "@vendelia/shared";
import { useState } from "react";
import { Icon } from "@/components/ui/Icon";
import { formatDate, loc } from "@/lib/format";
import { useI18n } from "@/i18n/I18nProvider";
import { Notice } from "@/components/ui/Notice";

type Props = {
  orders: AdminOrderDTO[];
  refunds: AdminVoucherDTO[];
  requests: AdminRefundRequestDTO[];
  failed: { orders: boolean; refunds: boolean; requests: boolean };
};

function csvCell(value: unknown): string {
  let text = value == null ? "" : String(value);
  // Prevent spreadsheet formula execution when a downloaded cell starts with a formula marker.
  if (/^[\s]*[=+@\-\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

function downloadCsv(filename: string, headers: string[], rows: unknown[][]) {
  const csv = [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${filename}-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function SupportTools({ orders, refunds, requests, failed }: Props) {
  const { t, locale } = useI18n();
  const [showAllOrders, setShowAllOrders] = useState(false);
  const s = (key: string, vars?: Record<string, string | number>) => t(`admin.supportTools.${key}`, vars);
  const emailRows = orders.map((o) => [o.number, o.createdAt, o.email, o.status, o.emailStatus, o.emailSentAt, o.totalCents, o.paymentMethod]);
  const refundRows = refunds.map((v) => [v.code, v.refundedAt, v.order.number, v.order.status, v.order.email, v.merchant.name, loc(v.title, locale), v.priceCents, v.test ? "yes" : "no", v.order.paymentMethod]);
  const requestRows = requests.map((r) => [r.code, r.requestedAt, r.orderNumber, r.name, r.email, loc(r.title, locale), r.priceCents, r.reason]);
  const statusLabel = (status: AdminOrderDTO["emailStatus"]) =>
    status === "sent" ? s("sentStatus") : status === "failed" ? s("failed") : s("pending");
  const visibleOrders = showAllOrders ? orders : orders.slice(0, 10);

  return (
    <div className="support-page">
      <section className="card pad support-reports">
        <div className="support-section-head">
          <div className="support-section-icon"><Icon name="download" /></div>
          <div><h2>{s("downloads")}</h2><p>{s("downloadsHint")}</p></div>
        </div>
        <div className="support-report-grid">
          <article className="support-report">
            <div className="support-report-top"><span className="support-report-icon"><Icon name="mail" /></span><span className="support-report-count">{orders.length}</span></div>
            <h3>{s("emailReport", { n: orders.length })}</h3><p>{s("emailReportHint")}</p>
            <button className="btn btn-secondary support-download" type="button" disabled={failed.orders || !orders.length} onClick={() => downloadCsv(s("emailFile"), ["order_number", "order_created_at", "recipient_email", "order_status", "email_status", "email_sent_at", "total_cents", "payment_method"], emailRows)}><Icon name="download" />{s("downloadCsv")}</button>
          </article>
          <article className="support-report">
            <div className="support-report-top"><span className="support-report-icon"><Icon name="refund" /></span><span className="support-report-count">{refunds.length}</span></div>
            <h3>{s("refundReport", { n: refunds.length })}</h3><p>{s("refundReportHint")}</p>
            <button className="btn btn-secondary support-download" type="button" disabled={failed.refunds || !refunds.length} onClick={() => downloadCsv(s("refundFile"), ["voucher_code", "refunded_at", "order_number", "order_status", "customer_email", "business", "deal", "amount_cents", "test_order", "payment_method"], refundRows)}><Icon name="download" />{s("downloadCsv")}</button>
          </article>
          <article className="support-report">
            <div className="support-report-top"><span className="support-report-icon"><Icon name="ticket" /></span><span className="support-report-count">{requests.length}</span></div>
            <h3>{s("requestReport", { n: requests.length })}</h3><p>{s("requestReportHint")}</p>
            <button className="btn btn-secondary support-download" type="button" disabled={failed.requests || !requests.length} onClick={() => downloadCsv(s("requestFile"), ["voucher_code", "requested_at", "order_number", "customer_name", "customer_email", "deal", "amount_cents", "reason"], requestRows)}><Icon name="download" />{s("downloadCsv")}</button>
          </article>
        </div>
        {failed.orders && <Notice tone="warn" icon="info">{s("emailError")}</Notice>}
        {failed.refunds && <Notice tone="warn" icon="info">{s("refundError")}</Notice>}
        {failed.requests && <Notice tone="warn" icon="info">{s("requestError")}</Notice>}
      </section>

      <section className="card support-email-card">
        <div className="support-card-head">
          <div><div className="support-title-line"><h2>{s("emailTitle")}</h2><span className="support-total">{orders.length}</span></div><p>{s("emailHint")}</p></div>
          {orders.length > 10 && <button className="btn btn-ghost btn-sm" type="button" onClick={() => setShowAllOrders((v) => !v)}>{showAllOrders ? s("showRecent") : s("showAll", { n: orders.length })}</button>}
        </div>
        <div className="support-table-scroll"><table className="tbl-compact support-table"><thead><tr>
          <th>{s("order")}</th><th>{s("recipient")}</th><th>{s("status")}</th><th>{s("created")}</th><th>{s("sent")}</th>
        </tr></thead><tbody>
          {visibleOrders.map((o) => <tr key={o.id}>
            <td>{o.number}{o.status === "test" && <small className="muted block">{s("test")}</small>}</td>
            <td>{o.email}</td><td><span className={`support-status ${o.emailStatus}`}><i />{statusLabel(o.emailStatus)}</span></td>
            <td>{formatDate(o.createdAt, locale)}</td><td>{o.emailSentAt ? formatDate(o.emailSentAt, locale) : "—"}</td>
          </tr>)}
          {!orders.length && !failed.orders && <tr><td colSpan={5}>{s("noOrders")}</td></tr>}
        </tbody></table></div>
        {orders.length > 10 && <p className="support-table-foot">{s("showingOrders", { n: visibleOrders.length, total: orders.length })}</p>}
      </section>

      <div className="support-secondary-grid">
        <section className="card support-status-card"><span className="support-report-icon muted-icon"><Icon name="clock" /></span><div><h2>{s("jobs")}</h2><p>{s("jobsUnavailable")}</p></div><span className="support-not-connected">{s("notConnected")}</span></section>
        <section className="card support-status-card"><span className="support-report-icon muted-icon"><Icon name="doc" /></span><div><h2>{s("auditTitle")}</h2><p>{s("auditUnavailable")}</p></div><span className="support-not-connected">{s("notConnected")}</span></section>
      </div>
    </div>
  );
}
